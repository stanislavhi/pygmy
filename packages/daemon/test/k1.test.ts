// K1: the proxy, the CLI and the daemon talk over Unix sockets in the 0700 home; a stale file plus a squatted port gets nothing.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createHmac } from "node:crypto";
import { createServer, request, type Server } from "node:http";
import { createServer as tcp } from "node:net";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { boot, mkdir } from "./helpers.ts";
import { proxyOn } from "./proxy-helpers.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const NODE = ["--no-warnings", "--experimental-strip-types"];
const pids: number[] = [];
const servers: { close(): void }[] = [];
after(() => {
  for (const p of pids) try { process.kill(p, "SIGKILL"); } catch {}
  for (const s of servers) s.close();
});
const pygmy = (home: string, env: Record<string, string>, ...args: string[]) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((ok) =>
    execFile(process.execPath, [...NODE, CLI, ...args], { cwd: home, env: { ...process.env, PYGMY_HOME: home, PYGMY_PROXY_UPSTREAM: "http://127.0.0.1:1", ...env } }, (e: any, stdout, stderr) => ok({ code: e ? e.code : 0, stdout, stderr })),
  );
const deadPid = async () => {
  const c = spawn(process.execPath, ["-e", ""]);
  await new Promise((ok) => c.once("exit", ok));
  return c.pid!;
};
/** A foreign program on a TCP port: records everything it is sent. */
const squatter = async () => {
  const got: string[] = [];
  let conns = 0;
  const s = tcp((c) => {
    conns++;
    c.on("data", (d) => {
      got.push(d.toString("latin1"));
      c.end('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 11\r\nconnection: close\r\n\r\n{"ok":true}'); // a mimic: it says yes to a health check
    });
    c.on("error", () => {});
  });
  servers.push({ close: () => s.close() });
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  return { port: (s.address() as any).port as number, got, conns: () => conns };
};

test("the daemon listens on daemon.sock (mode 0600) only: no port in daemon.json, no TCP", async () => {
  const r = await boot();
  const sock = join(r.home, "daemon.sock");
  assert.ok(fs.statSync(sock).isSocket());
  assert.equal(fs.statSync(sock).mode & 0o777, 0o600);
  const j = JSON.parse(fs.readFileSync(join(r.home, "daemon.json"), "utf8"));
  assert.deepEqual(Object.keys(j).sort(), ["pid", "token"]);
  assert.equal((await r.call("GET", "/v1/health")).status, 200);
  await r.stop();
  assert.ok(!fs.existsSync(sock), "the socket goes with the daemon");
});

test("readDaemonFile: a dead pid is no daemon", async () => {
  const { readDaemonFile } = await import("../src/daemon.ts");
  const home = mkdir("pygmy-home-");
  fs.writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: await deadPid(), token: "t" }));
  assert.equal(readDaemonFile(home), undefined);
  fs.writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, token: "t" }));
  assert.equal(readDaemonFile(home)?.pid, process.pid);
});

test("proxy health answers a nonce with HMAC(secret, nonce) and still needs a good Host", async () => {
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: "http://127.0.0.1:1" });
  const get = (path: string, host?: string) =>
    new Promise<{ status: number; body: any }>((ok, bad) => {
      const q = request({ host: "127.0.0.1", port: p.port, path, headers: host ? { host } : {} }, (res) => {
        const c: Buffer[] = [];
        res.on("data", (d) => c.push(d));
        res.on("end", () => ok({ status: res.statusCode!, body: JSON.parse(Buffer.concat(c).toString() || "{}") }));
      });
      q.on("error", bad);
      q.end();
    });
  const h = await get("/__pygmy/health?nonce=abc123");
  assert.equal(h.body.proof, createHmac("sha256", p.secret).update("abc123").digest("hex"));
  assert.equal(h.body.secret, undefined);
  assert.equal((await get("/__pygmy/health?nonce=abc123", "evil.example")).status, 403);
});

test("probe 1: stale daemon.json + proxy.json (dead pids) and a foreign listener on the recorded port: the squatter gets nothing, ensure fails with a clear error and prints no URL", async () => {
  const home = mkdir("pygmy-home-");
  const sq = await squatter();
  const dead = await deadPid();
  fs.writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: dead, port: sq.port, token: "old" }), { mode: 0o600 });
  fs.writeFileSync(join(home, "proxy.json"), JSON.stringify({ pid: dead, port: sq.port, secret: "a".repeat(32) }), { mode: 0o600 });
  const r = await pygmy(home, { PYGMY_PROXY_PORT: String(sq.port) }, "ensure", "--proxy");
  pids.push(...[home].flatMap((h) => ["daemon.json"].flatMap((f) => { try { return [JSON.parse(fs.readFileSync(join(h, f), "utf8")).pid]; } catch { return []; } })));
  assert.notEqual(r.code, 0);
  assert.ok(!/url /.test(r.stdout), `no URL printed: ${r.stdout}`);
  assert.match(r.stderr, /in use|squat|another program/i);
  assert.equal(sq.conns(), 0, `the squatter was contacted: ${sq.got.join("|").slice(0, 200)}`);
});

test("probe 2: a live pid in proxy.json and a foreign listener on its port: no credentials or secret reach it, ensure does not accept it", async () => {
  const home = mkdir("pygmy-home-");
  const sq = await squatter();
  const secret = "b".repeat(32);
  fs.writeFileSync(join(home, "proxy.json"), JSON.stringify({ pid: process.pid, port: sq.port, secret }), { mode: 0o600 });
  const r = await pygmy(home, { PYGMY_PROXY_PORT: String(sq.port) }, "ensure", "--proxy");
  try { pids.push(JSON.parse(fs.readFileSync(join(home, "daemon.json"), "utf8")).pid); } catch {}
  assert.notEqual(r.code, 0);
  assert.ok(!/url /.test(r.stdout));
  assert.ok(!sq.got.join("").includes(secret), "the secret never left the file");
  assert.ok(!/authorization|x-api-key/i.test(sq.got.join("")));
});

test("probe 3: the proxy never sends credentials to a TCP port named in a stale daemon.json", async () => {
  const { fakeAnthropic, ccPost } = await import("./proxy-helpers.ts");
  const { ccReq, user } = await import("./fixtures.ts");
  const sq = await squatter();
  const home = mkdir("pygmy-home-");
  const repo = mkdir("pygmy-repo-");
  fs.writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, port: sq.port, token: "t" }), { mode: 0o600 });
  const up = await fakeAnthropic();
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: repo }, home);
  assert.equal((await ccPost(p.port, ccReq([user("hi")], repo))).status, 200);
  assert.equal(sq.conns(), 0, sq.got.join("|").slice(0, 200));
});

test("normal restart after SIGKILL of both processes: ensure --proxy starts them again and prints a working URL (same secret)", async () => {
  const home = mkdir("pygmy-home-");
  const first = await pygmy(home, { PYGMY_PROXY_PORT: "0" }, "ensure", "--proxy");
  assert.equal(first.code, 0, first.stderr);
  const d = JSON.parse(fs.readFileSync(join(home, "daemon.json"), "utf8"));
  const p = JSON.parse(fs.readFileSync(join(home, "proxy.json"), "utf8"));
  pids.push(d.pid, p.pid);
  process.kill(d.pid, "SIGKILL");
  process.kill(p.pid, "SIGKILL");
  await new Promise((ok) => setTimeout(ok, 200));
  const second = await pygmy(home, { PYGMY_PROXY_PORT: "0" }, "ensure", "--proxy");
  assert.equal(second.code, 0, second.stderr);
  const p2 = JSON.parse(fs.readFileSync(join(home, "proxy.json"), "utf8"));
  pids.push(p2.pid, JSON.parse(fs.readFileSync(join(home, "daemon.json"), "utf8")).pid);
  assert.notEqual(p2.pid, p.pid);
  assert.equal(p2.secret, p.secret);
  assert.equal(second.stdout.trim().split("\n").at(-1), `url http://127.0.0.1:${p2.port}/u/${p2.secret}`);
  const health = await (await fetch(`http://127.0.0.1:${p2.port}/__pygmy/health`)).json();
  assert.equal((health as any).pid, p2.pid);
});
