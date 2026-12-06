import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { after } from "node:test";
import { mkdir } from "./helpers.ts";

const exec = promisify(execFile);
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const pids: number[] = [];
after(() => {
  for (const p of pids) try { process.kill(p, "SIGTERM"); } catch {}
});
const j = (home: string, f: string) => JSON.parse(fs.readFileSync(join(home, f), "utf8"));
const envOf = (home: string) => ({ ...process.env, PYGMY_HOME: home, PYGMY_PROXY_PORT: "0", PYGMY_PROXY_UPSTREAM: "http://127.0.0.1:1" });
const health = async (port: number) => (await (await fetch(`http://127.0.0.1:${port}/__pygmy/health`)).json()) as any;

test("ensure --proxy starts the daemon and the proxy once each and prints the daemon pid, the proxy port and the URL", async () => {
  const home = mkdir("pygmy-home-");
  const run = () => exec(process.execPath, ["--no-warnings", "--experimental-strip-types", CLI, "ensure", "--proxy"], { cwd: home, env: envOf(home) });
  const a = await run();
  const d = j(home, "daemon.json");
  const p = j(home, "proxy.json");
  pids.push(d.pid, p.pid);
  assert.equal(a.stdout, `daemon ${d.pid}\nproxy ${p.port}\nurl http://127.0.0.1:${p.port}/u/${p.secret}\n`, "the full base URL for ANTHROPIC_BASE_URL");
  assert.equal(fs.statSync(join(home, "proxy.json")).mode & 0o777, 0o600);
  assert.equal((await health(p.port)).pid, p.pid);
  const b = await run();
  assert.equal(b.stdout, a.stdout);
  assert.equal(j(home, "proxy.json").pid, p.pid, "the second ensure started nothing");
  assert.equal(j(home, "daemon.json").pid, d.pid);
});

test("pygmy proxy [--port] runs the proxy in the foreground after ensuring the daemon", async () => {
  const home = mkdir("pygmy-home-");
  const child = spawn(process.execPath, ["--no-warnings", "--experimental-strip-types", CLI, "proxy", "--port", "0"], { cwd: home, env: envOf(home) });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  try {
    const t0 = Date.now();
    while (!/listening on 127\.0\.0\.1:\d+/.test(out)) {
      if (Date.now() - t0 > 8000) throw new Error(`no output: ${out}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    const port = Number(/127\.0\.0\.1:(\d+)/.exec(out)![1]);
    assert.equal((await health(port)).pid, child.pid);
    assert.match(out, new RegExp(`http://127\\.0\\.0\\.1:${port}/u/[0-9a-f]{32}`), "the base URL is printed");
    assert.ok(fs.existsSync(join(home, "daemon.json")), "the daemon was ensured");
    pids.push(j(home, "daemon.json").pid);
  } finally {
    child.kill("SIGTERM");
  }
  await new Promise((r) => child.once("exit", r));
  assert.ok(!fs.existsSync(join(home, "proxy.json")), "proxy.json removed at exit");
});

test("pygmy claude: starts daemon and proxy, runs claude with the verified URL and DISABLE_AUTO_COMPACT for that process only, passes args and exit code through", async () => {
  const home = mkdir("pygmy-home-");
  const bin = mkdir("pygmy-bin-");
  const out = join(bin, "seen.json");
  fs.writeFileSync(join(bin, "claude"), `#!/bin/sh\nnode -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({args: process.argv.slice(2), url: process.env.ANTHROPIC_BASE_URL, dac: process.env.DISABLE_AUTO_COMPACT}))' "${out}" "$@"\nexit 7\n`, { mode: 0o755 });
  const env = { ...envOf(home), PATH: `${bin}:${process.env.PATH}` };
  const r = await exec(process.execPath, ["--no-warnings", "--experimental-strip-types", CLI, "claude", "-p", "hello world", "--model", "x"], { cwd: home, env }).then(() => ({ code: 0 }), (e) => ({ code: e.code as number }));
  pids.push(j(home, "daemon.json").pid, j(home, "proxy.json").pid);
  assert.equal(r.code, 7, "the exit code of claude");
  const p = j(home, "proxy.json");
  const seen = j(bin, "seen.json");
  assert.deepEqual(seen.args, ["-p", "hello world", "--model", "x"]);
  assert.equal(seen.url, `http://127.0.0.1:${p.port}/u/${p.secret}`);
  assert.equal(seen.dac, "1");
  assert.equal((await health(p.port)).pid, p.pid);
  assert.equal(process.env.DISABLE_AUTO_COMPACT, undefined, "nothing leaks into this process");
  assert.deepEqual(fs.readdirSync(bin).sort(), ["claude", "seen.json"], "nothing installed or written beside the fake");
});

test("pygmy claude: no claude on PATH is a clear error, not a crash", async () => {
  const home = mkdir("pygmy-home-");
  const bin = mkdir("pygmy-bin-");
  const env = { ...envOf(home), PATH: `${bin}:/usr/bin:/bin`.replace(process.execPath, "") };
  const r = await exec(process.execPath, ["--no-warnings", "--experimental-strip-types", CLI, "claude"], { cwd: home, env }).then(() => ({ code: 0, err: "" }), (e) => ({ code: e.code as number, err: String(e.stderr) }));
  pids.push(j(home, "daemon.json").pid, j(home, "proxy.json").pid);
  assert.equal(r.code, 1);
  assert.match(r.err, /claude.*not found/);
});
