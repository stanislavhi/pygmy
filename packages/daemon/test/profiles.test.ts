import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { boot, ctxReq, fakeLlm, mkdir, msgs, settled } from "./helpers.ts";
import { startDaemon } from "../src/daemon.ts";

const cfg = (file: string, o: unknown) => fs.writeFileSync(file, JSON.stringify(o));
const settings = async (r: Awaited<ReturnType<typeof boot>>) => (await r.call("GET", `/v1/settings?repo=${encodeURIComponent(r.repo)}`)).body;

test("settings: repo file over user file over built-in, with sources; /v1/status shows profile and values with their source", async () => {
  const r = await boot({ llm: fakeLlm() });
  cfg(join(r.home, "config.json"), { profile: "lean", profiles: { lean: { concurrency: 2 } } });
  cfg(join(r.repo, ".pygmy.json"), { profiles: { lean: { tailKb: 100 } } });
  const s = (await settings(r)).settings;
  assert.equal(s.profile, "lean");
  assert.deepEqual([s.tailKb, s.viewHighKb, s.concurrency], [100, 64, 2]);
  assert.deepEqual([s.sources.tailKb, s.sources.viewHighKb, s.sources.concurrency, s.sources.profile], ["repo", "default", "user", "user"]);
  await r.append("cc", msgs(3));
  const st = (await r.call("GET", `/v1/status?repo=${encodeURIComponent(r.repo)}`)).body.text as string;
  assert.match(st, /profile: lean \(user\)/);
  assert.match(st, /tailKb 100 \(repo\)/);
  assert.match(st, /viewHighKb 64 \(default\)/);
  assert.match(st, /concurrency 2 \(user\)/);
});

test("settings: turnKb of the profile and the lowering windowTokens change what /v1/context budgets", async () => {
  const r = await boot({ llm: fakeLlm() });
  await r.append("cc", msgs(10, 0, 100));
  const plain = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  assert.equal(plain.fits, true);
  cfg(join(r.home, "config.json"), { profiles: { default: { windowTokens: 30000 } } });
  const small = await r.post("/v1/context", { repo: r.repo, ...ctxReq({ window: 1_000_000 }) });
  assert.equal(small.window, 30000);
  assert.equal(small.fits, false);
  assert.equal(small.reason, "budget");
  assert.equal(small.window, 30000, "the proxy learns the window the daemon used");
  fs.rmSync(join(r.home, "config.json"));
  cfg(join(r.repo, ".pygmy.json"), { profiles: { default: { turnKb: 100 } } });
  const capped = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  assert.equal(capped.budget.bytes, 100 * 1024);
  const both = await r.post("/v1/context", { repo: r.repo, ...ctxReq({ turnBytes: 80_000 }) });
  assert.equal(both.budget.bytes, 80_000, "the smaller of client and profile");
});

test("settings: a bad config file is a 400 naming file and key on context, status and settings; appends still work", async () => {
  const r = await boot({ llm: fakeLlm() });
  const f = join(r.repo, ".pygmy.json");
  cfg(f, { profiles: { default: { tailKb: -4 } } });
  for (const [m, p, b] of [["POST", "/v1/context", { repo: r.repo, ...ctxReq() }], ["GET", `/v1/status?repo=${encodeURIComponent(r.repo)}`, undefined], ["GET", `/v1/settings?repo=${encodeURIComponent(r.repo)}`, undefined]] as const) {
    const x = await r.call(m, p, b);
    assert.equal(x.status, 400, p);
    assert.ok(x.body.error.includes(f) && x.body.error.includes("profile #0: tailKb"), x.body.error);
  }
  assert.equal((await r.call("POST", "/v1/append", { repo: r.repo, agent: "cc", items: msgs(2) })).status, 200);
  cfg(f, { profile: "nope" });
  assert.match((await settings(r)).error, /profile is unknown/);
  cfg(f, { profiles: { default: { viewLowKb: 500 } } });
  assert.match((await settings(r)).error, /viewLowKb \(256, repo\) is above viewHighKb \(128, default\)/);
});

test("settings: flags and env of a client (POST /v1/overrides) beat the files and are replaced by the next post", async () => {
  const r = await boot({ llm: fakeLlm() });
  cfg(join(r.repo, ".pygmy.json"), { profile: "lean" });
  await r.post("/v1/overrides", { repo: r.repo, flags: { profile: "deep", tailKb: 300 }, env: { tailStepKb: 10 } });
  let s = (await settings(r)).settings;
  assert.deepEqual([s.profile, s.profileSource, s.tailKb, s.sources.tailKb, s.tailStepKb, s.sources.tailStepKb, s.viewHighKb, s.sources.viewHighKb], ["deep", "flag", 300, "flag", 10, "env", 256, "default"]);
  await r.post("/v1/overrides", { repo: r.repo, flags: {}, env: {} });
  s = (await settings(r)).settings;
  assert.deepEqual([s.profile, s.profileSource], ["lean", "repo"]);
  const bad = await r.call("POST", "/v1/overrides", { repo: r.repo, flags: { tailKb: -1 }, env: {} });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /tailKb/);
  assert.equal((await r.call("POST", "/v1/overrides", { repo: r.repo, flags: { nope: 1 }, env: {} })).status, 400);
});

test("settings: the daemon's own PYGMY_* env is the env layer; a bad value or an old UNII_ variable stops the start", async () => {
  const home = mkdir("pygmy-home-");
  const d = await startDaemon({ home, env: { PYGMY_HOME: home, PYGMY_TAIL_KB: "111" }, llm: null });
  try {
    const repo = mkdir("pygmy-repo-");
    const { rawCall } = await import("./helpers.ts");
    const s = (await rawCall(d.sock, "GET", `/v1/settings?repo=${encodeURIComponent(repo)}`, d.token)).body.settings;
    assert.deepEqual([s.tailKb, s.sources.tailKb], [111, "env"]);
  } finally {
    await d.close();
  }
  const h2 = mkdir("pygmy-home-");
  await assert.rejects(startDaemon({ home: h2, env: { PYGMY_HOME: h2, PYGMY_TAIL_KB: "x" }, llm: null }), /PYGMY_TAIL_KB must be a number/);
  await assert.rejects(startDaemon({ home: h2, env: { PYGMY_HOME: h2, UNII_TAIL_KB: "5" }, llm: null }), /UNII_TAIL_KB is no longer read; set PYGMY_TAIL_KB/);
  assert.equal(fs.existsSync(join(h2, "daemon.sock")), false);
});

test("profile change mid-chat: a smaller then a larger tail and view behave like a budget shrink or jump, nothing is lost", async () => {
  const r = await boot({ llm: fakeLlm() });
  const f = join(r.repo, ".pygmy.json");
  const total = 400;
  await r.append("cc", msgs(total, 0, 1000));
  const h = r.d.chat(r.repo);
  await settled(h);
  const seen: any[] = [];
  const turn = async (extra: number) => {
    if (extra) await r.append("cc", msgs(extra, 1000 + seen.length * 10, 1000));
    const c = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
    seen.push(c);
    return c;
  };
  const a = await turn(0);
  assert.equal(a.fits, true);
  cfg(f, { profile: "lean" });
  const b = await turn(2);
  assert.equal(b.fits, true);
  assert.ok(b.tailJumped && b.tailStart > a.tailStart, "a smaller tail budget jumps the start forward");
  assert.equal(b.viewEnd, b.tailStart);
  const tailKb = (c: any) => Buffer.byteLength(c.blocks.slice(c.viewClose + 1).join("")) / 1024;
  assert.ok(tailKb(b) <= 128 + 1, `lean tail ${tailKb(b)} KB`);
  cfg(f, { profile: "deep" });
  const c = await turn(2);
  assert.equal(c.fits, true);
  assert.equal(c.viewEnd, c.tailStart, "view and tail still meet");
  assert.ok(c.tailStart <= b.tailStart + 4, "a larger budget keeps the frozen tail; it never moves the start backwards past the view");
  assert.ok(tailKb(c) <= 512 + 1);
  cfg(f, { profile: "lean" });
  const d = await turn(1);
  assert.equal(d.fits, true);
  assert.equal(d.viewEnd, d.tailStart);
  assert.equal(h.count, total + 5, "no message lost or doubled");
  await settled(h);
  const m0 = h.readMessage(0)!;
  assert.match(m0.text, /^m0 /);
  const vj = JSON.parse(fs.readFileSync(join(r.home, "chats", fs.readdirSync(join(r.home, "chats"))[0], "view.json"), "utf8"));
  assert.equal(vj.view.end, d.viewEnd);
  await r.stop();
  const again = await boot({ home: r.home, repo: r.repo, llm: fakeLlm() });
  const e = await again.post("/v1/context", { repo: again.repo, ...ctxReq() });
  assert.equal(e.fits, true, "the saved state opens under the current profile");
  assert.equal(e.viewEnd, e.tailStart);
});
