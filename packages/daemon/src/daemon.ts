#!/usr/bin/env -S node --no-warnings --experimental-strip-types
import * as fs from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_CHARS, SETTING_KEYS, SettingsError, checkOverrides, fromEnv, readConfig, repoKey, resolveSettings, slugOf, type Overrides, type Settings } from "./core.ts";
import { refuseLegacyEnv } from "./legacy-env.ts";
import { ChatHandle, DEFAULT_LIMITS, KINDS, UserError, limitsOf, type ContextReq, type Limits, type LogItem } from "./chat.ts";
import { settingsText } from "./settings-text.ts";
import { PROTOCOL } from "./protocol.ts";
import type { Llm } from "./llm.ts";
import { daemonSock, sockTooLong, ucall } from "./ipc.ts";
import { DAEMON_CMD, alive as pidAlive, commandOf, takeStartLock } from "./startlock.ts";
import { connect } from "node:net";
import { makeFetchLlm, upstreamFromEnv } from "./llm-fetch.ts";

const MAX_BODY = 16 * 1024 * 1024;
const MAX_ITEMS = 10_000;
const AGENT_RE = /^[A-Za-z0-9._-]{1,64}$/;

export const version: string = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
export const homeOf = (env: NodeJS.ProcessEnv): string => env.PYGMY_HOME || join(homedir(), ".pygmy");
export const daemonFile = (home: string): string => join(home, "daemon.json");

export interface DaemonInfo {
  pid: number;
  token: string;
}

export function readDaemonFile(home: string): DaemonInfo | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(daemonFile(home), "utf8"));
    return Number.isInteger(j.pid) && typeof j.token === "string" && alive(j.pid) ? { pid: j.pid, token: j.token } : undefined;
  } catch {
    return undefined;
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === "EPERM";
  }
};
export { alive };

/** True when the daemon named by `info` is alive and answers /health on this home's socket. */
export async function probe(home: string, info: DaemonInfo, timeoutMs = 1500): Promise<boolean> {
  if (!alive(info.pid)) return false;
  try {
    const r = await ucall(daemonSock(home), "GET", "/v1/health", info.token, undefined, timeoutMs);
    return r.status === 200 && r.json.ok === true && r.json.pid === info.pid;
  } catch {
    return false;
  }
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface DaemonOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Injected compactor model; undefined: built from the PYGMY_UPSTREAM_* env, null: none. */
  llm?: Llm | null;
  /** Test seam: stands in for planTurn. */
  planTurn?: ChatOptions["planTurn"];
  /** Test seam: byte limits laid over the resolved settings. */
  limits?: Partial<Limits>;
  now?: () => number;
  waitCapMs?: number;
  beforeWrite?: () => Promise<void>;
}
export interface Daemon {
  home: string;
  sock: string;
  token: string;
  chat(repo: string): ChatHandle;
  close(): Promise<void>;
}

function overridesArg(v: unknown, name: string): Overrides {
  if (v === undefined) return {};
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, `${name} must be an object`);
  const out: Overrides = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === "profile") {
      if (typeof x !== "string" || !x.trim()) throw new HttpError(400, `${name}.profile must be a non-empty string`);
      out.profile = x;
    } else if (!(SETTING_KEYS as readonly string[]).includes(k)) throw new HttpError(400, `${name}.${k}: unknown key`);
    else (out as any)[k] = x;
  }
  checkOverrides(out, name);
  return out;
}

const obj = (b: unknown): Record<string, any> => {
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "body must be a JSON object");
  return b as Record<string, any>;
};
const repoArg = (v: unknown): string => {
  if (typeof v !== "string" || !isAbsolute(v) || v.includes("\0") || v.length > 4096) throw new HttpError(400, "repo must be an absolute path");
  return v;
};
const intArg = (v: unknown, name: string, min = 0, optional = false): number => {
  if (v === undefined && optional) return undefined as any;
  if (!Number.isInteger(v) || (v as number) < min) throw new HttpError(400, `${name} must be an integer >= ${min}`);
  return v as number;
};
const sessionArg = (v: unknown): string | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || v.length > 200) throw new HttpError(400, "session must be a string of at most 200 characters");
  return v;
};
const turnArg = (v: unknown): string | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || v.length < 1 || v.length > 200) throw new HttpError(400, "turn must be a string of 1-200 characters");
  return v;
};
const numArg = (v: unknown, name: string): number | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new HttpError(400, `${name} must be a non-negative number`);
  return v;
};
const agentArg = (v: unknown): string => {
  if (typeof v !== "string" || !AGENT_RE.test(v)) throw new HttpError(400, "agent must be a string of 1-64 letters, digits, . _ -");
  return v;
};

const NOT_FORWARDED = new Set(["host", "content-length", "content-type", "accept-encoding", "connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer", "proxy-authorization"]);
function parseHeaders(v: unknown): Map<string, string> {
  if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).length > 100) throw new HttpError(400, "headers must be an object of at most 100 entries");
  const out = new Map<string, string>();
  for (const [k, x] of Object.entries(v)) {
    if (!/^[A-Za-z0-9-]{1,100}$/.test(k) || typeof x !== "string" || x.length > 16384 || /[\r\n\0]/.test(x)) throw new HttpError(400, "headers must map valid names to strings");
    if (!NOT_FORWARDED.has(k.toLowerCase())) out.set(k.toLowerCase(), x);
  }
  return out;
}

function parseItems(v: unknown): LogItem[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_ITEMS) throw new HttpError(400, `items must be an array of 1..${MAX_ITEMS} entries`);
  return v.map((x, n) => {
    if (!x || typeof x !== "object") throw new HttpError(400, `items[${n}] must be an object`);
    if (!KINDS.includes(x.kind)) throw new HttpError(400, `items[${n}].kind must be one of ${KINDS.join(", ")}`);
    if (typeof x.text !== "string") throw new HttpError(400, `items[${n}].text must be a string`);
    if (x.text.length > MAX_CHARS) throw new HttpError(400, `items[${n}].text is over ${MAX_CHARS} characters: split it into several items (echo: clip it)`);
    if (x.key !== undefined && (typeof x.key !== "string" || x.key.length < 1 || x.key.length > 200)) throw new HttpError(400, `items[${n}].key must be a string of 1-200 characters`);
    return { kind: x.kind, text: x.text, ...(x.key !== undefined && { key: x.key }) };
  });
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > MAX_BODY) throw new HttpError(413, `body over ${MAX_BODY} bytes`);
    chunks.push(c);
  }
  if (n === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "body is not valid JSON");
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const s = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(s) });
  res.end(s);
}

type SockState = "none" | "accepts" | "timeout" | "refused" | "other";
/** What a connect to the socket path says: a daemon behind it (accepts, or hangs on a full backlog) or nobody (ECONNREFUSED). */
async function sockState(sock: string): Promise<SockState> {
  if (!fs.lstatSync(sock, { throwIfNoEntry: false })) return "none";
  return new Promise<SockState>((ok) => {
    const c = connect(sock);
    const t = setTimeout(() => (c.destroy(), ok("timeout")), 1000);
    c.once("connect", () => (clearTimeout(t), c.destroy(), ok("accepts")));
    c.once("error", (e: any) => (clearTimeout(t), ok(e.code === "ECONNREFUSED" ? "refused" : e.code === "ENOENT" ? "none" : "other")));
  });
}

/** A socket file nobody listens on is a leftover and goes, if it is a socket of ours; anything else stays and the start fails. */
async function clearStale(sock: string, state: SockState): Promise<void> {
  if (state === "none") return;
  if (state !== "refused") throw new Error(`${sock} is in use (${state}); refusing to replace it`);
  const st = fs.lstatSync(sock, { throwIfNoEntry: false });
  if (st && (!st.isSocket() || (process.getuid && st.uid !== process.getuid()))) throw new Error(`${sock} is not a socket of this user; refusing to remove it`);
  fs.rmSync(sock, { force: true });
}

/** Per-pid sockets of daemons that died between listen and publish. */
function sweep(home: string): void {
  for (const n of fs.readdirSync(home)) {
    const m = /^daemon\.(\d+)\.sock$/.exec(n);
    if (m && !pidAlive(Number(m[1]))) fs.rmSync(join(home, n), { force: true });
  }
}

export async function startDaemon(opts: DaemonOptions = {}): Promise<Daemon> {
  const env = opts.env ?? process.env;
  refuseLegacyEnv(env);
  const envOverrides = fromEnv(env); // a bad value stops the start
  const home = opts.home ?? homeOf(env);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
  const sock = daemonSock(home);
  const mine = join(home, `daemon.${process.pid}.sock`);
  if (sockTooLong(mine)) throw new Error(`socket path is too long (${Buffer.byteLength(mine)} bytes > 100); use a shorter PYGMY_HOME`);
  const release = await takeStartLock(home, Number(env.PYGMY_START_WAIT_MS) || 5000);
  try {
    // A reused pid (a crash, a reboot) must not block every start: a live pid in daemon.json holds the place only when the socket answers or hangs,
    // or its command line is a daemon's (a stalled daemon with a full backlog refuses connections).
    const old = readDaemonFile(home);
    const state = await sockState(sock);
    if (old && (state === "accepts" || state === "timeout" || DAEMON_CMD(commandOf(old.pid) ?? ""))) throw new Error(`pygmy daemon already running (pid ${old.pid}); refusing to start a second one`);
    await clearStale(sock, state);
    sweep(home);
    return await run();
  } finally {
    release();
  }

  async function run(): Promise<Daemon> {

  let upstreamHeaders = new Map<string, string>(); // memory only: credentials of the proxy's client, never stored, logged or shown
  const overrides = new Map<string, { flags: Overrides; env: Overrides }>(); // from `pygmy claude`: per chat, until replaced or the daemon stops
  const upEnv = opts.llm === undefined ? upstreamFromEnv(env) : undefined;
  const settingsFor = (repo: string): Settings => {
    const key = keyOf(repo);
    const ov = overrides.get(key);
    const cfg = [repo, key].map((d) => readConfig(join(d, ".pygmy.json"), "repo", d)).find((c) => c);
    return resolveSettings({ flags: ov?.flags ?? {}, env: ov?.env ?? envOverrides, repo: cfg, user: readConfig(join(home, "config.json"), "user") });
  };
  const limitsFor = (repo: string): Limits => ({ ...limitsOf(settingsFor(repo)), ...opts.limits });
  const modelFor = (repo: string): string | undefined => {
    try {
      return settingsFor(repo).model;
    } catch {
      return undefined; // a bad config is reported by the requests that need it, not by the compactor
    }
  };
  const upstreamFor = (repo: string): { llm: Llm; model: string } | undefined => {
    if (opts.llm) return { llm: opts.llm, model: "injected" };
    if (!upEnv) return undefined;
    return { llm: makeFetchLlm({ ...upEnv, getHeaders: () => Object.fromEntries(upstreamHeaders), getModel: () => modelFor(repo) }), model: modelFor(repo) ?? upEnv.model };
  };
  const chats = new Map<string, ChatHandle>();
  const keyCache = new Map<string, string>();
  const chatDir = (key: string) => join(home, "chats", slugOf(key));
  const keyOf = (repo: string) => {
    let k = keyCache.get(repo);
    if (k === undefined) {
      if (!fs.statSync(repo, { throwIfNoEntry: false })?.isDirectory()) throw new HttpError(400, "repo is not an existing directory");
      keyCache.set(repo, (k = repoKey(repo)));
    }
    return k;
  };
  const open = (repo: string): ChatHandle => {
    const key = keyOf(repo);
    let h = chats.get(key);
    if (!h) {
      let initial: Limits;
      try {
        initial = limitsFor(repo);
      } catch {
        initial = { ...DEFAULT_LIMITS, ...opts.limits }; // appends do not depend on the settings; the requests that do report the error
      }
      h = ChatHandle.open(key, chatDir(key), { repo, initial, limits: () => limitsFor(repo), upstream: upstreamFor(repo), now: opts.now, waitCapMs: opts.waitCapMs, beforeWrite: opts.beforeWrite, planTurn: opts.planTurn });
      chats.set(key, h);
    }
    return h;
  };
  const existing = (repo: string): ChatHandle | undefined => (chats.get(keyOf(repo)) ?? (fs.existsSync(chatDir(keyOf(repo))) ? open(repo) : undefined));
  const need = (repo: string): ChatHandle => existing(repo) ?? (() => { throw new HttpError(404, `no pygmy chat for ${keyOf(repo)} yet`); })();

  const token = randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(token).digest();
  const authed = (h: string | undefined): boolean => {
    const m = /^Bearer (.+)$/.exec(h ?? "");
    return !!m && timingSafeEqual(createHash("sha256").update(m[1]).digest(), tokenHash);
  };

  const settingsOrThrow = (repo: string): Settings => {
    try {
      return settingsFor(repo);
    } catch (e) {
      if (e instanceof SettingsError) throw new HttpError(400, e.message);
      throw e;
    }
  };

  async function route(req: IncomingMessage): Promise<unknown> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const post = req.method === "POST";
    if (req.method === "GET" && path === "/v1/health") return { ok: true, pid: process.pid, version, protocol: PROTOCOL };
    if (req.method === "GET" && path === "/v1/hello") return { ok: true, protocol: PROTOCOL, version, pid: process.pid };
    if (req.method === "GET" && path === "/v1/settings") {
      const repo = repoArg(url.searchParams.get("repo"));
      keyOf(repo);
      return { settings: settingsOrThrow(repo) };
    }
    if (req.method === "GET" && path === "/v1/status") {
      const repo = repoArg(url.searchParams.get("repo"));
      const set = settingsOrThrow(repo);
      const h = existing(repo);
      return { text: `${h ? h.status() : `no pygmy chat for ${keyOf(repo)} yet (nothing appended)`}\n${settingsText(set)}` };
    }
    if (req.method === "GET" && path === "/v1/pins") {
      const h = existing(repoArg(url.searchParams.get("repo")));
      return { text: h ? h.pinList() : "no pins" };
    }
    if (!post) throw new HttpError(404, "not found");
    const b = obj(await readBody(req));
    if (path === "/v1/upstream") {
      upstreamHeaders = parseHeaders(b.headers);
      return { ok: true };
    }
    const repo = repoArg(b.repo);
    switch (path) {
      case "/v1/overrides": {
        keyOf(repo);
        const flags = overridesArg(b.flags, "flags");
        const envO = overridesArg(b.env, "env");
        const key = keyOf(repo);
        const had = overrides.get(key);
        overrides.set(key, { flags, env: envO });
        try {
          settingsFor(repo);
        } catch (e) {
          if (had) overrides.set(key, had);
          else overrides.delete(key);
          throw e;
        }
        return { ok: true };
      }
      case "/v1/append": {
        const agent = agentArg(b.agent);
        const items = parseItems(b.items);
        return { ids: await open(repo).append(agent, items) };
      }
      case "/v1/context": {
        agentArg(b.agent);
        const q: ContextReq = { window: numArg(b.window, "window"), maxOutput: numArg(b.maxOutput, "maxOutput"), fixedBytes: numArg(b.fixedBytes, "fixedBytes") ?? 0, turnBytes: numArg(b.turnBytes, "turnBytes") ?? 0, deadline: numArg(b.deadline, "deadline"), agent: b.agent as string, session: sessionArg(b.session), turn: turnArg(b.turn) };
        return await open(repo).context(repo, q);
      }
      case "/v1/usage": {
        agentArg(b.agent);
        const n = (k: string) => numArg(b[k], k) ?? (() => { throw new HttpError(400, `${k} must be a non-negative number`); })();
        await open(repo).usage({ input: n("input"), cacheRead: n("cacheRead"), cacheWrite: n("cacheWrite"), output: n("output"), sentBytes: n("sentBytes") }, b.agent as string, sessionArg(b.session));
        return { ok: true };
      }
      case "/v1/begin":
      case "/v1/end": {
        agentArg(b.agent);
        const session = sessionArg(b.session);
        await (path === "/v1/begin" ? open(repo).begin(b.agent as string, session) : open(repo).end(b.agent as string, session));
        return { ok: true };
      }
      case "/v1/zoom": {
        const h = need(repo);
        return { text: h.zoom(intArg(b.id, "id"), intArg(b.n, "n", 1), intArg(b.page, "page", 1, true) ?? 1, intArg(b.depth, "depth", 1, true) ?? 1) };
      }
      case "/v1/date":
        return { text: need(repo).date(intArg(b.id, "id")) };
      case "/v1/pin":
        return { text: await need(repo).pin(intArg(b.id, "id")) };
      case "/v1/unpin":
        return { text: await need(repo).unpin(intArg(b.id, "id")) };
      default:
        throw new HttpError(404, "not found");
    }
  }

  const server = createServer((req, res) => {
    if (!authed(req.headers.authorization)) return send(res, 401, { error: "unauthorized" });
    route(req).then(
      (r) => send(res, 200, r),
      (e) => {
        const status = e instanceof HttpError ? e.status : e instanceof UserError || e instanceof SettingsError ? 400 : 500;
        if (status === 500) console.error(`pygmy daemon: ${req.method} ${req.url?.split("?")[0]}: ${e?.stack ?? e}`);
        if (!res.headersSent) send(res, status, { error: String(e?.message ?? e) });
      },
    );
  });
  await new Promise<void>((ok, bad) => {
    server.once("error", (e: any) => bad(new Error(String(e.message))));
    fs.rmSync(mine, { force: true });
    server.listen(mine, ok);
  });
  fs.chmodSync(mine, 0o600);
  fs.renameSync(mine, sock); // atomic publish; Node unlinks only the per-pid path, which is gone now
  const made = fs.lstatSync(sock);
  const tmp = `${daemonFile(home)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, token }), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, daemonFile(home));

  let closing: Promise<void> | undefined;
  return {
    home,
    sock,
    token,
    chat: open,
    close: () =>
      (closing ??= (async () => {
        await new Promise<void>((ok) => {
          server.close(() => ok());
          server.closeAllConnections();
        });
        const now = fs.lstatSync(sock, { throwIfNoEntry: false }); // only our own socket: a successor may have taken the path
        if (now && now.dev === made.dev && now.ino === made.ino) fs.rmSync(sock, { force: true });
        for (const h of chats.values()) await h.close();
        if (readDaemonFile(home)?.token === token) fs.rmSync(daemonFile(home), { force: true });
      })()),
  };
  }
}

const isMain = (() => {
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  process.on("unhandledRejection", (e) => console.error(`pygmy daemon: unhandled rejection: ${(e as any)?.stack ?? e}`));
  process.on("uncaughtException", (e) => console.error(`pygmy daemon: uncaught exception: ${e.stack ?? e}`));
  startDaemon().then(
    (d) => {
      console.error(`pygmy daemon: pid ${process.pid}, socket ${d.sock}, home ${d.home}`);
      const stop = () => void d.close().finally(() => process.exit(0));
      process.on("SIGTERM", stop);
      process.on("SIGINT", stop);
    },
    (e) => {
      console.error(`pygmy daemon: ${e.message}`);
      process.exit(1);
    },
  );
}
