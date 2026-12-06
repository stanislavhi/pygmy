// S-1 (never replace a live daemon's socket), S-2 (close unlinks only its own socket), S-3 (start lock), S-4 (claude without a daemon), nits.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdir } from "./helpers.ts";
import { startDaemon } from "../src/daemon.ts";
import { trustedSock } from "../src/ipc.ts";
import { takeStartLock } from "../src/startlock.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const NODE = ["--no-warnings", "--experimental-strip-types"];
const pids: number[] = [];
after(() => {
  for (const p of pids) try { process.kill(p, "SIGKILL"); } catch {}
});
const pygmy = (home: string, env: Record<string, string>, ...args: string[]) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((ok) =>
    execFile(process.execPath, [...NODE, CLI, ...args], { cwd: home, env: { ...process.env, PYGMY_HOME: home, PYGMY_PROXY_PORT: "0", PYGMY_PROXY_UPSTREAM: "http://127.0.0.1:1", ...env } }, (e: any, stdout, stderr) => ok({ code: e ? e.code : 0, stdout, stderr })),
  );
const j = (home: string) => JSON.parse(fs.readFileSync(join(home, "daemon.json"), "utf8"));
const ino = (p: string) => fs.lstatSync(p).ino;

test("S-1: a daemon that is alive but stalled (SIGSTOP) is never replaced: the second refuses and its socket file stays", async () => {
  const home = mkdir("pygmy-home-");
  assert.equal((await pygmy(home, {}, "ensure")).code, 0);
  const a = j(home).pid;
  pids.push(a);
  const sock = join(home, "daemon.sock");
  const before = ino(sock);
  process.kill(a, "SIGSTOP");
  try {
    await assert.rejects(startDaemon({ home, env: {} }), /already running|pid/);
    assert.equal(ino(sock), before, "the socket of the stalled daemon was not unlinked");
    assert.equal(j(home).pid, a, "daemon.json is still A's");
  } finally {
    process.kill(a, "SIGCONT");
  }
});

test("S-1: a reused pid does not block a start: daemon.json naming pid 1 (alive, not a daemon, EPERM) is stale", async () => {
  const home = mkdir("pygmy-home-");
  fs.writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: 1, token: "t" }), { mode: 0o600 });
  const d = await startDaemon({ home, env: {} });
  assert.equal(j(home).pid, process.pid);
  await d.close();
});

test("S-1: start.lock naming pid 1 is stale too", async () => {
  const home = mkdir("pygmy-home-");
  fs.writeFileSync(join(home, "start.lock"), "1");
  const d = await startDaemon({ home, env: {} });
  await d.close();
});

test("S-1: a live daemon pid with a hanging or accepting socket is still refused; a live non-daemon pid with a refusing socket is not", async () => {
  const home = mkdir("pygmy-home-");
  const sleeper = spawn("sleep", ["30"]);
  pids.push(sleeper.pid!);
  fs.writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: sleeper.pid, token: "t" }), { mode: 0o600 });
  const sock = join(home, "daemon.sock");
  const live = createServer((c) => c.on("error", () => {}));
  await new Promise<void>((ok) => live.listen(sock, ok));
  await assert.rejects(startDaemon({ home, env: {} }), /already running|in use/, "the socket accepts: someone is there");
  await new Promise<void>((ok) => live.close(() => ok()));
  const d = await startDaemon({ home, env: {} }); // no socket, a live pid that is `sleep`
  await d.close();
});

test("S-1 nit: a socket path that is not ours (a regular file, not a socket) is never removed by the start", async () => {
  const home = mkdir("pygmy-home-");
  fs.writeFileSync(join(home, "daemon.sock"), "precious");
  await assert.rejects(startDaemon({ home, env: {} }), /not a socket|refusing/);
  assert.equal(fs.readFileSync(join(home, "daemon.sock"), "utf8"), "precious");
});

test("S-1: a socket file nobody listens on (ECONNREFUSED) is a leftover and is replaced; one that still accepts connections is not", async () => {
  const home = mkdir("pygmy-home-");
  const sock = join(home, "daemon.sock");
  const live = createServer((c) => c.on("error", () => {}));
  await new Promise<void>((ok) => live.listen(sock, ok));
  await assert.rejects(startDaemon({ home, env: {} }), /in use|already|socket/);
  const inoLive = ino(sock);
  await new Promise<void>((ok) => live.close(() => ok()));
  fs.writeFileSync(sock + ".x", ""); // a closed server removes its file: put a dead one back
  const dead = createServer();
  await new Promise<void>((ok) => dead.listen(sock, ok));
  (dead as any)._handle.close(); // the file stays, nobody accepts
  const d = await startDaemon({ home, env: {} });
  assert.notEqual(ino(sock), inoLive);
  await d.close();
});

test("S-2: close unlinks the socket only if it is still the one this daemon made", async () => {
  const home = mkdir("pygmy-home-");
  const d = await startDaemon({ home, env: {} });
  const sock = join(home, "daemon.sock");
  fs.rmSync(sock); // someone else took the path over
  const other = createServer();
  await new Promise<void>((ok) => other.listen(sock, ok));
  const theirs = ino(sock);
  const closing = d.close();
  assert.ok(fs.existsSync(sock), "never moved aside while closing: a SIGKILL in there would strand the live socket");
  await closing;
  assert.ok(fs.existsSync(sock), "the successor's socket is still there");
  assert.equal(ino(sock), theirs);
  other.close();
});

test("S-2: the socket is published by rename from daemon.<pid>.sock; no per-pid file stays; close removes only our own inode", async () => {
  const home = mkdir("pygmy-home-");
  const d = await startDaemon({ home, env: {} });
  const names = fs.readdirSync(home).filter((n) => n.endsWith(".sock"));
  assert.deepEqual(names, ["daemon.sock"], "the per-pid path is gone after the atomic publish");
  assert.equal(fs.statSync(join(home, "daemon.sock")).mode & 0o777, 0o600);
  await d.close();
  assert.deepEqual(fs.readdirSync(home).filter((n) => n.includes(".sock")), []);
});

test("S-3: two concurrent ensures start one daemon; daemon.json names the owner of the socket; both succeed", async () => {
  const home = mkdir("pygmy-home-");
  const [a, b] = await Promise.all([pygmy(home, {}, "ensure"), pygmy(home, {}, "ensure")]);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(b.code, 0, b.stderr);
  const pid = j(home).pid;
  pids.push(pid);
  assert.equal(a.stdout.trim(), String(pid));
  assert.equal(b.stdout.trim(), String(pid));
  const log = fs.readFileSync(join(home, "daemon.log"), "utf8");
  assert.equal(log.split("\n").filter((l) => /listening|socket /.test(l) && /pid \d+/.test(l)).length, 1, `one daemon came up:\n${log}`);
  const r = await fetch("http://localhost:1/").catch(() => 0); // keep the socket check below on the unix path
  void r;
  const { ucall } = await import("../src/ipc.ts");
  assert.equal((await ucall(join(home, "daemon.sock"), "GET", "/v1/health", j(home).token)).json.pid, pid);
});

test("S-3: a start lock of a dead pid is taken over; one of a live pid makes the second wait, then refuse", async () => {
  const home = mkdir("pygmy-home-");
  const dead = spawn(process.execPath, ["-e", ""]);
  await new Promise((ok) => dead.once("exit", ok));
  fs.writeFileSync(join(home, "start.lock"), String(dead.pid));
  const d = await startDaemon({ home, env: {} });
  assert.ok(!fs.existsSync(join(home, "start.lock")), "released after the start");
  await d.close();
  const holder = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "daemon.ts"]); // a live process whose command line is a daemon's
  pids.push(holder.pid!);
  fs.writeFileSync(join(home, "start.lock"), String(holder.pid));
  await assert.rejects(startDaemon({ home, env: { PYGMY_START_WAIT_MS: "300" } }), /start lock/);
  fs.rmSync(join(home, "start.lock"));
});

test("S-3: a lock that is empty (its taker is between create and write) and younger than a second is live; an old empty one is taken over", async () => {
  const home = mkdir("pygmy-home-");
  fs.writeFileSync(join(home, "start.lock"), "");
  await assert.rejects(takeStartLock(home, 300), /start lock/);
  assert.ok(fs.existsSync(join(home, "start.lock")), "not taken away from its taker");
  const old = new Date(Date.now() - 5000);
  fs.utimesSync(join(home, "start.lock"), old, old);
  (await takeStartLock(home, 300))();
});

test("S-3: the lock appears with its pid in it at once (temp file linked into place): a reader never sees it empty", async () => {
  const home = mkdir("pygmy-home-");
  const rel = await takeStartLock(home, 300);
  assert.equal(fs.readFileSync(join(home, "start.lock"), "utf8"), String(process.pid));
  assert.deepEqual(fs.readdirSync(home).filter((n) => n.includes("start.lock") && n !== "start.lock"), [], "no temp file left");
  rel();
});

test("S-3: concurrent takers in separate processes: exactly one holder at a time", async () => {
  const home = mkdir("pygmy-home-");
  const log = join(home, "order.log");
  const script = join(home, "taker.mts");
  fs.writeFileSync(script, `import { takeStartLock } from ${JSON.stringify(fileURLToPath(new URL("../src/startlock.ts", import.meta.url)))};
import * as fs from "node:fs";
for (let i = 0; i < 15; i++) {
  const rel = await takeStartLock(${JSON.stringify(home)}, 20000, { holderIsPygmy: () => true });
  fs.appendFileSync(${JSON.stringify(log)}, "in " + process.pid + "\\n");
  await new Promise((ok) => setTimeout(ok, 3));
  fs.appendFileSync(${JSON.stringify(log)}, "out " + process.pid + "\\n");
  rel();
}`);
  await Promise.all(Array.from({ length: 4 }, () => new Promise((ok) => execFile(process.execPath, [...NODE, script], (e, _o, err) => (e && console.error(err), ok(0))))));
  const lines = fs.readFileSync(log, "utf8").trim().split("\n");
  assert.equal(lines.length, 120);
  for (let i = 0; i < lines.length; i += 2) assert.equal(lines[i].replace("in ", ""), lines[i + 1].replace("out ", ""), `holder ${i / 2} overlapped: ${lines.slice(i, i + 2)}`);
});

test("S-4: pygmy claude still starts the proxy and claude when the daemon cannot start; the error is printed", async () => {
  const home = join(mkdir("pygmy-home-"), "a".repeat(70)); // the socket path is over the limit: the daemon cannot start
  fs.mkdirSync(home, { recursive: true });
  const bin = mkdir("pygmy-bin-");
  const out = join(bin, "seen.json");
  fs.writeFileSync(join(bin, "claude"), `#!/bin/sh\nnode -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({url: process.env.ANTHROPIC_BASE_URL}))' "${out}"\nexit 3\n`, { mode: 0o755 });
  const r = await pygmy(home, { PATH: `${bin}:${process.env.PATH}` }, "claude");
  try { pids.push(JSON.parse(fs.readFileSync(join(home, "proxy.json"), "utf8")).pid); } catch {}
  assert.equal(r.code, 3, r.stderr);
  assert.match(r.stderr, /daemon/i, "the daemon error is shown");
  assert.match(JSON.parse(fs.readFileSync(out, "utf8")).url, /^http:\/\/127\.0\.0\.1:\d+\/u\/[0-9a-f]{32}$/);
});

test("nit: the socket path limit counts bytes: a home that is short in characters but long in UTF-8 is refused clearly", async () => {
  const base = mkdir("pygmy-home-");
  const fill = 98 - (base.length + 1 + "/daemon.sock".length);
  assert.ok(fill > 4);
  const home = join(base, "é".repeat(fill));
  assert.ok(join(home, "daemon.sock").length <= 100 && Buffer.byteLength(join(home, "daemon.sock")) > 100);
  await assert.rejects(startDaemon({ home, env: {} }), /too long/);
  fs.mkdirSync(home, { recursive: true });
  assert.throws(() => trustedSock(join(home, "daemon.sock")), /too long/);
});

test("nit: pygmy claude forwards SIGTERM and SIGHUP to claude but not SIGINT (the terminal already sent that one to the group)", async () => {
  const home = mkdir("pygmy-home-");
  const bin = mkdir("pygmy-bin-");
  const got = join(bin, "got");
  fs.writeFileSync(join(bin, "claude.js"), `const fs=require("fs");const g=${JSON.stringify(got)};fs.writeFileSync(g+".pid",String(process.pid));process.on("SIGINT",()=>fs.appendFileSync(g,"INT\\n"));process.on("SIGHUP",()=>fs.appendFileSync(g,"HUP\\n"));process.on("SIGTERM",()=>{fs.appendFileSync(g,"TERM\\n");process.exit(0)});fs.writeFileSync(g+".up","1");setInterval(()=>{},1000)`);
  fs.writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec node ${join(bin, "claude.js")}\n`, { mode: 0o755 });
  const c = spawn(process.execPath, [...NODE, CLI, "claude"], { cwd: home, env: { ...process.env, PYGMY_HOME: home, PYGMY_PROXY_PORT: "0", PYGMY_PROXY_UPSTREAM: "http://127.0.0.1:1", PATH: `${bin}:${process.env.PATH}` } });
  try {
    const exit = new Promise<number | null>((ok) => c.once("exit", (code) => ok(code)));
    for (let i = 0; i < 100 && !fs.existsSync(got + ".up"); i++) await new Promise((ok) => setTimeout(ok, 100));
    try { pids.push(j(home).pid, JSON.parse(fs.readFileSync(join(home, "proxy.json"), "utf8")).pid); } catch {}
    assert.ok(fs.existsSync(got + ".up"), "claude started");
    c.kill("SIGINT");
    await new Promise((ok) => setTimeout(ok, 500));
    assert.ok(!fs.existsSync(got), "SIGINT was not forwarded");
    assert.equal(c.exitCode, null, "pygmy claude is still waiting for claude");
    c.kill("SIGHUP");
    await new Promise((ok) => setTimeout(ok, 500));
    assert.equal(fs.readFileSync(got, "utf8"), "HUP\n", "SIGHUP reached claude");
    assert.equal(c.exitCode, null);
    c.kill("SIGTERM");
    await exit;
    assert.match(fs.readFileSync(got, "utf8"), /^HUP\nTERM\n$/);
  } finally {
    // whatever failed above: the wrapper and the fake claude go
    c.kill("SIGKILL");
    try { process.kill(Number(fs.readFileSync(got + ".pid", "utf8")), "SIGKILL"); } catch {}
  }
});
