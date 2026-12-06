import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { detectRepo } from "../src/proxy.ts";
import { boot, mkdir } from "./helpers.ts";
import { HEADERS, SECRET, ccPost, fakeAnthropic, fakeDaemon, grepDir, jsonl, proxyOn, send, until2 } from "./proxy-helpers.ts";
import { CC_SYSTEM, asst, ccReq, text, toolResult, toolUse, user, validShape, marks } from "./fixtures.ts";

const env = (up: string, more: Record<string, string> = {}) => ({ PYGMY_PROXY_UPSTREAM: up, ...more });
const ctxOf = (body: any, marker: string) => {
  const c = body.messages[0].content;
  const at = c.findIndex((b: any) => b.text?.startsWith(marker));
  return { ctx: c.slice(0, at) as any[], rest: c.slice(at) as any[] };
};

// ---- pass-through

test("pass-through: headers, path, query, body and SSE bytes are forwarded unchanged", async () => {
  const up = await fakeAnthropic();
  const p = await proxyOn(env(up.url, { PYGMY_PROXY_MODE: "pass" }));
  const raw = `{ "model" : "m",\n "stream":true, "messages":[{"role":"user","content":"héllo  "}] }`;
  const r = await send(p.port, { path: "/v1/messages?beta=true", headers: { ...HEADERS, "x-custom": "abc", "x-pygmy-repo": "/nope" }, body: raw });
  const s = up.seen[0];
  assert.equal(s.url, "/v1/messages?beta=true");
  assert.equal(s.method, "POST");
  assert.equal(s.raw.toString("utf8"), raw, "request body byte-identical");
  for (const [k, v] of Object.entries(HEADERS)) assert.equal(s.headers[k], v, k);
  assert.equal(s.headers["x-custom"], "abc");
  assert.equal(s.headers["x-pygmy-repo"], undefined, "our own header is not forwarded");
  assert.equal(s.headers.host, up.url.replace("http://", ""), "host is the upstream's");
  assert.equal(r.status, 200);
  assert.equal(r.headers["content-type"], "text/event-stream");
  assert.equal(r.headers["x-up"], "1");
  const { sse } = await import("./proxy-helpers.ts");
  assert.deepEqual(r.body, Buffer.concat(sse()), "SSE bytes identical, split lines and characters included");
});

test("pass-through: other paths and methods are untouched, also in rewrite mode; count_tokens is not rewritten", async () => {
  const up = await fakeAnthropic();
  const p = await proxyOn(env(up.url));
  const g = await send(p.port, { method: "GET", path: "/v1/models?limit=5&x=a%20b", headers: HEADERS });
  assert.equal(g.status, 200);
  assert.deepEqual(JSON.parse(g.body.toString()), { path: "/v1/models?limit=5&x=a%20b", method: "GET" });
  const body = JSON.stringify(ccReq([user("hi")]));
  const c = await send(p.port, { path: "/v1/messages/count_tokens", headers: HEADERS, body });
  assert.equal(c.status, 200);
  assert.equal(up.seen[1].url, "/v1/messages/count_tokens");
  assert.equal(up.seen[1].raw.toString(), body);
  assert.equal(up.seen[1].headers.authorization, SECRET);
  const d = await send(p.port, { method: "DELETE", path: "/v1/files/abc", headers: HEADERS });
  assert.equal(JSON.parse(d.body.toString()).method, "DELETE");
});

test("pass-through: the client aborting aborts the upstream request", async () => {
  const up = await fakeAnthropic({ hang: true });
  const p = await proxyOn(env(up.url, { PYGMY_PROXY_MODE: "pass" }));
  await assert.rejects(send(p.port, { path: "/v1/messages", headers: HEADERS, body: JSON.stringify({ stream: true, messages: [] }), onFirstChunk: (abort) => abort() }));
  await until2(() => up.closed.includes("/v1/messages"));
});

test("pass-through: an unreachable upstream gives 502 without echoing any header", async () => {
  const p = await proxyOn(env("http://127.0.0.1:1", { PYGMY_PROXY_MODE: "pass" }));
  const r = await ccPost(p.port, { stream: true, messages: [] });
  assert.equal(r.status, 502);
  assert.ok(!r.body.toString().includes("SECRET"));
});

test("the proxy answers /__pygmy/health itself", async () => {
  const up = await fakeAnthropic();
  const p = await proxyOn(env(up.url));
  const r = await send(p.port, { method: "GET", path: "/__pygmy/health" });
  assert.equal(JSON.parse(r.body.toString()).ok, true);
  assert.equal(up.seen.length, 0);
});

// ---- recorder

test("recorder: bodies, status and parsed usage as JSONL; headers never; other paths not recorded", async () => {
  const up = await fakeAnthropic();
  const dir = mkdir("pygmy-rec-");
  const rec = join(dir, "rec.jsonl");
  const p = await proxyOn(env(up.url, { PYGMY_PROXY_MODE: "pass", PYGMY_PROXY_RECORD: rec }));
  const b1 = ccReq([user("hello")]);
  await ccPost(p.port, b1);
  await ccPost(p.port, { ...b1, stream: false });
  await send(p.port, { path: "/v1/messages/count_tokens", headers: HEADERS, body: JSON.stringify(b1) });
  await until2(() => jsonl(rec).length === 2);
  const [a, b] = jsonl(rec);
  assert.deepEqual(a.body, b1);
  assert.equal(a.path, "/v1/messages");
  assert.equal(a.status, 200);
  assert.deepEqual(a.usage, { input: 10, cacheRead: 5, cacheWrite: 2, output: 7, stop: "end_turn" });
  assert.deepEqual(b.usage, { input: 3, cacheRead: 1, cacheWrite: 2, output: 4, stop: "end_turn" });
  assert.equal(a.mode, "pass");
  assert.equal(fs.statSync(rec).mode & 0o777, 0o600);
  assert.deepEqual(grepDir(dir, "SECRET"), []);
  assert.ok(!fs.readFileSync(rec, "utf8").includes("oauth-2025"), "no header value of any kind");
});

test("detectRepo: PYGMY_REPO env, then x-pygmy-repo, then the system prompt", () => {
  const system = CC_SYSTEM("/from/system");
  assert.deepEqual(detectRepo({ env: "/from/env", header: "/from/header", system }), { repo: "/from/env", source: "env" });
  assert.deepEqual(detectRepo({ header: "/from/header", system }), { repo: "/from/header", source: "header" });
  assert.deepEqual(detectRepo({ system }), { repo: "/from/system", source: "system" });
  assert.deepEqual(detectRepo({ env: "", header: "relative", system }), { repo: "/from/system", source: "system" });
  assert.equal(detectRepo({ system: [text("none")] }), undefined);
});

// ---- rewrite, with a real daemon

const conversation = (repo: string) => {
  const t1 = [user("turn1 q " + "w".repeat(80))];
  const a1 = asst("héllo"); // what the fake upstream streams, as Claude Code resends it
  const t2 = [...t1, a1, user("turn2 q")];
  const loop1 = [...t2, asst(toolUse("x1", "ls")), user(toolResult("x1", "out1"))];
  const loop2 = [...loop1, asst(toolUse("x2", "pwd")), user(toolResult("x2", "/x"))];
  const t3 = [...loop2, asst("turn2 done"), user("turn3 q")];
  return [t1, t2, loop1, loop2, t3].map((m) => structuredClone(ccReq(m, repo)));
};

test("rewrite: three turns through the proxy and a real daemon", async () => {
  const r = await boot();
  const up = await fakeAnthropic({ stops: ["end_turn", "tool_use", "tool_use", "end_turn", "end_turn"] });
  const p = await proxyOn(env(up.url), r.home);
  const reqs = conversation(r.repo);
  const h = r.d.chat(r.repo);
  const counts: number[] = [];
  for (const q of reqs) {
    assert.equal((await ccPost(p.port, q)).status, 200);
    await new Promise((ok) => setTimeout(ok, 120)); // a turn's last call stores the turn after its response ended
    counts.push(h.count);
  }
  const all = () => Array.from({ length: h.count }, (_, i) => h.readMessage(i)!.text);
  const sent = up.messages().map((s) => s.json);
  assert.equal(sent.length, 5);
  assert.deepEqual(counts, [2, 2, 2, 8, 11], "a turn is stored when its last call ends (its user message and answer), the earlier turns by the next request, each once");
  assert.deepEqual(all().slice(0, 2).map((t) => t.slice(0, 7)), ["turn1 q", "héllo"]);
  assert.equal(new Set(all()).size, 9, "the fake upstream answers the same text every time");
  assert.equal(JSON.stringify(sent.map((s: any) => JSON.stringify(s.messages).split("turn3 q").length - 1)), "[0,0,0,0,1]");
  assert.equal(h.readMessage(0)!.agent, "cc");

  // turn 2: the context and only the turn's own raw messages
  const [, t2a, t2b, t2c] = sent;
  assert.deepEqual(t2a.messages.map((m: any) => m.role), ["user"]);
  assert.deepEqual(t2b.messages.map((m: any) => m.role), ["user", "assistant", "user"]);
  assert.deepEqual(t2c.messages.map((m: any) => m.role), ["user", "assistant", "user", "assistant", "user"]);
  assert.deepEqual(t2c.messages.slice(1), reqs[3].messages.slice(3), "the raw loop messages are Claude Code's own");
  assert.ok(!JSON.stringify(t2c.messages.slice(1)).includes("turn1"));
  const c2 = ctxOf(t2a, "turn2 q");
  assert.ok(c2.ctx.some((b) => b.text.includes("<chat>")) && c2.ctx.some((b) => b.text.includes("<recent>")));
  assert.ok(c2.ctx.some((b) => b.text.includes("héllo")), "the turn before is in the tail");
  assert.ok(!c2.ctx.some((b) => b.text.includes("turn2 q")), "the turn's own user message is not in the tail: it is sent raw");

  // every call of the tool loop: byte-identical context, built once per user turn
  for (const t of [t2b, t2c]) assert.equal(JSON.stringify(ctxOf(t, "turn2 q").ctx), JSON.stringify(c2.ctx));
  assert.equal(p.stats.context, 3, "one /context per user turn: 3 turns, 5 calls");

  // across two turns without a jump the context prefix is byte-identical
  const c3 = ctxOf(sent[4], "turn3 q");
  const n = c2.ctx.length - 1; // the last block ends with </recent> and the clock
  const texts = (bs: any[]) => JSON.stringify(bs.map((b) => b.text)); // the tail mark moves to the new last block by design
  assert.equal(texts(c3.ctx.slice(0, n)), texts(c2.ctx.slice(0, n)));
  assert.ok(c3.ctx.length > c2.ctx.length);

  // Claude Code's system first and untouched, prompt after it; valid shape; at most 4 marks
  for (const [k, t] of sent.entries()) {
    assert.deepEqual(t.system.slice(0, 3), [...reqs[k].system], "system blocks");
    assert.match(t.system[3].text, /You are Pygmy/);
    assert.match(t.system[4].text, /pygmy zoom <id> <n>/);
    assert.equal(validShape(t.messages), undefined, `request ${k}`);
    assert.ok(marks(t) <= 4, `request ${k}: ${marks(t)} marks`);
    assert.equal(t.model, reqs[k].model);
    assert.equal(t.max_tokens, reqs[k].max_tokens);
    assert.equal(t.stream, true);
    assert.deepEqual(t.metadata, reqs[k].metadata);
  }
  const first = sent[1].messages[0].content;
  assert.ok(first.filter((b: any) => b.cache_control).length >= 1, "a mark on the tail (the view is still empty, so it has none)");
  // content-length matches what was sent
  for (const s of up.messages()) assert.equal(Number(s.headers["content-length"]), s.raw.length);
  assert.equal(up.messages()[0].headers.authorization, SECRET);

  // usage: begin at the first call of a turn, one turn metric at its end
  await until2(() => fs.existsSync(join(h.dir, "metrics.jsonl")) && jsonl(join(h.dir, "metrics.jsonl")).length === 3);
  const m = jsonl(join(h.dir, "metrics.jsonl"));
  assert.deepEqual(m.map((x) => [x.input, x.cacheRead, x.cacheWrite]), [[10, 5, 2], [30, 15, 6], [10, 5, 2]], "turn 2 sums its three calls");
  assert.equal(h.compactor.streaming, false);
  assert.deepEqual([p.stats.begin, p.stats.end], [3, 3]);
  assert.ok(p.stats.usage >= 5);
});

test("rewrite: a request that is no main-agent call (no tools; no stream) goes through byte-identical, without the daemon", async () => {
  const r = await boot();
  const up = await fakeAnthropic();
  const p = await proxyOn(env(up.url), r.home);
  const a = JSON.stringify(ccReq([user("title this")], r.repo, { tools: [] }));
  const b = JSON.stringify(ccReq([user("quota")], r.repo, { stream: false }));
  await ccPost(p.port, a);
  await ccPost(p.port, b);
  assert.deepEqual(up.seen.map((s) => s.raw.toString()), [a, b]);
  assert.equal(p.stats.append + p.stats.context, 0);
  assert.equal(fs.existsSync(join(r.home, "chats")), false);
});

test("repo: env wins; x-pygmy-repo header; system prompt or system message; none passes through unchanged with a reason", async () => {
  const r = await boot();
  const other = mkdir("pygmy-repo2-");
  const up = await fakeAnthropic();
  const two = (q: string, repo = r.repo) => ccReq([user(q), asst("ok"), user("next")], repo);
  // system prompt
  let p = await proxyOn(env(up.url), r.home);
  await ccPost(p.port, two("via system"));
  assert.equal(r.d.chat(r.repo).readMessage(0)!.text, "via system");
  // Claude Code 2.1.329 puts the line in a role:system message
  const moved = two("via message", other);
  moved.system = moved.system.map((b: any) => ({ ...b, text: b.text.replace(/ - Primary working directory:.*\n/, "") }));
  moved.messages.splice(1, 0, { role: "system", content: [text(`hook\nPrimary working directory: ${r.repo}`)] });
  await ccPost(p.port, moved);
  const h0 = r.d.chat(r.repo);
  assert.ok(Array.from({ length: h0.count }, (_, i) => h0.readMessage(i)!.text).includes("via message"), "logged to the repo the system message names");
  // header wins over the line
  await ccPost(p.port, two("via header", "/nonexistent/line"), { "x-pygmy-repo": other });
  assert.equal(r.d.chat(other).readMessage(0)!.text, "via header");
  assert.equal(up.seen.at(-1)!.headers["x-pygmy-repo"], undefined);
  // env wins over the system prompt
  const third = mkdir("pygmy-repo3-");
  p = await proxyOn(env(up.url, { PYGMY_REPO: third }), r.home);
  await ccPost(p.port, two("via env"));
  assert.equal(r.d.chat(third).readMessage(0)!.text, "via env");
  // a line that names no directory: unchanged, reason in the proxy log
  p = await proxyOn(env(up.url), r.home);
  const raw = JSON.stringify(two("nowhere", "/nonexistent/dir"));
  await ccPost(p.port, raw);
  assert.equal(up.seen.at(-1)!.raw.toString(), raw);
  assert.equal(logOf(r.home).at(-1).reason, "no-repo");
  assert.ok(!fs.readFileSync(join(r.home, "proxy.log"), "utf8").includes("nowhere"), "no request content in the log");
  // no line at all: not a main loop, not even logged
  const n = logOf(r.home).length;
  const noline = JSON.stringify({ ...two("x"), system: [text("no cwd line here")] });
  await ccPost(p.port, noline);
  assert.equal(up.seen.at(-1)!.raw.toString(), noline);
  assert.equal(logOf(r.home).length, n);
});

test("rewrite: a changed credential is posted to the daemon once; the compactor then calls Haiku with it", async () => {
  const up = await fakeAnthropic();
  const home = mkdir("pygmy-home-");
  const r = await boot({ home, llm: undefined, env: { PYGMY_HOME: home, PYGMY_UPSTREAM_URL: up.url } });
  const p = await proxyOn(env(up.url), home);
  const big = (t: string) => ccReq([user(t + " " + "z".repeat(700)), asst("ok"), user("next")], r.repo);
  await ccPost(p.port, big("one"));
  await ccPost(p.port, big("two"), {});
  assert.equal(p.stats.upstream, 1, "same headers: posted once");
  await ccPost(p.port, big("three"), { authorization: "Bearer other-token" });
  assert.equal(p.stats.upstream, 2);
  await until2(() => up.seen.some((s) => s.json?.stream === undefined && s.headers.authorization === "Bearer other-token"));
  const comp = up.seen.find((s) => s.json?.stream === undefined && s.headers.authorization === SECRET);
  assert.ok(comp, "a leaf was summarized with the proxy client's credentials");
  assert.equal(comp!.headers["anthropic-beta"], HEADERS["anthropic-beta"]);
  assert.equal(comp!.headers["x-app"], "cli");
  assert.deepEqual(grepDir(home, "SECRET"), [], "nothing persisted");
  assert.deepEqual(grepDir(home, "other-token"), []);
});

// ---- fail-open

const big = (n: number, size = 4000) => {
  const m: any[] = [];
  for (let k = 0; k < n; k++) m.push(user(`old turn ${k} ` + "q".repeat(size)), asst(`a${k}`, toolUse(`id${k}`, "ls")), user(toolResult(`id${k}`, "r".repeat(size))), asst(`done ${k}`));
  m.push(user("the current question"), asst(toolUse("cur", "ls")), user(toolResult("cur", "ok")));
  return m;
};
const logOf = (home: string) => jsonl(join(home, "proxy.log")).filter((x) => x.reason);

test("fail-open: daemon not running -> Claude Code's own system, tools and messages, reason logged", async () => {
  const up = await fakeAnthropic();
  const repo = mkdir("pygmy-repo-");
  const p = await proxyOn(env(up.url, { PYGMY_REPO: repo }));
  const body = ccReq([user("hi"), asst("yo"), user("again")], repo);
  await ccPost(p.port, body);
  assert.deepEqual(up.seen[0].json, body);
  assert.deepEqual(logOf(p.home).map((x) => x.reason), ["daemon-unreachable"]);
  assert.ok(!JSON.stringify(logOf(p.home)).includes("again"));
  assert.equal(p.stats.begin + p.stats.usage, 0);
});

test("fail-open: a huge transcript is never forwarded raw; newest messages fit the window, pairs whole", async () => {
  const up = await fakeAnthropic();
  const repo = mkdir("pygmy-repo-");
  const p = await proxyOn(env(up.url, { PYGMY_REPO: repo, PYGMY_PROXY_WINDOW: "30000" }));
  const body = ccReq(big(60), repo, { max_tokens: 4000 });
  assert.ok(JSON.stringify(body).length > 400_000);
  await ccPost(p.port, body);
  const got = up.seen[0].json;
  assert.equal(validShape(got.messages), undefined);
  assert.ok(up.seen[0].raw.length <= (30000 - 4000) * 3, `sent ${up.seen[0].raw.length}`);
  assert.deepEqual(got.messages.at(-1), body.messages.at(-1));
  assert.ok(JSON.stringify(got.messages).includes("the current question"));
  assert.ok(!JSON.stringify(got.messages).includes("old turn 0 "));
  assert.deepEqual(got.system, body.system);
  assert.equal(logOf(p.home)[0].reason, "daemon-unreachable");
});

test("fail-open: daemon slow on append or context, errors, fits:false -> fallback with the reason", async () => {
  const repo = mkdir("pygmy-repo-");
  const cases: [string, (path: string) => any, RegExp][] = [
    ["append slow", (path) => (path === "/v1/append" ? new Promise((ok) => setTimeout(() => ok({ body: { ids: [0] } }), 1500)) : { body: {} }), /^append-timeout$/],
    ["context slow", (path) => (path === "/v1/append" ? { body: { ids: [0] } } : new Promise((ok) => setTimeout(() => ok({ body: { fits: false } }), 1500))), /^context-timeout$/],
    ["append error", (path) => (path === "/v1/append" ? { status: 500, body: { error: "boom SECRET" } } : { body: {} }), /^append-error$/],
    ["fits false", (path) => (path === "/v1/append" ? { body: { ids: [0] } } : { body: { fits: false, reason: "size", count: 1 } }), /^context-unfit:size$/],
    ["garbage", (path) => (path === "/v1/append" ? { body: { ids: [0] } } : { body: { nonsense: true } }), /^context-invalid$/],
  ];
  for (const [name, h, reason] of cases) {
    const up = await fakeAnthropic();
    const home = mkdir("pygmy-home-");
    await fakeDaemon(home, (path) => (path === "/v1/begin" || path === "/v1/end" || path === "/v1/usage" || path === "/v1/upstream" ? { body: { ok: true } } : h(path)));
    const p = await proxyOn(env(up.url, { PYGMY_REPO: repo, PYGMY_PROXY_TIMEOUT_MS: "150", PYGMY_PROXY_WINDOW: "30000" }), home);
    const body = ccReq(big(30), repo, { max_tokens: 4000 });
    const t0 = Date.now();
    assert.equal((await ccPost(p.port, body)).status, 200, name);
    assert.ok(Date.now() - t0 < 1200, `${name}: did not wait for the slow daemon`);
    assert.match(logOf(home)[0].reason, reason, name);
    assert.equal(validShape(up.seen[0].json.messages), undefined, name);
    assert.ok(up.seen[0].raw.length <= 26000 * 3, name);
    assert.deepEqual(up.seen[0].json.messages.at(-1), body.messages.at(-1), name);
    assert.deepEqual(grepDir(home, "SECRET"), [], `${name}: the daemon's error text is not copied to disk`);
  }
});

test("fail-open: when not even the fixed part and the current turn fit, the request goes unchanged", async () => {
  const up = await fakeAnthropic();
  const repo = mkdir("pygmy-repo-");
  const p = await proxyOn(env(up.url, { PYGMY_REPO: repo, PYGMY_PROXY_WINDOW: "600" }));
  const raw = JSON.stringify(ccReq(big(3), repo, { max_tokens: 400 }));
  await ccPost(p.port, raw);
  assert.equal(up.seen[0].raw.toString(), raw);
  assert.equal(logOf(p.home)[0].reason, "daemon-unreachable+no-fit");
});

test("fail-open: a tool loop that outgrows the window mid-turn is not sent on the view; what cannot fit goes unchanged", async () => {
  const r = await boot();
  const up = await fakeAnthropic();
  const p = await proxyOn(env(up.url, { PYGMY_PROXY_WINDOW: "40000" }), r.home);
  const turn: any[] = [user("start the loop")];
  await ccPost(p.port, ccReq(turn.slice(), r.repo, { max_tokens: 4000 }));
  assert.match(up.seen[0].json.system[3].text, /You are Pygmy/, "the first call of the turn is on the view");
  for (let k = 0; k < 40; k++) turn.push(asst(toolUse(`L${k}`, "cat")), user(toolResult(`L${k}`, "d".repeat(6000))));
  const raw = JSON.stringify(ccReq(turn, r.repo, { max_tokens: 4000 }));
  await ccPost(p.port, raw);
  assert.equal(up.seen[1].raw.toString(), raw, "the turn itself is over the window: nothing smaller keeps the current turn");
  assert.equal(logOf(r.home).at(-1).reason, "window+no-fit");
});

test("secrets: the credential is in no file under PYGMY_HOME, the recorder, /status or the daemon store", async () => {
  const r = await boot();
  const up = await fakeAnthropic();
  const dir = mkdir("pygmy-rec-");
  const rec = join(dir, "r.jsonl");
  const p = await proxyOn(env(up.url, { PYGMY_PROXY_RECORD: rec }), r.home);
  await ccPost(p.port, ccReq([user("one " + "z".repeat(700))], r.repo));
  await ccPost(p.port, ccReq([user("one"), asst("x"), user("two")], r.repo));
  await p.close();
  const dead = await proxyOn(env("http://127.0.0.1:1", { PYGMY_PROXY_RECORD: rec }), r.home);
  await ccPost(dead.port, ccReq([user("three")], r.repo));
  const status = (await r.call("GET", `/v1/status?repo=${encodeURIComponent(r.repo)}`)).body.text as string;
  assert.ok(!status.includes("SECRET"));
  await r.d.close();
  for (const d of [r.home, dir]) assert.deepEqual(grepDir(d, "SECRET-TOKEN"), [], d);
  assert.ok(fs.readFileSync(rec, "utf8").includes("three"), "the recorder did record");
});

test("secrets: a real compactor call against an upstream that errors and echoes the credential leaves it in no file, status or log", async () => {
  const { createServer } = await import("node:http");
  const seen: string[] = [];
  const echo = createServer((req, res) => {
    req.resume();
    seen.push(String(req.headers.authorization));
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: `invalid token ${req.headers.authorization}` } }));
  });
  await new Promise<void>((ok) => echo.listen(0, "127.0.0.1", ok));
  try {
    const home = mkdir("pygmy-home-");
    const r = await boot({ home, llm: undefined, env: { PYGMY_HOME: home, PYGMY_UPSTREAM_URL: `http://127.0.0.1:${(echo.address() as any).port}` } });
    const up = await fakeAnthropic();
    const p = await proxyOn(env(up.url), home);
    await ccPost(p.port, ccReq([user("hello " + "z".repeat(700)), asst("a"), user("again " + "y".repeat(700))], r.repo));
    await until2(() => seen.length > 0);
    assert.ok(seen[0].includes("SECRET-TOKEN"), "the compactor really called with the credential");
    await new Promise((ok) => setTimeout(ok, 150));
    const status = (await r.call("GET", `/v1/status?repo=${encodeURIComponent(r.repo)}`)).body.text as string;
    assert.ok(!status.includes("SECRET"));
    await p.close();
    await r.d.close();
    assert.deepEqual(grepDir(home, "SECRET-TOKEN"), []);
  } finally {
    echo.closeAllConnections();
    echo.close();
  }
});

test("a gzip-encoded SSE response reaches the client as it came and its usage is still recorded", async () => {
  const { gzipSync } = await import("node:zlib");
  const { createServer } = await import("node:http");
  const { sse } = await import("./proxy-helpers.ts");
  const gz = gzipSync(Buffer.concat(sse({ input: 21, stop: "end_turn" })));
  const s = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
    res.write(gz.subarray(0, 20));
    setTimeout(() => res.end(gz.subarray(20)), 20);
  });
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  try {
    const rec = join(mkdir("pygmy-rec-"), "r.jsonl");
    const p = await proxyOn(env(`http://127.0.0.1:${(s.address() as any).port}`, { PYGMY_PROXY_MODE: "pass", PYGMY_PROXY_RECORD: rec }));
    const r = await ccPost(p.port, ccReq([user("x")]));
    assert.deepEqual(r.body, gz);
    await until2(() => jsonl(rec).length === 1);
    assert.equal(jsonl(rec)[0].usage.input, 21);
  } finally {
    s.closeAllConnections();
    s.close();
  }
});
