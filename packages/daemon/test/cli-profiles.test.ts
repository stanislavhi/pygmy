import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { after } from "node:test";
import { mkdir } from "./helpers.ts";
import { splitClaudeArgs } from "../src/cli.ts";
import { startProxy } from "../src/proxy.ts";

const exec = promisify(execFile);
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const pids: number[] = [];
after(() => {
  for (const p of pids) try { process.kill(p, "SIGTERM"); } catch {}
});
const j = (home: string, f: string) => JSON.parse(fs.readFileSync(join(home, f), "utf8"));
const envOf = (home: string, more: Record<string, string> = {}) => ({ ...process.env, PYGMY_HOME: home, PYGMY_PROXY_PORT: "0", PYGMY_PROXY_UPSTREAM: "http://127.0.0.1:1", ...more });
const pygmy = (home: string, cwd: string, args: string[], more: Record<string, string> = {}) =>
  exec(process.execPath, ["--no-warnings", "--experimental-strip-types", CLI, ...args], { cwd, env: envOf(home, more) }).then((r) => ({ code: 0, out: r.stdout, err: r.stderr }), (e) => ({ code: e.code as number, out: String(e.stdout), err: String(e.stderr) }));
const fakeClaude = (bin: string) => fs.writeFileSync(join(bin, "claude"), `#!/bin/sh\nnode -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))' "${join(bin, "seen.json")}" "$@"\n`, { mode: 0o755 });
const track = (home: string) => {
  for (const f of ["daemon.json", "proxy.json"]) try { pids.push(j(home, f).pid); } catch {}
};

test("splitClaudeArgs takes pygmy's flags, passes everything else (and everything after --) to claude, and validates", () => {
  const a = splitClaudeArgs(["-p", "hi", "--profile", "deep", "--model", "opus", "--tail-kb=300", "--", "--profile", "x"]);
  assert.deepEqual(a.rest, ["-p", "hi", "--model", "opus", "--", "--profile", "x"]);
  assert.deepEqual(a.flags, { profile: "deep", tailKb: 300 });
  assert.deepEqual(splitClaudeArgs(["--summarizer-model", "m", "--turn-kb", "100"]).flags, { model: "m", turnKb: 100 });
  assert.deepEqual(splitClaudeArgs(["--agent-name", "Zed", "--history-search=rg {q}", "-p", "x"]), { flags: { agentName: "Zed", historySearch: "rg {q}" }, rest: ["-p", "x"] });
  assert.throws(() => splitClaudeArgs(["--agent-name", "two words"]), /--agent-name/);
  assert.throws(() => splitClaudeArgs(["--tail-kb", "abc"]), /--tail-kb must be a number/);
  assert.throws(() => splitClaudeArgs(["--concurrency", "0"]), /--concurrency/);
});

test("pygmy claude --profile deep --tail-kb 300: claude gets the other args; status shows the profile with flag as source", async () => {
  const home = mkdir("pygmy-home-");
  const bin = mkdir("pygmy-bin-");
  const repo = mkdir("pygmy-repo-");
  fakeClaude(bin);
  const env = { PATH: `${bin}:${process.env.PATH}`, PYGMY_VIEW_HIGH_KB: "200" };
  const r = await pygmy(home, repo, ["claude", "--profile", "deep", "-p", "hello", "--tail-kb", "300"], env);
  track(home);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(j(bin, "seen.json"), ["-p", "hello"]);
  const s = await pygmy(home, repo, ["status"]);
  assert.equal(s.code, 0, s.err);
  assert.match(s.out, /profile: deep \(flag\)/);
  assert.match(s.out, /tailKb 300 \(flag\)/);
  assert.match(s.out, /tailStepKb 128 \(default\)/);
  assert.match(s.out, /viewHighKb 200 \(env\)/);
  assert.match(s.out, /windowTokens unset \(default\)/);
});

test("pygmy claude: an unknown profile, a bad flag or a bad repo file stops before claude starts, naming the cause", async () => {
  const home = mkdir("pygmy-home-");
  const bin = mkdir("pygmy-bin-");
  const repo = mkdir("pygmy-repo-");
  fakeClaude(bin);
  const env = { PATH: `${bin}:${process.env.PATH}` };
  let r = await pygmy(home, repo, ["claude", "--profile", "nope"], env);
  track(home);
  assert.equal(r.code, 1);
  assert.match(r.err, /--profile: profile "nope" is unknown \(known: default, lean, deep\)/);
  r = await pygmy(home, repo, ["claude", "--tail-kb=-3"], env);
  assert.equal(r.code, 1);
  assert.match(r.err, /--tail-kb must be greater than 0/);
  fs.writeFileSync(join(repo, ".pygmy.json"), JSON.stringify({ profiles: { default: { tailKB: 3 } } }));
  r = await pygmy(home, repo, ["claude"], env);
  assert.equal(r.code, 1);
  assert.ok(r.err.includes(join(repo, ".pygmy.json")) && r.err.includes("profile #0: unknown key") && !r.err.includes("tailKB"), r.err);
  fs.rmSync(join(repo, ".pygmy.json"));
  r = await pygmy(home, repo, ["claude"], { ...env, PYGMY_PROFILE: "zzz" });
  assert.match(r.err, /PYGMY_PROFILE: profile "zzz" is unknown/);
  assert.equal(fs.existsSync(join(bin, "seen.json")), false, "claude never ran");
});

test("an old UNII_* variable stops the CLI (every command), the daemon and the proxy with the new name, and creates nothing", async () => {
  const home = mkdir("pygmy-home-");
  const repo = mkdir("pygmy-repo-");
  for (const args of [["ensure"], ["status"], ["claude"], ["proxy"]]) {
    const r = await pygmy(join(home, "h"), repo, args, { UNII_PROXY_PORT: "5" });
    assert.equal(r.code, 1, args.join(" "));
    assert.match(r.err, /UNII_PROXY_PORT is no longer read; set PYGMY_PROXY_PORT/);
  }
  assert.equal(fs.existsSync(join(home, "h")), false, "nothing was created");
  await assert.rejects(startProxy({ home, env: { PYGMY_HOME: home, UNII_HOME: "/x" } }), /UNII_HOME is no longer read; set PYGMY_HOME/);
});

test("the CLI is `pygmy`: usage and errors say so, and no text names the old command", async () => {
  const home = mkdir("pygmy-home-");
  const r = await pygmy(home, home, ["frobnicate"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /pygmy ensure/);
  assert.match(r.err, /pygmy claude/);
  assert.doesNotMatch(r.err, /\bunii\b/i);
  const z = await pygmy(home, home, ["zoom", "0", "1"]);
  assert.match(z.err, /run `pygmy ensure`/);
  const pkg = JSON.parse(fs.readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.name, "pygmy-marmoset");
  assert.deepEqual(Object.keys(pkg.bin), ["pygmy"]);
});
