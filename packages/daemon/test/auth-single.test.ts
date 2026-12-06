import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { boot, mkdir, rawCall } from "./helpers.ts";
import { startDaemon } from "../src/daemon.ts";

const exec = promisify(execFile);
const DAEMON = fileURLToPath(new URL("../src/daemon.ts", import.meta.url));
const NODE = ["--no-warnings", "--experimental-strip-types"];

test("auth: missing or wrong token is 401 on every route, the right token passes", async () => {
  const r = await boot();
  for (const [m, p] of [["GET", "/v1/health"], ["GET", "/v1/status?repo=/x"], ["POST", "/v1/append"], ["POST", "/nope"]] as const) {
    assert.equal((await r.call(m, p, m === "POST" ? {} : undefined, null)).status, 401, `${m} ${p} without token`);
    assert.equal((await r.call(m, p, m === "POST" ? {} : undefined, "wrong")).status, 401, `${m} ${p} wrong token`);
    assert.equal((await r.call(m, p, m === "POST" ? {} : undefined, r.d.token + "x")).status, 401);
  }
  const ok = await r.call("GET", "/v1/health");
  assert.equal(ok.status, 200);
  assert.deepEqual(Object.keys(ok.body).sort(), ["ok", "pid", "protocol", "version"]);
  assert.equal(ok.body.pid, process.pid);
});

test("daemon.json holds pid and token (no port) with mode 0600 in a 0700 home; removed on close", async () => {
  const r = await boot();
  const f = join(r.home, "daemon.json");
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.equal(fs.statSync(r.home).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")), { pid: process.pid, token: r.d.token });
  await r.stop();
  assert.ok(!fs.existsSync(f));
});

test("single instance: a second daemon on the same home refuses while the first is live (in process and as a process)", async () => {
  const r = await boot();
  await assert.rejects(startDaemon({ home: r.home, env: {}, llm: null }), /already running \(pid \d+\)/);
  await assert.rejects(exec(process.execPath, [...NODE, DAEMON], { env: { ...process.env, PYGMY_HOME: r.home } }), (e: any) => e.code === 1 && /already running/.test(e.stderr));
  assert.equal((await r.call("GET", "/v1/health")).status, 200, "the first daemon is untouched");
});

test("stale daemon.json (dead pid) is taken over", async () => {
  const home = mkdir("pygmy-home-");
  const dead = spawn(process.execPath, ["-e", ""]);
  await new Promise((ok) => dead.once("exit", ok));
  fs.writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: dead.pid, token: "old" }));
  const r = await boot({ home });
  assert.equal(JSON.parse(fs.readFileSync(join(home, "daemon.json"), "utf8")).token, r.d.token);
});

test("a daemon killed with SIGKILL leaves daemon.json and chat locks that the next daemon takes over", async () => {
  const home = mkdir("pygmy-home-");
  const repo = mkdir("pygmy-repo-");
  const child = spawn(process.execPath, [...NODE, DAEMON], { env: { ...process.env, PYGMY_HOME: home }, stdio: "ignore" });
  const exited = new Promise((ok) => child.once("exit", ok));
  const until = async (f: () => boolean) => { for (let k = 0; k < 500 && !f(); k++) await new Promise((r) => setTimeout(r, 20)); };
  await until(() => fs.existsSync(join(home, "daemon.json")));
  const info = JSON.parse(fs.readFileSync(join(home, "daemon.json"), "utf8"));
  const res = await rawCall(join(home, "daemon.sock"), "POST", "/v1/append", info.token, { repo, agent: "cc", items: [{ kind: "user", text: "before kill" }] });
  assert.deepEqual(res.body, { ids: [0] });
  child.kill("SIGKILL");
  await exited;
  assert.ok(fs.existsSync(join(home, "daemon.json")));
  const r = await boot({ home, repo });
  assert.deepEqual((await r.append("cc", [{ kind: "user", text: "after" }])).ids, [1]);
  assert.equal(r.d.chat(repo).readMessage(0)?.text, "before kill");
});
