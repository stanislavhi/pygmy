// C1: the proxy is reachable by any local process and any web page; only a client that knows the install's secret path may use it.
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { request } from "node:http";
import { boot, mkdir } from "./helpers.ts";
import { HEADERS, fakeAnthropic, fakeDaemon, proxyOn, send, jsonl } from "./proxy-helpers.ts";
import { ccReq, user } from "./fixtures.ts";

const body = (repo: string) => JSON.stringify(ccReq([user("hello")], repo));
/** Raw request: the Host header and the path are ours. */
const raw = (port: number, o: { path: string; headers: Record<string, string>; method?: string; body?: string }) =>
  new Promise<{ status: number; text: string }>((ok, bad) => {
    const r = request({ host: "127.0.0.1", port, method: o.method ?? "POST", path: o.path, headers: o.headers }, (res) => {
      const c: Buffer[] = [];
      res.on("data", (x) => c.push(x));
      res.on("end", () => ok({ status: res.statusCode!, text: Buffer.concat(c).toString() }));
    });
    r.on("error", bad);
    r.end(o.body);
  });

const rig = async () => {
  const home = mkdir("pygmy-home-");
  const repo = mkdir("pygmy-repo-");
  const d = await fakeDaemon(home, (path) => ({ body: path === "/v1/context" ? { fits: false, reason: "size" } : { ok: true, ids: [0] } }));
  const up = await fakeAnthropic();
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: repo }, home);
  return { home, repo, d, up, p };
};

test("every rejection is a 403 with no upstream call and no daemon call: wrong or missing prefix, foreign Host, Origin, text/plain", async () => {
  const { repo, d, up, p } = await rig();
  const good = { ...HEADERS, host: `127.0.0.1:${p.port}` };
  const path = `/u/${p.secret}/v1/messages`;
  const b = body(repo);
  const cases: [string, string, Record<string, string>][] = [
    ["no prefix", "/v1/messages", good],
    ["wrong prefix", `/u/${"0".repeat(32)}/v1/messages`, good],
    ["prefix is only a prefix of the secret", `/u/${p.secret.slice(0, 16)}/v1/messages`, good],
    ["foreign Host", path, { ...good, host: "evil.example" }],
    ["foreign Host with our port", path, { ...good, host: `evil.example:${p.port}` }],
    ["rebinding Host", path, { ...good, host: `127.0.0.1.evil.example:${p.port}` }],
    ["Origin", path, { ...good, origin: "http://evil.example" }],
    ["Origin null", path, { ...good, origin: "null" }],
    ["text/plain", path, { ...good, "content-type": "text/plain" }],
    ["no content-type", path, Object.fromEntries(Object.entries(good).filter(([k]) => k !== "content-type"))],
    ["attacker key", path, { ...good, host: "evil.example", origin: "http://evil.example", "content-type": "text/plain", "x-api-key": "sk-ant-ATTACKER", authorization: "Bearer ATTACKER" }],
  ];
  for (const [name, pth, h] of cases) {
    const r = await raw(p.port, { path: pth, headers: h, body: b });
    assert.equal(r.status, 403, name);
    assert.ok(!r.text.includes(p.secret), name);
  }
  assert.equal(up.seen.length, 0, "nothing reached the upstream");
  assert.deepEqual(d.calls, [], "nothing reached the daemon: no /upstream, no /append");
  assert.ok(jsonl(join(p.home, "proxy.log")).filter((x) => x.event === "rejected").length >= cases.length);
  assert.ok(!fs.readFileSync(join(p.home, "proxy.log"), "utf8").includes("ATTACKER"), "no credential in the log");
});

test("a request that passes: prefix stripped, localhost and 127.0.0.1 Host, a charset on the content-type, GET without a content-type", async () => {
  const { repo, d, up, p } = await rig();
  const path = `/u/${p.secret}/v1/messages?beta=true`;
  for (const host of [`127.0.0.1:${p.port}`, `localhost:${p.port}`]) {
    const r = await raw(p.port, { path, headers: { ...HEADERS, host, "content-type": "application/json; charset=utf-8" }, body: body(repo) });
    assert.equal(r.status, 200, host);
  }
  assert.equal(up.seen[0].url, "/v1/messages?beta=true", "the prefix is stripped before forwarding");
  const g = await raw(p.port, { method: "GET", path: `/u/${p.secret}/v1/models`, headers: { host: `127.0.0.1:${p.port}`, authorization: "Bearer x" } });
  assert.equal(g.status, 200);
  assert.equal(up.seen.at(-1)!.url, "/v1/models");
  assert.ok(d.calls.some((c) => c.path === "/v1/upstream"), "credentials are posted for passing requests");
});

test("the reviewer's probe: a foreign request cannot replace the stored credentials", async () => {
  const { repo, d, up, p } = await rig();
  await send(p.port, { path: "/v1/messages", headers: HEADERS, body: body(repo) });
  const posted = () => d.calls.filter((c) => c.path === "/v1/upstream").map((c) => JSON.stringify(c.body));
  assert.equal(posted().length, 1);
  const before = posted()[0];
  const probe = await raw(p.port, { path: `/u/${p.secret}/v1/messages`, headers: { host: "evil.example", origin: "http://evil.example", "content-type": "text/plain", "x-api-key": "sk-ant-ATTACKER" }, body: body(repo) });
  const bare = await raw(p.port, { path: "/v1/messages", headers: { ...HEADERS, host: `127.0.0.1:${p.port}`, "x-api-key": "sk-ant-ATTACKER" }, body: body(repo) });
  assert.deepEqual([probe.status, bare.status], [403, 403]);
  assert.deepEqual(posted(), [before], "daemon headers unchanged");
  assert.ok(!JSON.stringify(d.calls).includes("ATTACKER"));
  assert.equal(up.seen.length, 1);
});

test("the secret lives in proxy.json (mode 0600) and in a file that survives a restart; health needs no prefix", async () => {
  const { p, home } = await rig();
  assert.match(p.secret, /^[0-9a-f]{32}$/);
  const pj = join(home, "proxy.json");
  assert.equal(fs.statSync(pj).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(pj, "utf8")).secret, p.secret);
  assert.equal(p.url, `http://127.0.0.1:${p.port}/u/${p.secret}`);
  assert.equal((await fetch(`http://127.0.0.1:${p.port}/__pygmy/health`)).status, 200);
  assert.equal((await raw(p.port, { method: "GET", path: "/__pygmy/health", headers: { host: "evil.example" } })).status, 403, "health is host-checked too");
  await p.close();
  const again = await proxyOn({ PYGMY_PROXY_UPSTREAM: "http://127.0.0.1:1" }, home);
  assert.equal(again.secret, p.secret, "the URL in the user's shell stays valid after a restart");
  for (const f of fs.readdirSync(home)) if (/secret/.test(f)) assert.equal(fs.statSync(join(home, f)).mode & 0o777, 0o600, f);
});
