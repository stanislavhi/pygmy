import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { after } from "node:test";
import { mkdir, rawCall } from "./helpers.ts";

const exec = promisify(execFile);
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const pids: number[] = [];
const dj = (home: string) => JSON.parse(fs.readFileSync(join(home, "daemon.json"), "utf8"));
after(() => {
  for (const p of pids) try { process.kill(p, "SIGTERM"); } catch {}
});

const pygmy = (home: string, cwd: string, ...args: string[]) =>
  exec(process.execPath, ["--no-warnings", "--experimental-strip-types", CLI, ...args], { cwd, env: { ...process.env, PYGMY_HOME: home } });
const api = async (home: string, path: string, body?: unknown) => {
  const i = dj(home);
  return (await rawCall(join(home, "daemon.sock"), body ? "POST" : "GET", path, i.token, body)).body;
};

test("ensure starts the daemon once, is idempotent, and prints the pid; commands print the endpoints' text", async () => {
  const home = mkdir("pygmy-home-");
  const repo = mkdir("pygmy-repo-");
  await assert.rejects(pygmy(home, repo, "zoom", "0", "1"), (e: any) => e.code === 1 && /run `pygmy ensure`/.test(e.stderr));
  const a = await pygmy(home, repo, "ensure");
  const info = dj(home);
  pids.push(info.pid);
  assert.equal(a.stdout.trim(), String(info.pid));
  assert.equal(fs.statSync(join(home, "daemon.json")).mode & 0o777, 0o600);
  const b = await pygmy(home, repo, "ensure");
  assert.equal(b.stdout.trim(), String(info.pid));
  assert.equal(dj(home).pid, info.pid, "the second ensure started nothing");
  assert.equal((await api(home, "/v1/health")).pid, info.pid);

  await api(home, "/v1/append", { repo, agent: "cc", items: Array.from({ length: 8 }, (_, i) => ({ kind: "user", text: `message ${i} in src/f${i}.ts` })) });
  for (const [args, path, body] of [
    [["zoom", "0", "1"], "/v1/zoom", { id: 0, n: 1 }],
    [["zoom", "0", "4", "--depth", "2"], "/v1/zoom", { id: 0, n: 4, depth: 2 }],
    [["date", "3"], "/v1/date", { id: 3 }],
  ] as const) {
    const out = await pygmy(home, repo, ...args);
    assert.equal(out.stdout, (await api(home, path, { repo, ...body })).text + "\n", args.join(" "));
  }
  assert.equal((await pygmy(home, repo, "pin", "3")).stdout, "pinned message 3; it shows in <pinned> from the next turn\n");
  assert.equal((await pygmy(home, repo, "unpin", "9")).stdout, "message 9 is not pinned\n");
  assert.equal((await pygmy(home, repo, "pins")).stdout, (await api(home, `/v1/pins?repo=${encodeURIComponent(repo)}`)).text + "\n");
  assert.match((await pygmy(home, repo, "pins")).stdout, /^3 user: message 3 in src\/f3\.ts/);
  assert.equal((await pygmy(home, repo, "pin", "3")).stdout, "message 3 is already pinned\n");
  assert.equal((await pygmy(home, repo, "unpin", "3")).stdout, "unpinned message 3; it leaves <pinned> from the next turn\n");
  assert.equal((await pygmy(home, repo, "pins")).stdout, "no pins\n");
  assert.equal((await pygmy(home, "/", "status", repo)).stdout, (await api(home, `/v1/status?repo=${encodeURIComponent(repo)}`)).text + "\n");
  assert.match((await pygmy(home, repo, "status")).stdout, /messages: 8 /);
  await assert.rejects(pygmy(home, repo, "zoom", "0", "3"), (e: any) => e.code === 1 && /power of 2/.test(e.stderr));
  await assert.rejects(pygmy(home, repo, "zoom", "x", "1"), (e: any) => e.code === 1 && /id must be/.test(e.stderr));
  await assert.rejects(pygmy(home, repo, "frobnicate"), (e: any) => e.code === 1 && /usage:/.test(e.stderr));
});
