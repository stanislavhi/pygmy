// C2 (retry chain), S3 (credentials after a daemon restart), S4 (planning errors), S5 (deadline, chunks), S6 (/end), nits.
import { internals } from "../src/proxy.ts";
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { boot, ctxReq, mkdir, msgs } from "./helpers.ts";
import { HEADERS, ccPost, fakeAnthropic, fakeDaemon, jsonl, proxyOn, send, until2 } from "./proxy-helpers.ts";
import { asst, ccReq, toolResult, toolUse, user, validShape } from "./fixtures.ts";

const big = (n: number, size = 4000) => {
  const m: any[] = [];
  for (let k = 0; k < n; k++) m.push(user(`old turn ${k} ` + "q".repeat(size)), asst(`a${k}`, toolUse(`id${k}`, "ls")), user(toolResult(`id${k}`, "r".repeat(size))), asst(`done ${k}`));
  m.push(user("the current question"));
  return m;
};
const viewed = (j: any) => JSON.stringify(j?.messages ?? []).includes("<chat>");
const CTX = { fits: true, blocks: ["<chat>\n0+1|a\n", "</chat>", "<recent>\n0 user: q\n", "</recent>\nnow: x"], viewClose: 1, tailAt: 2, budget: { bytesPerToken: 3 } };
const okDaemon = (path: string) => ({ body: path === "/v1/context" ? CTX : { ok: true, ids: [0] } });

// ---- C2

test("C2: the last alternative is the window-bounded fallback, never the raw body; when it fits the same body goes through", async () => {
  const r = await boot();
  const up = await fakeAnthropic({ reject: (j) => (viewed(j) ? "view refused" : undefined) });
  const rec = join(r.home, "rec.jsonl");
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo, PYGMY_PROXY_RECORD: rec }, r.home);
  const body = ccReq([user("one"), asst("two"), user("three")], r.repo);
  const res = await ccPost(p.port, body);
  assert.equal(res.status, 200);
  const sent = up.messages().map((s) => s.json);
  assert.equal(sent.length, 3, "system-first, after-turn, fallback");
  assert.ok(!viewed(sent[2]));
  assert.equal(jsonl(rec).at(-1).shape, "fallback");
  assert.equal(validShape(sent[2].messages), undefined);
});

test("C2: a 400 'prompt is too long' is not retried on another shape: the fallback is sent once", async () => {
  const r = await boot();
  const up = await fakeAnthropic({ reject: (j) => (viewed(j) ? "prompt is too long: 250001 tokens > 200000 maximum" : undefined) });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const res = await ccPost(p.port, ccReq([user("one"), asst("two"), user("three")], r.repo));
  assert.equal(res.status, 200);
  const sent = up.messages().map((s) => s.json);
  assert.equal(sent.length, 2, "the rewrite, then the fallback: no after-turn in between");
  assert.ok(viewed(sent[0]) && !viewed(sent[1]));
});

test("C2: every retry stays within the window", async () => {
  const home = mkdir("pygmy-home-");
  const repo = mkdir("pygmy-repo-");
  await fakeDaemon(home, okDaemon);
  const up = await fakeAnthropic({ reject: (j) => (viewed(j) ? "view refused" : undefined) });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: repo, PYGMY_PROXY_WINDOW: "60000" }, home);
  const body = ccReq(big(40), repo, { max_tokens: 4000 });
  assert.ok(JSON.stringify(body).length > 300_000);
  await ccPost(p.port, body);
  const seen = up.seen.filter((s) => s.url === "/v1/messages");
  assert.equal(seen.length, 3, "rewrite, after-turn, fallback");
  assert.ok(viewed(seen[0].json), "the first body is the rewrite");
  for (const s of seen) assert.ok(s.raw.length <= (60000 - 4000) * 3, `a body of ${s.raw.length} bytes is over the window`);
  assert.ok(!viewed(seen.at(-1)!.json));
  assert.ok(JSON.stringify(seen.at(-1)!.json.messages).includes("the current question"));
});

// ---- S3

test("S3: after the daemon restarts the credentials are posted to /upstream again", async () => {
  const home = mkdir("pygmy-home-");
  const repo = mkdir("pygmy-repo-");
  const d1 = await fakeDaemon(home, okDaemon);
  const up = await fakeAnthropic();
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: repo }, home);
  await ccPost(p.port, ccReq([user("t1")], repo));
  assert.equal(d1.calls.filter((c) => c.path === "/v1/upstream").length, 1);
  await ccPost(p.port, ccReq([user("t1"), asst("x"), user("t2")], repo));
  assert.equal(d1.calls.filter((c) => c.path === "/v1/upstream").length, 1, "same daemon, same credentials: once");
  const d2 = await fakeDaemon(home, okDaemon); // a new daemon: new port, empty memory
  await ccPost(p.port, ccReq([user("t1"), asst("x"), user("t2"), asst("y"), user("t3")], repo));
  assert.equal(d2.calls.filter((c) => c.path === "/v1/upstream").length, 1);
});

// ---- S4

test("S4: an exception while planning sends the window-bounded fallback, not the raw body", async () => {
  const up = await fakeAnthropic();
  const repo = mkdir("pygmy-repo-");
  const home = mkdir("pygmy-home-");
  internals.onPlan = () => {
    throw new Error("injected");
  };
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: repo, PYGMY_PROXY_WINDOW: "30000" }, home);
  const body = ccReq(big(40), repo, { max_tokens: 4000 });
  assert.equal((await ccPost(p.port, body)).status, 200);
  internals.onPlan = undefined;
  const got = up.seen[0];
  assert.ok(got.raw.length <= (30000 - 4000) * 3, `sent ${got.raw.length}`);
  assert.equal(validShape(got.json.messages), undefined);
  assert.ok(JSON.stringify(got.json.messages).includes("the current question"));
  const l = jsonl(join(home, "proxy.log")).find((x) => x.reason === "proxy-error");
  assert.ok(l, "logged");
  assert.ok(!JSON.stringify(l).includes("injected"), "no error text from inside");
});

test("S4: a repo path that is not readable is 'no repo', any other error is a fallback", async () => {
  const up = await fakeAnthropic();
  const home = mkdir("pygmy-home-");
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: "/definitely/not/here" }, home);
  assert.equal((await ccPost(p.port, ccReq([user("x")], "/definitely/not/here"))).status, 200);
  assert.equal(jsonl(join(home, "proxy.log")).at(-1).reason, "no-repo");
});

// ---- S5

test("S5: one deadline across /upstream, /append and /context: past it the request goes as a fallback, within the deadline", async () => {
  const home = mkdir("pygmy-home-");
  const repo = mkdir("pygmy-repo-");
  const slow = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
  await fakeDaemon(home, async (path) => {
    if (path === "/v1/upstream" || path === "/v1/append") await slow(250);
    return okDaemon(path);
  });
  const up = await fakeAnthropic();
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: repo, PYGMY_PROXY_PLAN_MS: "400", PYGMY_PROXY_TIMEOUT_MS: "2000", PYGMY_PROXY_WINDOW: "30000" }, home);
  const body = ccReq(big(30), repo, { max_tokens: 4000 });
  const t0 = Date.now();
  await ccPost(p.port, body);
  assert.ok(Date.now() - t0 < 900, `took ${Date.now() - t0} ms`);
  assert.equal(jsonl(join(home, "proxy.log")).find((x) => x.event === "fallback")?.reason, "plan-deadline");
  assert.ok(!viewed(up.seen[0].json));
  assert.ok(up.seen[0].raw.length <= 26000 * 3);
});

test("S5: /append bodies are cut by bytes (at most 4 MB each), not by item count", async () => {
  const home = mkdir("pygmy-home-");
  const repo = mkdir("pygmy-repo-");
  const d = await fakeDaemon(home, okDaemon);
  const up = await fakeAnthropic();
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: repo }, home);
  const m: any[] = [];
  for (let k = 0; k < 6; k++) m.push(user(`m${k} ` + "w".repeat(900_000)), asst(`a${k}`));
  m.push(user("now"));
  await ccPost(p.port, ccReq(m, repo));
  const appends = d.calls.filter((c) => c.path === "/v1/append");
  assert.ok(appends.length >= 2, `${appends.length} appends`);
  for (const c of appends) assert.ok(Buffer.byteLength(JSON.stringify(c.body)) <= 4 * 1024 * 1024, "over 4 MB");
  assert.ok(appends.reduce((a, c) => a + c.body.items.length, 0) >= 12);
});

test("S5: the proxy sends the client's deadline to /context", async () => {
  const home = mkdir("pygmy-home-");
  const repo = mkdir("pygmy-repo-");
  const d = await fakeDaemon(home, okDaemon);
  const up = await fakeAnthropic();
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: repo, PYGMY_PROXY_PLAN_MS: "3000" }, home);
  const t0 = Date.now();
  await ccPost(p.port, ccReq([user("x")], repo));
  const c = d.calls.find((x) => x.path === "/v1/context")!;
  assert.ok(c.body.deadline > t0 && c.body.deadline <= t0 + 3100, `${c.body.deadline - t0}`);
});

// ---- S6

test("S6: a turn whose last call was not a rewrite still ends: /end after the fallback or unchanged call", async () => {
  const home = mkdir("pygmy-home-");
  const repo = mkdir("pygmy-repo-");
  const d = await fakeDaemon(home, okDaemon);
  const up = await fakeAnthropic({ stops: ["tool_use", "end_turn"] });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: repo, PYGMY_PROXY_WINDOW: "40000" }, home);
  const turn: any[] = [user("start the loop")];
  await ccPost(p.port, ccReq(turn.slice(), repo, { max_tokens: 4000 }));
  assert.equal(d.calls.filter((c) => c.path === "/v1/begin").length, 1);
  for (let k = 0; k < 40; k++) turn.push(asst(toolUse(`L${k}`, "cat")), user(toolResult(`L${k}`, "d".repeat(6000))));
  await ccPost(p.port, ccReq(turn, repo, { max_tokens: 4000 }));
  assert.equal(jsonl(join(home, "proxy.log")).at(-1).reason, "window+no-fit", "the last call of the turn was not a rewrite");
  await until2(() => d.calls.some((c) => c.path === "/v1/end"));
  assert.equal(d.calls.filter((c) => c.path === "/v1/end").length, 1);
});

// ---- nits

test("nit: the model's window comes from the request: 200000 unless a 1M beta is sent for a model that has one; PYGMY_PROXY_WINDOW wins", async () => {
  const home = mkdir("pygmy-home-");
  const repo = mkdir("pygmy-repo-");
  const d = await fakeDaemon(home, okDaemon);
  const up = await fakeAnthropic();
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: repo }, home);
  const win = async (model: string, beta?: string) => {
    d.calls.length = 0;
    await send(p.port, { path: "/v1/messages", headers: { ...HEADERS, ...(beta && { "anthropic-beta": `oauth-2025-04-20,${beta}` }) }, body: JSON.stringify(ccReq([user(`w ${model} ${beta}`)], repo, { model })) });
    return d.calls.find((c) => c.path === "/v1/context")!.body.window;
  };
  assert.equal(await win("claude-sonnet-4-5"), 200_000);
  assert.equal(await win("claude-sonnet-4-5", "context-1m-2025-08-07"), 1_000_000, "Sonnet 4 and 4.5 have the 1M beta");
  assert.equal(await win("claude-sonnet-4-20250514", "context-1m-2025-08-07"), 1_000_000);
  assert.equal(await win("claude-sonnet-3-7", "context-1m-2025-08-07"), 200_000);
  assert.equal(await win("claude-opus-4-20250514", "context-1m-2025-08-07"), 200_000, "a date is not a minor version");
  assert.equal(await win("claude-opus-4-6"), 200_000, "no flag: 200000");
  assert.equal(await win("claude-opus-4-6", "context-1m-2025-08-07"), 1_000_000);
  assert.equal(await win("claude-haiku-4-5", "context-1m-2025-08-07"), 200_000, "a model without a 1M window");
  assert.equal(await win("claude-opus-5", "context-1m-2025-08-07"), 1_000_000);
  const fixed = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: repo, PYGMY_PROXY_WINDOW: "123456" }, home);
  d.calls.length = 0;
  await ccPost(fixed.port, ccReq([user("fixed")], repo));
  assert.equal(d.calls.find((c) => c.path === "/v1/context")!.body.window, 123456);
});

test("nit: the recorder file is made 0600 even if it exists; PYGMY_HOME is made 0700", async () => {
  const home = mkdir("pygmy-home-");
  fs.chmodSync(home, 0o755);
  const rec = join(mkdir("pygmy-rec-"), "r.jsonl");
  fs.writeFileSync(rec, "", { mode: 0o644 });
  fs.chmodSync(rec, 0o644);
  await proxyOn({ PYGMY_PROXY_UPSTREAM: "http://127.0.0.1:1", PYGMY_PROXY_RECORD: rec }, home);
  assert.equal(fs.statSync(rec).mode & 0o777, 0o600);
  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
});

test("S7: PYGMY_REPO on the proxy is logged as a warning: it pins every session to one chat", async () => {
  const home = mkdir("pygmy-home-");
  await proxyOn({ PYGMY_PROXY_UPSTREAM: "http://127.0.0.1:1", PYGMY_REPO: mkdir("pygmy-repo-") }, home);
  const w = jsonl(join(home, "proxy.log")).find((x) => x.event === "warn");
  assert.match(w.message, /PYGMY_REPO.*every session.*one chat/);
  const home2 = mkdir("pygmy-home-");
  await proxyOn({ PYGMY_PROXY_UPSTREAM: "http://127.0.0.1:1" }, home2);
  assert.ok(!jsonl(join(home2, "proxy.log")).some((x) => x.event === "warn"));
});

test("S5: the daemon abandons /context after the client's deadline without touching its state", async () => {
  const r = await boot();
  await r.append("cc", msgs(10, 0, 200));
  const late = await r.post("/v1/context", { repo: r.repo, ...ctxReq(), deadline: Date.now() - 1 });
  assert.equal(late.fits, false);
  assert.equal(late.reason, "deadline");
  const st1 = (await r.call("GET", `/v1/status?repo=${encodeURIComponent(r.repo)}`)).body.text;
  const ok = await r.post("/v1/context", { repo: r.repo, ...ctxReq(), deadline: Date.now() + 60_000 });
  assert.equal(ok.fits, true);
  assert.equal(ok.tailJumped, true, "the abandoned call did not become the 'previous' build");
  assert.match(st1, /tail: from message 0/);
});

// ---- S9

test("S9: a 400 that arrives as an SSE error event after the response began is not retried on a main call", async () => {
  const r = await boot();
  const up = await fakeAnthropic({ lateError: true });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const res = await ccPost(p.port, ccReq([user("one"), asst("two"), user("three")], r.repo));
  assert.equal(res.status, 200);
  assert.match(res.body.toString(), /event: error[^]*late/, "the client sees the error event as it came");
  assert.equal(up.messages().length, 1, "bytes had gone out: no second attempt");
});

test("S9: backpressure: a client that does not read holds the upstream back, and gets every byte when it does", async () => {
  const { request } = await import("node:http");
  const r = await boot();
  const TOTAL = 48 * 1024 * 1024;
  const up = await fakeAnthropic({ flood: TOTAL });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const body = JSON.stringify(ccReq([user("slow")], r.repo));
  let got = 0;
  let resume!: () => void;
  const done = new Promise<void>((ok, bad) => {
    const req = request({ host: "127.0.0.1", port: p.port, method: "POST", path: `/u/${p.secret}/v1/messages`, headers: { ...HEADERS, "content-length": String(Buffer.byteLength(body)) } }, (res) => {
      res.pause();
      resume = () => res.resume();
      res.on("data", (c) => (got += c.length));
      res.on("end", ok);
      res.on("error", bad);
    });
    req.on("error", bad);
    req.end(body);
  });
  await until2(() => up.flow.written > 0);
  await new Promise((ok) => setTimeout(ok, 400));
  const held = up.flow.written;
  assert.ok(held < TOTAL / 2, `the upstream wrote ${held} of ${TOTAL} bytes into a client that reads nothing`);
  await new Promise((ok) => setTimeout(ok, 300));
  assert.ok(up.flow.written - held < 2 * 1024 * 1024, "and it stays held");
  resume();
  await done;
  assert.ok(got > TOTAL, `${got} bytes reached the client`);
  assert.ok(up.flow.written >= TOTAL);
});

test("S9: the begin, usage and end posts carry the session; /end follows a turn that ended on a fallback", async () => {
  const home = mkdir("pygmy-home-");
  const repo = mkdir("pygmy-repo-");
  const d = await fakeDaemon(home, okDaemon);
  const up = await fakeAnthropic({ stops: ["end_turn"] });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: repo }, home);
  await ccPost(p.port, ccReq([user("q")], repo, { metadata: { user_id: JSON.stringify({ session_id: "sess-123" }) } }));
  await until2(() => d.calls.some((c) => c.path === "/v1/end"));
  for (const path of ["/v1/begin", "/v1/usage", "/v1/end", "/v1/context"]) assert.equal(d.calls.find((c) => c.path === path)!.body.session, "sess-123", path);
});

test("nit: the planning hook is not part of ProxyOptions; a crash prints the error name, not its message", async () => {
  const src = fs.readFileSync(new URL("../src/proxy.ts", import.meta.url), "utf8");
  assert.ok(!/interface ProxyOptions \{[^}]*onPlan/.test(src));
  const crash = /const crash = [\s\S]*?\n  \};/.exec(src)![0];
  assert.ok(!/\.message/.test(crash), "no message in the crash handler");
});
