#!/usr/bin/env -S node --no-warnings --experimental-strip-types
import * as fs from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { alive, homeOf, probe, readDaemonFile, type DaemonInfo } from "./daemon.ts";
import { daemonSock, ucall } from "./ipc.ts";
import { startProxy } from "./proxy.ts";
import { SettingsError, fromEnv, fromFlags, type Overrides } from "./core.ts";
import { refuseLegacyEnv } from "./legacy-env.ts";
import { helloCheck } from "./protocol.ts";

const USAGE = `usage:
  pygmy ensure [--proxy]
  pygmy proxy [--port p]
  pygmy claude [pygmy flags] [claude args...]
  pygmy status [repo]
  pygmy zoom <id> <n> [--depth d] [--page p]
  pygmy date <id>
  pygmy pin <id>
  pygmy unpin <id>
  pygmy pins
options: --repo <dir> (default: current directory)
flags of \`pygmy claude\` (they beat env, repo and user config; see docs in README):
  --profile <name> --tail-kb n --tail-step-kb n --view-low-kb n --view-high-kb n
  --turn-kb n --window-tokens n --concurrency n --summarizer-model <id>
  --agent-name <word> --history-search <command with {q}>`;

class CliError extends Error {}

const FLAG_OPTS = { profile: { type: "string" }, "tail-kb": { type: "string" }, "tail-step-kb": { type: "string" }, "view-low-kb": { type: "string" }, "view-high-kb": { type: "string" }, "turn-kb": { type: "string" }, "window-tokens": { type: "string" }, concurrency: { type: "string" }, "summarizer-model": { type: "string" }, "agent-name": { type: "string" }, "history-search": { type: "string" } } as const;
const camel = (k: string): string => (k === "summarizer-model" ? "model" : k.replace(/-(\w)/g, (_, c) => c.toUpperCase()));
const flagsOf = (values: Record<string, unknown>): Overrides => fromFlags(Object.fromEntries(Object.keys(FLAG_OPTS).map((k) => [camel(k), values[k] as string | undefined])));

/** Pygmy's own flags out of `pygmy claude ...` (before a literal `--`); everything else is claude's. */
export function splitClaudeArgs(args: string[]): { flags: Overrides; rest: string[] } {
  const own: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      rest.push(...args.slice(i));
      break;
    }
    const name = /^--([a-z-]+)(=|$)/.exec(a)?.[1];
    if (name && name in FLAG_OPTS) {
      own.push(a);
      if (!a.includes("=")) own.push(args[++i] ?? "");
    } else rest.push(a);
  }
  const { values } = parseArgs({ args: own, options: FLAG_OPTS, strict: true });
  return { flags: flagsOf(values), rest };
}

const helloed = new Set<string>();
async function hello(home: string, info: DaemonInfo): Promise<void> {
  const id = `${home}\0${info.pid}\0${info.token}`;
  if (helloed.has(id)) return;
  const res = await ucall(daemonSock(home), "GET", "/v1/hello", info.token, undefined, 5000).catch((e) => {
    throw new CliError(e?.kind === "error" && e.message !== "error" ? e.message : "cannot reach the pygmy daemon; run `pygmy ensure`");
  });
  const bad = helloCheck(res.status === 200 ? res.json : undefined);
  if (bad) throw new CliError(bad);
  helloed.add(id);
}

async function call(home: string, info: DaemonInfo, method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
  await hello(home, info);
  const res = await ucall(daemonSock(home), method, path, info.token, body, 30_000).catch((e) => {
    throw new CliError(e?.kind === "error" && e.message !== "error" ? e.message : "cannot reach the pygmy daemon; run `pygmy ensure`");
  });
  if (res.status !== 200) throw new CliError(String(res.json.error ?? `daemon answered ${res.status}`));
  return res.json;
}

/** Start the daemon detached when /health fails; returns its pid. */
export async function ensure(env: NodeJS.ProcessEnv = process.env, waitMs = 5000): Promise<number> {
  const home = homeOf(env);
  const up = readDaemonFile(home);
  if (up && (await probe(home, up))) return up.pid;
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const log = fs.openSync(join(home, "daemon.log"), "a", 0o600);
  const child = spawn(process.execPath, ["--no-warnings", "--experimental-strip-types", fileURLToPath(new URL("./daemon.ts", import.meta.url))], { detached: true, stdio: ["ignore", log, log], env });
  child.unref();
  fs.closeSync(log);
  const exited = new Promise<number | null>((ok) => child.once("exit", ok));
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const info = readDaemonFile(home);
    if (info && info.pid === child.pid && (await probe(home, info))) return info.pid;
    // Another daemon won the race (ours exited as a second instance): use it.
    const code = await Promise.race([exited, new Promise<"wait">((ok) => setTimeout(ok, 50, "wait"))]);
    if (code !== "wait") {
      const other = readDaemonFile(home);
      if (other && (await probe(home, other))) return other.pid;
      throw new CliError(`the pygmy daemon exited at start (code ${code}); see ${join(home, "daemon.log")}`);
    }
  }
  throw new CliError(`the pygmy daemon did not answer within ${waitMs / 1000} s; see ${join(home, "daemon.log")}`);
}

const lastLine = (file: string): string => {
  try {
    return fs.readFileSync(file, "utf8").trim().split("\n").at(-1) ?? "";
  } catch {
    return "";
  }
};

/**
 * The proxy this home's files name, or undefined. Alive pid, then a challenge only the holder of the install secret can answer:
 * a stale file whose port another program now holds is never accepted, and nothing but a random nonce is sent to that port.
 */
async function verifiedProxy(home: string): Promise<{ pid: number; port: number; url: string } | undefined> {
  let j: any;
  try {
    j = JSON.parse(fs.readFileSync(join(home, "proxy.json"), "utf8"));
  } catch {
    return undefined;
  }
  if (!Number.isInteger(j.pid) || !Number.isInteger(j.port) || !/^[0-9a-f]{32}$/.test(j.secret ?? "") || !alive(j.pid)) return undefined;
  const nonce = randomBytes(16).toString("hex");
  try {
    const r = await fetch(`http://127.0.0.1:${j.port}/__pygmy/health?nonce=${nonce}`, { signal: AbortSignal.timeout(1500) });
    const b: any = await r.json();
    const want = createHmac("sha256", j.secret).update(nonce).digest();
    const got = Buffer.from(String(b?.proof ?? ""), "hex");
    if (!r.ok || b?.pid !== j.pid || got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
  } catch {
    return undefined;
  }
  return { pid: j.pid, port: j.port, url: `http://127.0.0.1:${j.port}/u/${j.secret}` };
}

/** Start the proxy detached unless a verified one runs; returns its port and base URL. Fails, with no URL, when the port is held by something else. */
export async function ensureProxy(env: NodeJS.ProcessEnv = process.env, waitMs = 5000): Promise<{ port: number; url: string }> {
  const home = homeOf(env);
  const old = await verifiedProxy(home);
  if (old) return old;
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const errFile = join(home, "proxy-stderr.log");
  const log = fs.openSync(errFile, "a", 0o600);
  const child = spawn(process.execPath, ["--no-warnings", "--experimental-strip-types", fileURLToPath(new URL("./proxy.ts", import.meta.url))], { detached: true, stdio: ["ignore", log, log], env });
  child.unref();
  fs.closeSync(log);
  const exited = new Promise<number | null>((ok) => child.once("exit", ok));
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const v = await verifiedProxy(home);
    if (v && v.pid === child.pid) return v;
    const code = await Promise.race([exited, new Promise<"wait">((ok) => setTimeout(ok, 50, "wait"))]);
    if (code !== "wait") throw new CliError(`the pygmy proxy exited at start (code ${code}): ${lastLine(errFile)}`);
  }
  throw new CliError(`the pygmy proxy did not answer a verified health check within ${waitMs / 1000} s; see ${errFile}`);
}

const SIDE_UPSTREAM = (env: NodeJS.ProcessEnv) => ({ ...env, PYGMY_UPSTREAM_URL: env.PYGMY_UPSTREAM_URL || env.PYGMY_PROXY_UPSTREAM || "https://api.anthropic.com" });

/** `pygmy claude`: daemon and proxy verified, then claude with the proxy URL for this process only. Returns claude's exit code. */
export async function runClaude(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  refuseLegacyEnv(env);
  const { flags, rest } = splitClaudeArgs(args);
  const envO = fromEnv(env);
  args = rest;
  try {
    await ensure(SIDE_UPSTREAM(env));
  } catch (e: any) {
    console.error(`pygmy: the daemon did not start, history logging is off: ${e.message}`); // the proxy fails open
  }
  const { url } = await ensureProxy(env);
  const info = readDaemonFile(homeOf(env));
  if (info) await call(homeOf(env), info, "POST", "/v1/overrides", { repo: process.cwd(), flags, env: envO }); // a bad profile or file stops here, before claude starts
  return new Promise((ok, bad) => {
    const child = spawn("claude", args, { stdio: "inherit", env: { ...env, ANTHROPIC_BASE_URL: url, DISABLE_AUTO_COMPACT: "1" } });
    child.on("error", (e: any) => bad(new CliError(e.code === "ENOENT" ? "`claude` was not found on PATH" : `cannot start claude: ${e.message}`)));
    for (const sig of ["SIGTERM", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
    process.on("SIGINT", () => {}); // the terminal sent it to claude too; we wait for claude's own exit
    child.on("exit", (code, sig) => ok(code ?? (sig ? 128 + (({ SIGINT: 2, SIGTERM: 15, SIGKILL: 9, SIGHUP: 1 } as Record<string, number>)[sig] ?? 1) : 1)));
  });
}

export async function run(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  refuseLegacyEnv(env);
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { repo: { type: "string" }, depth: { type: "string" }, page: { type: "string" }, port: { type: "string" }, proxy: { type: "boolean" } } });
  const [cmd, ...rest] = positionals;
  if (cmd === "ensure" && !values.proxy) return String(await ensure(env));
  if (cmd === "ensure") {
    // the compactor calls the same API the proxy forwards to, with the credentials the proxy sees
    const d = await ensure(SIDE_UPSTREAM(env));
    const p = await ensureProxy(env);
    return `daemon ${d}\nproxy ${p.port}\nurl ${p.url}`;
  }
  if (cmd === "proxy") {
    if (values.port !== undefined && !/^\d+$/.test(values.port)) throw new CliError(`port must be a non-negative integer\n${USAGE}`);
    await ensure(SIDE_UPSTREAM(env));
    const p = await startProxy({ env, port: values.port === undefined ? undefined : Number(values.port) });
    const stop = () => void p.close().finally(() => process.exit(0));
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    return `pygmy proxy listening on 127.0.0.1:${p.port}, base URL ${p.url} (Ctrl-C to stop)`;
  }
  const int = (v: string | undefined, name: string): number => {
    if (v === undefined || !/^\d+$/.test(v)) throw new CliError(`${name} must be a non-negative integer\n${USAGE}`);
    return Number(v);
  };
  const repo = (cmd === "status" && rest[0]) || values.repo || process.cwd();
  const info = readDaemonFile(homeOf(env));
  if (!["status", "zoom", "date", "pin", "unpin", "pins"].includes(cmd ?? "")) throw new CliError(USAGE);
  if (!info) throw new CliError("the pygmy daemon is not running; run `pygmy ensure`");
  let r: any;
  if (cmd === "status") r = await call(homeOf(env), info, "GET", `/v1/status?repo=${encodeURIComponent(repo)}`);
  else if (cmd === "pins") r = await call(homeOf(env), info, "GET", `/v1/pins?repo=${encodeURIComponent(repo)}`);
  else if (cmd === "zoom")
    r = await call(homeOf(env), info, "POST", "/v1/zoom", { repo, id: int(rest[0], "id"), n: int(rest[1], "n"), ...(values.depth !== undefined && { depth: int(values.depth, "depth") }), ...(values.page !== undefined && { page: int(values.page, "page") }) });
  else r = await call(homeOf(env), info, "POST", `/v1/${cmd}`, { repo, id: int(rest[0], "id") });
  return r.text;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  (argv[0] === "claude" ? runClaude(argv.slice(1)).then((code) => process.exit(code)) : run(argv).then((out) => console.log(out))).then(
    () => {},
    (e) => {
      console.error(e instanceof CliError || e instanceof SettingsError ? e.message : `pygmy: ${e.message}`);
      process.exit(1);
    },
  );
}
