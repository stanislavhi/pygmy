import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { boot, mkdir } from "./helpers.ts";
import { ccPost, fakeAnthropic, fakeDaemon, jsonl, proxyOn } from "./proxy-helpers.ts";
import { asst, ccReq, user } from "./fixtures.ts";
import { PROTOCOL, helloCheck } from "../src/protocol.ts";
import { version } from "../src/daemon.ts";

const exec = promisify(execFile);
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

test("GET /v1/hello answers {protocol: 1, version}; it needs the token; the old unversioned paths are gone", async () => {
  const r = await boot();
  const h = await r.call("GET", "/v1/hello");
  assert.equal(h.status, 200);
  assert.equal(h.body.protocol, 1);
  assert.equal(h.body.version, version);
  assert.equal(PROTOCOL, 1);
  assert.equal((await r.call("GET", "/v1/hello", undefined, null)).status, 401);
  for (const p of ["/health", "/status?repo=/x", "/hello"]) assert.equal((await r.call("GET", p)).status, 404, p);
  assert.equal((await r.call("POST", "/append", { repo: r.repo, agent: "a", items: [] })).status, 404);
});

test("helloCheck accepts the same major and refuses another, an old daemon and nonsense, with a clear message", () => {
  assert.equal(helloCheck({ protocol: 1, version: "9" }), undefined);
  assert.match(helloCheck({ protocol: 2, version: "3.0.0" })!, /daemon 3\.0\.0 speaks protocol 2; this client speaks 1/);
  assert.match(helloCheck({ protocol: 2, version: "3.0.0" })!, /pygmy ensure|restart/);
  assert.match(helloCheck({ error: "not found" })!, /does not speak the versioned protocol/);
  assert.match(helloCheck(undefined)!, /does not speak the versioned protocol/);
  assert.match(helloCheck({ protocol: "1" })!, /does not speak/);
});

test("the CLI refuses a daemon of another protocol before it sends a command", async () => {
  const home = mkdir("pygmy-home-");
  const repo = mkdir("pygmy-repo-");
  const sock = join(home, "daemon.sock");
  const seen: string[] = [];
  const srv = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    res.end(req.url === "/v1/hello" ? JSON.stringify({ ok: true, protocol: 2, version: "2.0.0", pid: process.pid }) : JSON.stringify({ text: "must not be reached" }));
  });
  await new Promise<void>((ok) => srv.listen(sock, ok));
  fs.writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, token: "t" }), { mode: 0o600 });
  try {
    await assert.rejects(exec(process.execPath, ["--no-warnings", "--experimental-strip-types", CLI, "pins"], { cwd: repo, env: { ...process.env, PYGMY_HOME: home } }), (e: any) => e.code === 1 && /speaks protocol 2; this client speaks 1/.test(e.stderr));
    assert.deepEqual(seen, ["GET /v1/hello"], "only hello was sent");
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});

test("the proxy fails open on a daemon of another protocol: window-bounded fallback, reason daemon-protocol, no command sent", async () => {
  const home = mkdir("pygmy-home-");
  const repo = mkdir("pygmy-repo-");
  const d = await fakeDaemon(home, () => ({ body: { ok: true } }), 2);
  const up = await fakeAnthropic();
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: repo }, home);
  const res = await ccPost(p.port, ccReq([user("one"), asst("two"), user("three")], repo));
  assert.equal(res.status, 200);
  assert.deepEqual(d.calls, [], "not even /v1/upstream went to the daemon");
  assert.ok(!JSON.stringify(up.seen[0].json.messages).includes("<chat>"));
  const log = jsonl(join(home, "proxy.log"));
  assert.equal(log.find((x) => x.event === "fallback" || x.event === "unchanged")?.reason, "daemon-protocol");
  assert.match(log.find((x) => x.event === "protocol")?.message, /speaks protocol 2; this client speaks 1/);
});

test("the proxy learns the window the daemon budgeted with (a profile's windowTokens) and bounds its checks by it", async () => {
  const home = mkdir("pygmy-home-");
  const repo = mkdir("pygmy-repo-");
  const ctx = { fits: true, blocks: ["<chat>\n0+1|a\n", "</chat>", "<recent>\n0 user: q\n", "</recent>\nnow: x"], viewClose: 1, tailAt: 2, budget: { bytesPerToken: 3 } };
  await fakeDaemon(home, (path) => ({ body: path === "/v1/context" ? { ...ctx, window: 1000 } : { ok: true, ids: [0] } })); // far too small for any request: the view cannot be sent
  const up = await fakeAnthropic();
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: repo }, home);
  await ccPost(p.port, ccReq([user("hello")], repo));
  assert.ok(!JSON.stringify(up.seen[0].json.messages).includes("<chat>"), "window 1000 from the daemon: the view does not fit, the request goes as a fallback");
});
