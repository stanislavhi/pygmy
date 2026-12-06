import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after } from "node:test";
import { boot, ctxReq, mkdir, msgs, until } from "./helpers.ts";

const SECRET = "Bearer SECRET-OAUTH-TOKEN-9";
const servers: ReturnType<typeof createServer>[] = [];
after(() => servers.forEach((s) => (s.closeAllConnections(), s.close())));
const grep = (dir: string, needle: string): string[] => {
  const hits: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) if (e.isFile() && !fs.lstatSync(join(e.parentPath, e.name)).isSocket() && fs.readFileSync(join(e.parentPath, e.name)).includes(needle)) hits.push(join(e.parentPath, e.name));
  return hits;
};
const metrics = (dir: string) => (fs.existsSync(join(dir, "metrics.jsonl")) ? fs.readFileSync(join(dir, "metrics.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const usage = (repo: string, over: Record<string, unknown> = {}) => ({ repo, agent: "cc", input: 1200, cacheRead: 90000, cacheWrite: 800, output: 300, sentBytes: 270_000, ...over });

async function fakeUpstream(status = 200) {
  const seen: { headers: Record<string, any>; body: any }[] = [];
  const s = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    seen.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(status === 200 ? { content: [{ type: "text", text: "S" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } } : { error: { type: "authentication_error" } }));
  });
  servers.push(s);
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, seen };
}

test("/usage feeds calibration and the anchor; /end writes one turn metric like pi-unii's", async () => {
  const r = await boot();
  await r.append("cc", msgs(5));
  const c0 = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  assert.equal(c0.budget.bytesPerToken, 3);
  await r.post("/v1/begin", { repo: r.repo, agent: "cc" });
  await r.post("/v1/usage", usage(r.repo));
  await r.post("/v1/usage", usage(r.repo, { input: 50, cacheRead: 91000, cacheWrite: 0, sentBytes: 272_000 }));
  assert.deepEqual(metrics(r.d.chat(r.repo).dir), [], "nothing before the turn ends");
  await r.post("/v1/end", { repo: r.repo, agent: "cc" });
  const m = metrics(r.d.chat(r.repo).dir);
  assert.equal(m.length, 1);
  assert.deepEqual({ ...m[0], at: 0 }, { at: 0, cacheRead: 181000, cacheWrite: 800, input: 1250, viewChanged: true, tailStartChanged: true });
  const c1 = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  assert.ok(Math.abs(c1.budget.bytesPerToken - 272_000 / 91_050) < 0.01, `calibrated to the last call: ${c1.budget.bytesPerToken}`);
  // the status shows the turn in the cache share
  const st = (await r.call("GET", `/v1/status?repo=${encodeURIComponent(r.repo)}`)).body.text as string;
  assert.match(st, /cache/i);
});

test("/usage anchors the budget on the real token count of the last call", async () => {
  const r = await boot();
  await r.append("cc", msgs(5));
  const req = ctxReq({ window: 100_000, maxOutput: 8000, fixedBytes: 100_000 });
  const c0 = await r.post("/v1/context", { repo: r.repo, ...req });
  await r.post("/v1/usage", usage(r.repo, { input: 20_000, cacheRead: 0, cacheWrite: 0, sentBytes: 200_000 }));
  const c1 = await r.post("/v1/context", { repo: r.repo, ...req });
  assert.notEqual(c1.budget.bytes, c0.budget.bytes, "the anchor changes the estimate");
  const bpt = c1.budget.bytesPerToken;
  assert.ok(Math.abs(c1.budget.raw - Math.floor((92_000 - 20_000) * bpt + 200_000 - (100_000 + c1.budget.viewBytes))) <= 1);
});

test("/usage, /begin, /end, /upstream validate their body", async () => {
  const r = await boot();
  await r.append("cc", msgs(1));
  for (const [p, b] of [
    ["/v1/usage", { ...usage(r.repo), input: -1 }],
    ["/v1/usage", { ...usage(r.repo), sentBytes: "x" }],
    ["/v1/usage", { ...usage(r.repo), agent: "bad agent" }],
    ["/v1/begin", { repo: "relative", agent: "cc" }],
    ["/v1/end", { repo: r.repo }],
    ["/v1/upstream", { headers: "x" }],
    ["/v1/upstream", { headers: { a: 1 } }],
    ["/v1/upstream", {}],
  ] as const) assert.equal((await r.call("POST", p, b)).status, 400, `${p} ${JSON.stringify(b)}`);
  assert.equal((await r.call("POST", "/v1/usage", usage(r.repo), null)).status, 401);
  assert.equal((await r.call("POST", "/v1/upstream", { headers: {} }, null)).status, 401);
});

test("/begin and /end gate the compactor: while a turn streams, one live leaf at a time", async () => {
  let running = 0;
  let peak = 0;
  const gates: (() => void)[] = [];
  const llm = async () => {
    running++;
    peak = Math.max(peak, running);
    await new Promise<void>((ok) => gates.push(ok));
    running--;
    return { content: [{ type: "text" as const, text: "s" }], stopReason: "stop" };
  };
  const r = await boot({ llm, limits: { concurrency: 4 } as any });
  await r.post("/v1/begin", { repo: r.repo, agent: "cc" });
  const h = r.d.chat(r.repo);
  assert.equal(h.compactor.streaming, true);
  await r.append("cc", msgs(20, 0, 700));
  await until(() => running >= 1);
  await new Promise((ok) => setTimeout(ok, 60));
  assert.equal(peak, 1, "streaming: at most one job");
  await r.post("/v1/end", { repo: r.repo, agent: "cc" });
  assert.equal(h.compactor.streaming, false);
  await until(() => running >= 4);
  assert.equal(peak, 4, "idle again: full concurrency");
  for (let k = 0; k < 200; k++) gates.forEach((g) => g());
});

test("/upstream headers live in memory only: the compactor uses them, no file or /status shows them, a restart forgets them", async () => {
  const up = await fakeUpstream();
  const env = (home: string) => ({ PYGMY_HOME: home, PYGMY_UPSTREAM_URL: up.url });
  const home = mkdir("pygmy-home-");
  const r = await boot({ home, llm: undefined, env: env(home) });
  await r.append("cc", msgs(1, 0, 700));
  await until(() => up.seen.length >= 1);
  assert.equal(up.seen[0].headers.authorization, undefined, "nothing known yet");
  assert.deepEqual(await r.post("/v1/upstream", { headers: { Authorization: SECRET, "anthropic-beta": "oauth-2025-04-20", host: "evil", "content-length": "3" } }), { ok: true });
  await r.append("cc", msgs(1, 5, 700));
  await until(() => up.seen.some((s) => s.headers.authorization === SECRET));
  const s = up.seen.find((x) => x.headers.authorization === SECRET)!;
  assert.equal(s.headers["anthropic-beta"], "oauth-2025-04-20");
  assert.notEqual(s.headers.host, "evil");
  assert.equal(s.body.system[0].text, "You are Claude Code, Anthropic's official CLI for Claude.", "OAuth credentials are only valid with the Claude Code identity first");
  assert.match(s.body.system[1].text, /You are Pygmy/);
  const st = (await r.call("GET", `/v1/status?repo=${encodeURIComponent(r.repo)}`)).body.text as string;
  assert.ok(!st.includes("SECRET"));
  await new Promise((ok) => setTimeout(ok, 50));
  assert.deepEqual(grep(home, "SECRET-OAUTH"), []);
  await r.stop();
  const n = up.seen.length;
  const r2 = await boot({ home, repo: r.repo, llm: undefined, env: env(home) });
  await r2.append("cc", msgs(1, 9, 700));
  await until(() => up.seen.length > n);
  assert.equal(up.seen.at(-1)!.headers.authorization, undefined, "headers did not survive the restart");
  assert.deepEqual(grep(home, "SECRET-OAUTH"), []);
});

test("a headers file still wins over /upstream headers, and x-api-key credentials get no Claude Code identity block", async () => {
  const up = await fakeUpstream();
  const home = mkdir("pygmy-home-");
  const f = join(mkdir("pygmy-hdr-"), "h.json");
  fs.writeFileSync(f, JSON.stringify({ "x-api-key": "file-key" }));
  const r = await boot({ home, llm: undefined, env: { PYGMY_HOME: home, PYGMY_UPSTREAM_URL: up.url, PYGMY_UPSTREAM_HEADERS_FILE: f } });
  await r.post("/v1/upstream", { headers: { authorization: SECRET } });
  await r.append("cc", msgs(1, 0, 700));
  await until(() => up.seen.length >= 1);
  assert.equal(up.seen[0].headers["x-api-key"], "file-key");
  assert.equal(up.seen[0].headers.authorization, undefined);
  assert.match(up.seen[0].body.system[0].text, /You are Pygmy/);
});
