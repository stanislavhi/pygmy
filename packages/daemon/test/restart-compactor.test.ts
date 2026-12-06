import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { boot, ctxReq, fakeLlm, msgs, settled } from "./helpers.ts";

const lim = { tailBytes: 3000, tailStep: 3000, viewHigh: 4000, viewLow: 2000 };
const read = (dir: string, f: string) => fs.readFileSync(join(dir, f), "utf8");

test("restart on the same home: view, frozen tail, pins and the next context are identical", async () => {
  const r = await boot({ limits: lim, llm: fakeLlm() });
  await r.append("pi", msgs(60, 0, 300));
  await settled(r.d.chat(r.repo));
  await r.post("/v1/pin", { repo: r.repo, id: 5 });
  await r.post("/v1/pin", { repo: r.repo, id: 2 });
  const c0 = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  await r.append("cc", msgs(5, 100, 300));
  const c1 = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  assert.ok(c1.tailStart > 0 && c1.viewEnd === c1.tailStart, "the view holds merged lines");
  const h = r.d.chat(r.repo);
  const before = { view: read(h.dir, "view.json"), pins: read(h.dir, "pins.json"), cv: read(h.dir, "compaction-view.json"), tail: structuredClone(h.tailState), viewState: structuredClone(h.view.state()) };
  await r.stop();
  const r2 = await boot({ home: r.home, repo: r.repo, limits: lim, llm: null });
  const h2 = r2.d.chat(r.repo);
  assert.equal(read(h2.dir, "view.json"), before.view);
  assert.equal(read(h2.dir, "pins.json"), before.pins);
  assert.equal(read(h2.dir, "compaction-view.json"), before.cv);
  assert.deepEqual(h2.tailState, before.tail);
  assert.deepEqual(h2.view.state(), before.viewState);
  assert.deepEqual(h2.pins, [2, 5]);
  const c2 = await r2.post("/v1/context", { repo: r.repo, ...ctxReq() });
  assert.deepEqual(c2, c1, "context after the restart equals the one before it");
  assert.equal(c0.fits, true);
});

test("compactor with an injected LLM builds every leaf and merge once, with the right job kinds", async () => {
  const calls: any[] = [];
  const r = await boot({ limits: lim, llm: fakeLlm(calls, "s".repeat(300)) });
  await r.append("cc", msgs(40, 0, 700));
  const h = r.d.chat(r.repo);
  await settled(h);
  let want = 0;
  for (let w = 40; w >= 1; w = Math.floor(w / 2)) want += w;
  assert.equal(h.tree.nodes.size, want, "a full tree over 40 leaves");
  const jobs = calls.map((c) => c.job);
  assert.equal(jobs.filter((j) => j === "leaf").length, 40);
  assert.ok(jobs.filter((j) => j === "merge").length > 0);
  assert.match(calls[0].system, /You are Pygmy/);
  const status = (await r.call("GET", `/v1/status?repo=${encodeURIComponent(r.repo)}`)).body.text as string;
  assert.match(status, /nodes built: 78/);
  assert.match(status, /pending leaves: 0  ready merges: 0  running: 0/);
  assert.match(status, /compactor: upstream configured, model injected/);
  assert.match(status, /call time leaf: p50 \d+ ms/);
});

test("without an upstream the leaves stay pending, status says so, and nothing crashes", async () => {
  const r = await boot({ limits: lim, llm: null });
  await r.append("cc", msgs(10, 0, 700));
  await new Promise((ok) => setTimeout(ok, 100));
  const h = r.d.chat(r.repo);
  assert.equal(h.tree.pendingLeaves(), 10);
  assert.equal(h.tree.nodes.size, 0);
  const status = (await r.call("GET", `/v1/status?repo=${encodeURIComponent(r.repo)}`)).body.text as string;
  assert.match(status, /compactor: no upstream configured/);
  assert.match(status, /pending leaves: 10 /);
  assert.match(status, /messages: 10 /);
  const c = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  assert.equal(c.fits, true);
  assert.ok(!fs.existsSync(join(h.dir, "errors.jsonl")));
  assert.equal((await r.call("GET", "/v1/health")).status, 200);
});

test("status of a repo without a chat creates nothing", async () => {
  const r = await boot();
  const x = await r.call("GET", `/v1/status?repo=${encodeURIComponent(r.repo)}`);
  assert.match(x.body.text, /no pygmy chat for .* yet/);
  assert.ok(!fs.existsSync(join(r.home, "chats")));
  assert.equal((await r.call("GET", `/v1/pins?repo=${encodeURIComponent(r.repo)}`)).body.text, "no pins");
});

test("a context request waiting for leaves does not hold up appends, and returns built lines once the compactor catches up", async () => {
  let open!: () => void;
  const gate = new Promise<void>((ok) => (open = ok));
  const llm = async () => (await gate, { content: [{ type: "text" as const, text: "sum" }], stopReason: "stop" });
  const r = await boot({ limits: { ...lim, viewHigh: 100_000, viewLow: 50_000 }, llm, waitCapMs: 5000 });
  await r.append("cc", msgs(30, 0, 700));
  let done = false;
  const ctx = r.post("/v1/context", { repo: r.repo, ...ctxReq() }).then((c) => ((done = true), c));
  await new Promise((ok) => setTimeout(ok, 100));
  assert.equal(done, false, "the context is waiting for leaves");
  assert.deepEqual((await r.append("pi", msgs(1, 500))).ids, [30], "an append is served while the context waits");
  assert.equal(done, false);
  open();
  const c = await ctx;
  assert.equal(c.fits, true);
  assert.ok(!c.blocks.join("").includes("(not summarized yet"));
  assert.ok(c.tailStart > 0);
});
