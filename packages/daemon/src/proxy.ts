#!/usr/bin/env -S node --no-warnings --experimental-strip-types
// Claude Code proxy: forwards to the Anthropic API and, for main-agent calls, swaps the history for the pygmy view + the current turn.
import * as fs from "node:fs";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, createBrotliDecompress, createGunzip, createInflate, gunzipSync, inflateSync } from "node:zlib";
import { buildFallback, buildRewrite, chainSeed, firstUserText, turnId, type Placement, gateOf, headOf, prelude, repoFromSystem, sessionOf, systemTexts, toItems, turnStart, ZOOM_NOTE, type CtxOk } from "./anthropic.ts";
import { turnBudget } from "./core.ts";
import { refuseLegacyEnv } from "./legacy-env.ts";
import { helloCheck } from "./protocol.ts";
import { homeOf, readDaemonFile } from "./daemon.ts";
import { IpcError, daemonSock, ucall } from "./ipc.ts";

export const DEFAULT_PROXY_PORT = 47822;
const AGENT = "cc";
const MAX_REQ = 256 * 1024 * 1024;
const APPEND_BYTES = 4 * 1024 * 1024; // the daemon refuses bodies over 16 MB; one body of this size also keeps its event loop free
const TOO_LONG = /prompt is too long|too many (input )?tokens|input is too long|exceeds? the (maximum )?(context|token)|maximum context length/i;

/** Context window of the request's model: 1M only for the models and with the flag that carry it, else 200000 (a window too small only costs history). */
export function windowOf(model: unknown, beta: unknown): number {
  const m = /^claude-(?:opus|sonnet)-(\d)(?:-(\d{1,2})(?!\d))?/.exec(String(model ?? ""));
  const has1m = m && (Number(m[1]) >= 5 || (Number(m[1]) === 4 && (m[0].includes("sonnet") || Number(m[2] ?? 0) >= 6)));
  const flag = /context-1m/i.test(String(Array.isArray(beta) ? beta.join(",") : beta ?? "")) || /\[1m\]/i.test(String(model ?? ""));
  return has1m && flag ? 1_000_000 : 200_000;
}
const LOG_CAP = 5 * 1024 * 1024;
const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);
const CRED = ["authorization", "x-api-key", "anthropic-version", "anthropic-beta", "anthropic-dangerous-direct-browser-access", "x-app", "user-agent"]; // x-client-request-id and the like change on every call
const bytes = (x: unknown): number => (x === undefined ? 0 : Buffer.byteLength(JSON.stringify(x), "utf8"));

export function detectRepo(a: { env?: string; header?: string; system?: unknown }): { repo: string; source: "env" | "header" | "system" } | undefined {
  for (const [source, v] of [["env", a.env], ["header", a.header], ["system", repoFromSystem(a.system)]] as const) if (v && v.startsWith("/")) return { repo: v, source };
  return undefined;
}

export interface Usage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  stop?: string;
}

/** Reads usage out of a copy of the response (SSE or JSON, any content-encoding); the client gets the original bytes. */
export function usageSink(contentType: string, encoding: string) {
  const u: Partial<Usage> = {};
  let seen = false;
  // the assistant message as Claude Code will send it back: text and tool_use blocks, never thinking
  const blocks = new Map<number, { type: string; text?: string; id?: string; name?: string; json?: string }>();
  const done: any[] = [];
  let size = 0;
  const closeBlock = (i: number) => {
    const b = blocks.get(i);
    blocks.delete(i);
    if (!b) return;
    if (b.type === "text" && b.text) done.push({ type: "text", text: b.text });
    else if (b.type === "tool_use") {
      let input: unknown = {};
      try {
        input = b.json ? JSON.parse(b.json) : {};
      } catch {}
      done.push({ type: "tool_use", id: b.id, name: b.name, input });
    }
  };
  const take = (x: any) => {
    if (x?.type === "content_block_start" && Number.isInteger(x.index)) {
      const c = x.content_block ?? {};
      blocks.set(x.index, { type: c.type, text: c.type === "text" ? String(c.text ?? "") : undefined, id: c.id, name: c.name });
    } else if (x?.type === "content_block_delta" && blocks.has(x.index)) {
      const b = blocks.get(x.index)!;
      const d = x.delta ?? {};
      if (size < 4_000_000) {
        if (d.type === "text_delta" && b.type === "text") b.text += String(d.text ?? "");
        if (d.type === "input_json_delta" && b.type === "tool_use") b.json = (b.json ?? "") + String(d.partial_json ?? "");
        size += String(d.text ?? d.partial_json ?? "").length;
      }
    } else if (x?.type === "content_block_stop") closeBlock(x.index);
    else if (Array.isArray(x?.content)) {
      for (const c of x.content) {
        if (c?.type === "text" && c.text) done.push({ type: "text", text: c.text });
        else if (c?.type === "tool_use") done.push({ type: "tool_use", id: c.id, name: c.name, input: c.input ?? {} });
      }
    }
    const m = x?.type === "message_start" ? x.message : x;
    const uu = m?.usage;
    if (uu && typeof uu === "object") {
      seen = true;
      const set = (k: keyof Usage, v: unknown) => typeof v === "number" && ((u as any)[k] = v);
      set("input", uu.input_tokens);
      set("cacheRead", uu.cache_read_input_tokens);
      set("cacheWrite", uu.cache_creation_input_tokens);
      set("output", uu.output_tokens);
    }
    const stop = x?.delta?.stop_reason ?? (x?.type === "message_start" ? undefined : x?.stop_reason);
    if (typeof stop === "string") u.stop = stop;
  };
  const dec = new StringDecoder("utf8");
  let buf = "";
  const sse = contentType.includes("event-stream");
  const text = (s: string) => {
    buf += s;
    if (!sse) return void (buf = buf.length > 8_000_000 ? "" : buf);
    let at: number;
    while ((at = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, at).replace(/\r$/, "");
      buf = buf.slice(at + 1);
      if (line.startsWith("data:"))
        try {
          take(JSON.parse(line.slice(5)));
        } catch {}
    }
  };
  const z = encoding === "gzip" ? createGunzip() : encoding === "br" ? createBrotliDecompress() : encoding === "deflate" ? createInflate() : undefined;
  z?.on("data", (c: Buffer) => text(dec.write(c)));
  z?.on("error", () => {});
  return {
    content: (): any[] => {
      for (const i of [...blocks.keys()]) closeBlock(i);
      return done;
    },
    write: (c: Buffer) => (z ? z.write(c) : text(dec.write(c))),
    end: async (): Promise<Usage | undefined> => {
      if (z) await new Promise<void>((ok) => (z.once("end", ok), z.once("error", ok), z.end()));
      else text(dec.end() + (sse ? "\n" : ""));
      if (!sse && contentType.includes("json"))
        try {
          take(JSON.parse(buf));
        } catch {}
      return seen ? { input: u.input ?? 0, cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0, output: u.output ?? 0, stop: u.stop } : undefined;
    },
  };
}

/** Test seam, not an option: `onPlan` runs inside planning, where a throw must end in the fallback. */
export const internals: { onPlan?: () => void } = {};

export interface ProxyOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  port?: number;
}
export interface Proxy {
  port: number;
  secret: string;
  url: string; // the base URL Claude Code is pointed at

  stats: Record<"append" | "context" | "begin" | "end" | "usage" | "upstream", number>;
  close(): Promise<void>;
}
type TurnCtx = { ok: true; ctx: CtxOk; bpt: number; window?: number; ignored?: string[] } | { ok: false; reason: string };
interface Plan {
  out: Buffer;
  mode: "pass" | "rewrite" | "fallback" | "unchanged";
  reason?: string;
  json?: any;
  sent?: any;
  repo?: string;
  turn?: string; // key of the user turn this call belongs to
  shape?: string; // placement of the body in `out`
  persist?: { messages: any[]; head: number; session: string }; // what the turn's last call stores when it ends
  alts?: { shape: string; out: Buffer; sent?: any }[]; // what to send, in turn, when the API answers 400 invalid_request_error
  sentBytes: number;
  reach: boolean; // the daemon answered, so usage and begin/end are worth posting
}
interface UpErr {
  type: string;
  message: string;
  text: string; // the decoded body, for the recorder
  json?: unknown;
}
/** Never throws: an error body that is not JSON still has its text. */
function upError(buf: Buffer, encoding: string): UpErr {
  let raw = buf;
  try {
    raw = encoding === "gzip" ? gunzipSync(buf) : encoding === "br" ? brotliDecompressSync(buf) : encoding === "deflate" ? inflateSync(buf) : buf;
  } catch {}
  const text = raw.toString("utf8");
  try {
    const json = JSON.parse(text);
    const e = json?.error;
    return { type: String(e?.type ?? "unknown"), message: String(e?.message ?? ""), text, json };
  } catch {
    return { type: "unknown", message: text.slice(0, 300), text };
  }
}
class DaemonError extends Error {
  kind: "unreachable" | "timeout" | "error" | "protocol";
  constructor(kind: DaemonError["kind"]) {
    super(kind);
    this.kind = kind;
  }
}

export async function startProxy(opts: ProxyOptions = {}): Promise<Proxy> {
  const env = opts.env ?? process.env;
  refuseLegacyEnv(env);
  const home = opts.home ?? homeOf(env);
  const wantPort = opts.port ?? (env.PYGMY_PROXY_PORT !== undefined && env.PYGMY_PROXY_PORT !== "" ? Number(env.PYGMY_PROXY_PORT) : DEFAULT_PROXY_PORT);
  if (!Number.isInteger(wantPort) || wantPort < 0 || wantPort > 65535) throw new Error(`PYGMY_PROXY_PORT is not a valid port: ${env.PYGMY_PROXY_PORT}`);
  const base = new URL(env.PYGMY_PROXY_UPSTREAM?.trim() || "https://api.anthropic.com");
  const basePath = base.pathname.replace(/\/+$/, "");
  const rewriteMode = env.PYGMY_PROXY_MODE?.trim() !== "pass";
  const recordFile = env.PYGMY_PROXY_RECORD?.trim() || undefined;
  const num = (v: string | undefined, d: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  const placement = (env.PYGMY_PROXY_SYSTEM_PLACEMENT?.trim() || "system-first") as Placement;
  if (placement !== "system-first" && placement !== "before-turn" && placement !== "after-turn") throw new Error(`PYGMY_PROXY_SYSTEM_PLACEMENT must be system-first, before-turn or after-turn: ${env.PYGMY_PROXY_SYSTEM_PLACEMENT}`);
  const mergeSystem = !["0", "false", "no", "off"].includes((env.PYGMY_PROXY_MERGE_SYSTEM ?? "1").trim().toLowerCase());
  const fixedWindow = env.PYGMY_PROXY_WINDOW?.trim() ? num(env.PYGMY_PROXY_WINDOW, 200_000) : undefined;
  const winOf = (req: IncomingMessage, body: any) => fixedWindow ?? windowOf(body?.model, req.headers["anthropic-beta"]);
  const planMs = num(env.PYGMY_PROXY_PLAN_MS, 3000);
  const timeoutMs = num(env.PYGMY_PROXY_TIMEOUT_MS, 2000);
  const envRepo = env.PYGMY_REPO?.trim();
  const stats: Proxy["stats"] = { append: 0, context: 0, begin: 0, end: 0, usage: 0, upstream: 0 };
  const turns = new Map<string, Promise<TurnCtx>>();
  const begun = new Set<string>(); // turns with a /begin not yet answered by an /end
  const sentKeys = new Map<string, Set<string>>();
  // The session id names the conversation for the daemon's per-session turn state and the turn cache; it never seeds the keys.
  const sessionKey = (body: any): string => sessionOf(body) ?? createHash("sha1").update(firstUserText(body)).digest("hex").slice(0, 16);
  const bptOf = new Map<string, number>();
  const ignoredLogged = new Map<string, string>();
  const chains = new Map<string, Promise<unknown>>();
  const forced = new Set<string>(); // repos on after-turn for this process: the first shape was refused twice in a row
  const refused = new Map<string, number>();
  let lastCred = "";
  let helloed = ""; // the daemon (pid and token) whose protocol was checked
  let lastProtocolLog = "";
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
  if (recordFile && fs.existsSync(recordFile)) fs.chmodSync(recordFile, 0o600);
  // One secret per install, kept across restarts so the URL in the user's shell stays valid.
  const secretFile = join(home, "proxy-secret");
  let secret = "";
  try {
    secret = fs.readFileSync(secretFile, "utf8").trim();
  } catch {}
  if (!/^[0-9a-f]{32}$/.test(secret)) {
    secret = randomBytes(16).toString("hex");
    fs.writeFileSync(secretFile, secret + "\n", { mode: 0o600 });
  }
  fs.chmodSync(secretFile, 0o600);
  const secretBuf = Buffer.from(secret);
  let port = 0;

  const logLine = (o: Record<string, unknown>) => {
    try {
      const f = join(home, "proxy.log");
      if (fs.existsSync(f) && fs.statSync(f).size > LOG_CAP) return;
      fs.appendFileSync(f, JSON.stringify({ at: new Date().toISOString(), ...o }) + "\n", { mode: 0o600 }); // reasons and sizes only, never request content
    } catch {}
  };

  logLine({ event: "start", mode: rewriteMode ? "rewrite" : "pass", placement, mergeSystem, window: fixedWindow ?? "by-model", planMs });
  if (envRepo) logLine({ event: "warn", message: "PYGMY_REPO on the proxy pins every session to one chat; leave it unset to detect the repo per request" });

  // Over the daemon's Unix socket in our own 0700 home: a port named in a file could belong to anyone.
  async function dcall(path: string, body: unknown, deadline?: number): Promise<any> {
    const info = readDaemonFile(home);
    if (!info) throw new DaemonError("unreachable");
    const ms = deadline === undefined ? timeoutMs : Math.min(timeoutMs, deadline - Date.now());
    if (ms <= 0) throw new DaemonError("deadline");
    let r: { status: number; json: any };
    try {
      const id = `${info.pid}:${info.token}`;
      if (helloed !== id) {
        const h = await ucall(daemonSock(home), "GET", "/v1/hello", info.token, undefined, ms);
        const bad = helloCheck(h.status === 200 ? h.json : undefined);
        if (bad) {
          if (bad !== lastProtocolLog) logLine({ event: "protocol", message: bad });
          lastProtocolLog = bad;
          throw new DaemonError("protocol");
        }
        helloed = id;
      }
      r = await ucall(daemonSock(home), "POST", path, info.token, body, ms);
    } catch (e: any) {
      if (e instanceof DaemonError) throw e;
      throw new DaemonError(e instanceof IpcError && e.kind === "timeout" ? (ms < timeoutMs ? "deadline" : "timeout") : "unreachable");
    }
    if (r.status !== 200) throw new DaemonError("error");
    return r.json;
  }
  // begin, usage and end of one repo stay in order; a new turn waits for the last end so its flags are not reset first
  const post = (repo: string, stat: keyof Proxy["stats"], path: string, body: unknown) => {
    stats[stat]++;
    const p = (chains.get(repo) ?? Promise.resolve()).then(() => dcall(path, body)).catch(() => {});
    chains.set(repo, p);
  };

  /** Appends the items the daemon has not seen from this proxy; a failed chunk throws and its keys stay unsent. */
  async function appendFresh(repo: string, items: ReturnType<typeof toItems>, deadline?: number): Promise<void> {
    const keys = sentKeys.get(repo) ?? sentKeys.set(repo, new Set()).get(repo)!;
    const fresh = items.filter((i) => !keys.has(i.key));
    for (let k = 0; k < fresh.length; ) {
      let size = 0;
      let e = k;
      while (e < fresh.length && (e === k || size + Buffer.byteLength(fresh[e].text) + 200 <= APPEND_BYTES)) size += Buffer.byteLength(fresh[e++].text) + 200; // a lone item over the cap still goes alone
      const part = fresh.slice(k, e);
      k = e;
      stats.append++;
      await dcall("/v1/append", { repo, agent: AGENT, items: part.map(({ kind, text, key }) => ({ kind, text, key })) }, deadline);
      for (const i of part) keys.add(i.key);
    }
  }

  async function buildTurn(repo: string, body: any, head: number, items: ReturnType<typeof toItems>, headers: IncomingMessage["headers"], window: number, deadline: number, session: string, turnKey: string): Promise<TurnCtx> {
    await chains.get(repo);
    try {
      const d = readDaemonFile(home);
      // a restarted daemon has forgotten the credentials: the key includes which daemon holds them
      const cred = JSON.stringify([d?.pid, d?.token, ...CRED.map((k) => headers[k] ?? null)]);
      if (cred !== lastCred) {
        // before the append: the append may start a leaf that needs these credentials
        const h = Object.fromEntries(CRED.flatMap((k) => (typeof headers[k] === "string" ? [[k, headers[k] as string]] : [])));
        stats.upstream++;
        await dcall("/v1/upstream", { headers: h }, deadline);
        lastCred = cred;
      }
      try {
        await appendFresh(repo, items, deadline);
      } catch (e: any) {
        return { ok: false, reason: e?.kind === "deadline" ? "plan-deadline" : e instanceof DaemonError && e.kind === "unreachable" ? "daemon-unreachable" : e?.kind === "protocol" ? "daemon-protocol" : `append-${e?.kind ?? "error"}` };
      }
      const pre = prelude(body.messages, head);
      const fixedBytes = bytes(body.system) + bytes(ZOOM_NOTE) + bytes(body.tools) + bytes(pre.reminders) + bytes(pre.systems) + bytes(body.messages.slice(head));
      stats.context++;
      let c: any;
      try {
        c = await dcall("/v1/context", { repo, agent: AGENT, window, maxOutput: body.max_tokens, fixedBytes, turnBytes: 0, deadline, session, turn: createHash("sha1").update(turnKey).digest("hex") }, deadline);
      } catch (e: any) {
        return { ok: false, reason: e?.kind === "deadline" ? "plan-deadline" : e?.kind === "protocol" ? "daemon-protocol" : `context-${e?.kind ?? "error"}` };
      }
      if (c?.fits === false && c.reason === "deadline") return { ok: false, reason: "plan-deadline" };
      if (c?.fits === false) return { ok: false, reason: `context-unfit:${/^[a-z]{1,12}$/.test(c.reason) ? c.reason : "unknown"}` };
      const okBlocks = c?.fits === true && Array.isArray(c.blocks) && c.blocks.length > 0 && c.blocks.every((b: unknown) => typeof b === "string");
      if (!okBlocks || !Number.isInteger(c.viewClose) || !Number.isInteger(c.tailAt) || c.viewClose < 0 || c.viewClose >= c.blocks.length || c.tailAt >= c.blocks.length) return { ok: false, reason: "context-invalid" };
      const bpt = typeof c.budget?.bytesPerToken === "number" ? c.budget.bytesPerToken : 3;
      bptOf.set(repo, bpt);
      return { ok: true, ctx: { blocks: c.blocks, viewClose: c.viewClose, tailAt: c.tailAt, ...(typeof c.prompt === "string" && c.prompt && { prompt: c.prompt }) }, bpt, ...(Array.isArray(c.ignored) && c.ignored.length > 0 && { ignored: c.ignored.filter((x: unknown) => typeof x === "string").slice(0, 16) }), ...(Number.isFinite(c.window) && c.window > 0 && { window: c.window }) };
    } catch (e: any) {
      return { ok: false, reason: e?.kind === "deadline" ? "plan-deadline" : e instanceof DaemonError && e.kind === "unreachable" ? "daemon-unreachable" : e?.kind === "protocol" ? "daemon-protocol" : "daemon-error" };
    }
  }

  async function plan(req: IncomingMessage, raw: Buffer): Promise<Plan> {
    const same = (reason: string, extra: Partial<Plan> = {}): Plan => ({ out: raw, mode: rewriteMode ? "unchanged" : "pass", reason, sentBytes: raw.length, reach: false, ...extra });
    let body: any;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      return same("bad-json");
    }
    if (!rewriteMode) return { out: raw, mode: "pass", json: body, sentBytes: raw.length, reach: false };
    const keep = (reason: string, log = true, extra: Partial<Plan> = {}) => (log && logLine({ event: "unchanged", reason }), same(reason, { json: body, ...extra }));
    const skip = gateOf(body);
    if (skip) return keep(skip.reason, skip.log);
    internals.onPlan?.();
    const modelWindow = winOf(req, body);
    let window = modelWindow;
    const deadline = Date.now() + planMs;
    const hdr = req.headers["x-pygmy-repo"];
    const found = detectRepo({ env: envRepo, header: typeof hdr === "string" ? hdr : undefined, system: systemTexts(body) });
    let isDir = false;
    try {
      isDir = !!found && !!fs.statSync(found.repo, { throwIfNoEntry: false })?.isDirectory();
    } catch (e: any) {
      if (!["ENOENT", "ENOTDIR", "EACCES", "ELOOP", "ENAMETOOLONG"].includes(e?.code)) throw e; // only a path that cannot be a repo is "no repo"
    }
    if (!found || !isDir) return keep("no-repo");
    const repo = found.repo;
    const T = turnStart(body.messages);
    if (T < 0) return keep("no-turn");
    const head = headOf(body.messages, T);
    const session = sessionKey(body);
    const seed = chainSeed(body.messages);
    const upto = toItems(body.messages.slice(0, T + 1), seed ?? "");
    if (!upto.some((i) => i.msg === T)) return keep("no-turn");
    adopt(repo, session, seed === undefined ? [] : upto);
    const items = seed === undefined ? [] : upto.filter((i) => i.msg < head); // the turn's own messages are logged by the next turn; nothing before the first answer exists
    const tkey = `${repo}\0${session}\0${turnId(body.messages, T)}`;
    const persist = { messages: body.messages, head, session };
    let p = turns.get(tkey);
    if (!p) {
      p = buildTurn(repo, body, head, items, req.headers, window, deadline, session, tkey);
      turns.set(tkey, p);
      for (const k of turns.keys()) if (turns.size > 32) turns.delete(k);
    }
    let timer: NodeJS.Timeout | undefined;
    const t = await Promise.race([p, new Promise<TurnCtx>((ok) => (timer = setTimeout(() => ok({ ok: false, reason: "plan-deadline" }), Math.max(0, deadline - Date.now()))))]);
    clearTimeout(timer);
    if (!t.ok && t.reason === "plan-deadline") turns.delete(tkey); // transient: the next call of the turn tries again
    const bpt = bptOf.get(repo) ?? 3;
    let reason: string | undefined;
    let reach = true;
    if (t.ok) {
      const use: Placement = forced.has(repo) ? "after-turn" : placement;
      const rw = buildRewrite(body, t.ctx, T, use, { mergeSystem });
      window = t.window ?? window; // the window the daemon budgeted with: the model's, lowered by the profile, raised only by a flag or env
      if (t.ignored && ignoredLogged.get(repo) !== t.ignored.join("\0")) {
        ignoredLogged.set(repo, t.ignored.join("\0"));
        logLine({ event: "ignored-repo-setting", repo, keys: t.ignored });
      }
      // the loop's raw messages grow after the context was budgeted
      if (turnBudget({ window, maxTokens: body.max_tokens, fixedBytes: rw.sentBytes, bytesPerToken: t.bpt }).raw >= 0) {
        const alts: NonNullable<Plan["alts"]> = [];
        if (use !== "after-turn") {
          const a = buildRewrite(body, t.ctx, T, "after-turn", { mergeSystem });
          alts.push({ shape: "after-turn", out: Buffer.from(JSON.stringify(a.body)), sent: a.body });
        }
        const fa = buildFallback(body, { window: Math.min(window, modelWindow), maxOutput: body.max_tokens, bytesPerToken: t.bpt, mergeSystem });
        if (fa) {
          const all = fa.body.messages.length === body.messages.length;
          alts.push({ shape: "fallback", out: all ? raw : Buffer.from(JSON.stringify(fa.body)), sent: all ? undefined : fa.body });
        }
        if (rw.systemCompacted) logLine({ event: "system-compacted", repo, before: rw.systemCompacted.before, after: rw.systemCompacted.after });
        logLine({ event: "rewrite", repo, placement: use, messages: rw.body.messages.length, of: body.messages.length, sentBytes: rw.sentBytes, rawBytes: raw.length });
        return { out: Buffer.from(JSON.stringify(rw.body)), mode: "rewrite", shape: use, alts, persist, json: body, sent: rw.body, repo, turn: tkey, sentBytes: rw.sentBytes, reach };
      }
      reason = "window";
    } else {
      reason = t.reason;
      reach = !reason.startsWith("daemon-unreachable") && reason !== "daemon-protocol";
    }
    const fb = buildFallback(body, { window, maxOutput: body.max_tokens, bytesPerToken: bpt, mergeSystem });
    if (!fb) {
      logLine({ event: "over-window-passthrough", repo, cause: reason, estimatedBytes: raw.length, window });
      logLine({ event: "fallback", reason: `${reason}+no-fit`, repo, mode: "unchanged" });
      return { ...same(`${reason}+no-fit`, { json: body, repo, turn: tkey, persist }), reach };
    }
    logLine({ event: "fallback", reason, repo, mode: "fallback", messages: fb.body.messages.length, of: body.messages.length });
    const all = fb.body.messages.length === body.messages.length;
    return { out: all ? raw : Buffer.from(JSON.stringify(fb.body)), mode: "fallback", reason, persist, turn: tkey, json: body, sent: all ? undefined : fb.body, repo, sentBytes: fb.sentBytes, reach };
  }

  function record(path: string, pl: Plan, status: number, usage: Usage | undefined, error?: UpErr) {
    if (!recordFile) return;
    try {
      const line = JSON.stringify({ at: new Date().toISOString(), path, mode: pl.mode, ...(pl.reason && { reason: pl.reason }), status, ...(pl.shape && { shape: pl.shape }), usage, ...(error && { error: { type: error.type, status, body: error.json !== undefined && error.text.length <= 4096 ? error.json : { raw: error.text.slice(0, 4096) } } }), body: pl.json ?? null, ...(pl.sent && { sent: pl.sent }) }) + "\n";
      fs.appendFileSync(recordFile, line, { mode: 0o600 });
    } catch {}
  }

  // User messages stored for a session that ended before any answer, under a seed from its session id: repo\0session -> their items.
  const pending = new Map<string, ReturnType<typeof toItems>>();
  /** The session got its first answer: the pending items are in the chat already, so their real keys count as sent (until this proxy restarts). */
  function adopt(repo: string, session: string, items: ReturnType<typeof toItems>) {
    const pk = `${repo}\0${session}`;
    const pend = pending.get(pk);
    if (!pend) return;
    pending.delete(pk);
    const keys = sentKeys.get(repo) ?? sentKeys.set(repo, new Set()).get(repo)!;
    pend.forEach((x, j) => {
      if (items[j] && items[j].kind === x.kind && items[j].text === x.text) keys.add(items[j].key);
    });
  }

  /** The turn ended: its messages and the answer (if any) are stored now, with the keys the next request's resend will have. No answer anywhere: the user messages go under a seed of the session. */
  function persistTurn(repo: string, p: NonNullable<Plan["persist"]>, content: any[]) {
    const msgs = content.length ? [...p.messages, { role: "assistant", content }] : p.messages;
    const seed = chainSeed(msgs);
    let items: ReturnType<typeof toItems>;
    if (seed === undefined) {
      const all = toItems(msgs, `pending:${p.session}`);
      pending.set(`${repo}\0${p.session}`, all);
      for (const k of pending.keys()) if (pending.size > 64) pending.delete(k);
      items = all;
    } else {
      const all = toItems(msgs, seed);
      adopt(repo, p.session, all);
      items = all.filter((i) => i.msg >= p.head);
    }
    if (items.length === 0) return;
    stats.append++;
    const run = (chains.get(repo) ?? Promise.resolve()).then(() => appendFresh(repo, items)).catch(() => {});
    chains.set(repo, run);
  }

  function finish(pathname: string, pl: Plan | undefined, status: number, usage: Usage | undefined, aborted: boolean, index = 0, error?: UpErr, content: any[] = []) {
    if (!pl) return;
    const alt = index > 0 ? pl.alts?.[index - 1] : undefined;
    if (alt) pl = { ...pl, shape: alt.shape, out: alt.out, sent: alt.sent, mode: alt.shape === "fallback" ? "fallback" : pl.mode, sentBytes: alt.out.length };
    record(pathname, pl, status, usage, error);
    if (!pl.repo || !pl.reach) return;
    const repo = pl.repo;
    const ended = aborted || status !== 200 || (!!usage?.stop && usage.stop !== "tool_use");
    if (ended && pl.persist) persistTurn(repo, pl.persist, !aborted && status === 200 ? content : []);
    if (usage && !aborted) post(repo, "usage", "/v1/usage", { repo, agent: AGENT, session: pl.persist?.session, input: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, output: usage.output, sentBytes: pl.sentBytes });
    if (pl.turn && begun.has(pl.turn) && (aborted || status !== 200 || usage?.stop !== "tool_use")) {
      begun.delete(pl.turn);
      post(repo, "end", "/v1/end", { repo, agent: AGENT, session: pl.persist?.session });
    }
  }

  const forbid = (req: IncomingMessage, res: ServerResponse, reason: string) => {
    logLine({ event: "rejected", reason });
    req.resume();
    res.writeHead(403, { "content-type": "application/json", connection: "close" });
    res.end('{"error":"forbidden"}');
  };

  /** A planning failure still sends a body that fits the window; only a body that cannot be cut goes unchanged. */
  function errorPlan(req: IncomingMessage, raw: Buffer): Plan {
    const same = (): Plan => ({ out: raw, mode: "unchanged", reason: "proxy-error", sentBytes: raw.length, reach: false });
    try {
      const body = JSON.parse(raw.toString("utf8"));
      const fb = gateOf(body) ? undefined : buildFallback(body, { window: winOf(req, body), maxOutput: body.max_tokens, bytesPerToken: 3, mergeSystem });
      if (!fb) {
        logLine({ event: "unchanged", reason: "proxy-error" });
        return same();
      }
      logLine({ event: "fallback", reason: "proxy-error", mode: "fallback", messages: fb.body.messages.length, of: body.messages.length });
      const all = fb.body.messages.length === body.messages.length;
      return { out: all ? raw : Buffer.from(JSON.stringify(fb.body)), mode: "fallback", reason: "proxy-error", json: body, sent: all ? undefined : fb.body, sentBytes: fb.sentBytes, reach: false };
    } catch {
      logLine({ event: "unchanged", reason: "proxy-error" });
      return same();
    }
  }

  const server = createServer(async (req, res) => {
    // Any local program and any web page can reach 127.0.0.1: only a client that knows the secret path, with our own Host, no Origin and JSON, gets through.
    if (!["127.0.0.1", "localhost"].some((h) => req.headers.host === `${h}:${port}`)) return forbid(req, res, "host");
    if (req.headers.origin !== undefined) return forbid(req, res, "origin");
    const isHealth = req.method === "GET" && (req.url ?? "").split("?")[0] === "/__pygmy/health";
    if (!isHealth) {
      const m = /^\/u\/([^/?]*)(\/[^]*)?$/.exec(req.url ?? "");
      const seg = Buffer.from(m?.[1] ?? "");
      if (!m || seg.length !== secretBuf.length || !timingSafeEqual(seg, secretBuf)) return forbid(req, res, "prefix");
      req.url = m[2] ?? "/";
      if (req.method === "POST" && !/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) return forbid(req, res, "content-type");
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (isHealth) {
      // a challenge only this install can answer: the CLI checks it before it trusts the port
      const nonce = url.searchParams.get("nonce");
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ ok: true, pid: process.pid, ...(nonce && nonce.length <= 200 && { proof: createHmac("sha256", secret).update(nonce).digest("hex") }) }));
    }
    const chunks: Buffer[] = [];
    let n = 0;
    try {
      for await (const c of req) {
        n += c.length;
        if (n > MAX_REQ) throw new Error("too large");
        chunks.push(c);
      }
    } catch {
      res.writeHead(413, { "content-type": "application/json" });
      return void res.end('{"error":"request too large"}');
    }
    const raw = Buffer.concat(chunks);
    const isMessages = req.method === "POST" && url.pathname === "/v1/messages";
    let pl: Plan | undefined;
    if (isMessages) {
      try {
        pl = await plan(req, raw);
      } catch {
        pl = errorPlan(req, raw);
      }
      if (pl.repo && pl.turn && pl.mode === "rewrite" && !begun.has(pl.turn)) {
        begun.add(pl.turn);
        for (const k of begun) if (begun.size > 32) begun.delete(k);
        post(pl.repo, "begin", "/v1/begin", { repo: pl.repo, agent: AGENT, session: pl.persist?.session });
      }
    }
    const cands = [{ body: pl?.out ?? raw }, ...(pl?.mode === "rewrite" ? (pl.alts ?? []).map((a) => ({ body: a.out })) : [])];
    const verdict = (index: number, firstRefused: boolean, status: number) => {
      const repo = pl?.repo;
      if (!repo || pl?.mode !== "rewrite" || pl.shape === "after-turn" || status >= 400) return;
      if (index === 0) return void refused.delete(repo);
      if (!firstRefused) return;
      refused.set(repo, (refused.get(repo) ?? 0) + 1);
      if ((refused.get(repo) ?? 0) >= 2 && !forced.has(repo)) {
        forced.add(repo);
        logLine({ event: "placement-switch", repo, placement: "after-turn" });
      }
    };
    forward(req, res, url, cands, isMessages, verdict, (status, usage, aborted, index, error, content) => finish(url.pathname, pl, status, usage, aborted, index, error, content), (index, status) => pl?.alts?.[index - 1] && logLine({ event: "retry", repo: pl.repo, shape: pl.alts[index - 1].shape, after: status }));
  });

  function forward(req: IncomingMessage, res: ServerResponse, url: URL, cands: { body: Buffer }[], watch: boolean, verdict: (index: number, firstRefused: boolean, status: number) => void, done: (status: number, usage: Usage | undefined, aborted: boolean, index: number, error: UpErr | undefined, content: any[]) => void, retried: (index: number, status: number) => void) {
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && k !== "host" && k !== "content-length" && k !== "x-pygmy-repo" && !HOP.has(k)) headers[k] = v;
    const doRequest = base.protocol === "https:" ? httpsRequest : httpRequest;
    let status = 0;
    let sink: ReturnType<typeof usageSink> | undefined;
    let finished = false;
    let closed = false;
    let index = 0;
    let firstRefused = false;
    let error: UpErr | undefined;
    let up: ReturnType<typeof httpRequest> | undefined;
    const end = async (aborted: boolean) => {
      if (finished) return;
      finished = true;
      const usage = await sink?.end();
      done(status, usage, aborted, index, error, sink?.content() ?? []);
    };
    const attempt = (i: number) => {
      index = i;
      const body = cands[i].body;
      const h = { ...headers };
      if (body.length > 0 || ["POST", "PUT", "PATCH"].includes(req.method ?? "")) h["content-length"] = String(body.length);
      up = doRequest({ protocol: base.protocol, hostname: base.hostname, port: base.port || undefined, method: req.method, path: basePath + (req.url ?? "/"), headers: h }, (ur) => {
        status = ur.statusCode ?? 502;
        const out: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(ur.headers)) if (v !== undefined && !HOP.has(k)) out[k] = v;
        if (watch && status >= 400) {
          // errors are small: read them whole, to record and log them, and to retry a refused shape before Claude Code sees anything
          const chunks: Buffer[] = [];
          ur.on("data", (c: Buffer) => chunks.push(c));
          ur.on("error", () => res.destroy());
          ur.on("end", () => {
            const buf = Buffer.concat(chunks);
            error = upError(buf, String(ur.headers["content-encoding"] ?? "").toLowerCase());
            logLine({ event: "upstream_error", status, errorType: error.type, message: error.message.slice(0, 300), shape: i === 0 ? undefined : "retry", attempt: i });
            if (status === 400 && error.type === "invalid_request_error" && i < cands.length - 1 && !closed) {
              // too long is not a refused shape: only the window-bounded last alternative can help
              const tooLong = TOO_LONG.test(error.message);
              if (i === 0 && !tooLong) firstRefused = true;
              const next = tooLong ? cands.length - 1 : i + 1;
              retried(next, status);
              return attempt(next);
            }
            res.writeHead(status, ur.statusMessage, out);
            res.end(buf);
          });
          return;
        }
        verdict(i, firstRefused, status);
        res.writeHead(status, ur.statusMessage, out);
        if (watch) {
          sink = usageSink(String(ur.headers["content-type"] ?? ""), String(ur.headers["content-encoding"] ?? "").toLowerCase());
          ur.on("data", (c: Buffer) => sink!.write(c));
        }
        ur.pipe(res);
        ur.on("error", () => res.destroy());
      });
      up.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end('{"error":"upstream unreachable"}');
        } else res.destroy();
      });
      up.end(body);
    };
    res.on("close", () => {
      closed = true;
      const aborted = !res.writableFinished;
      if (aborted) up?.destroy();
      void end(aborted);
    });
    attempt(0);
  }

  await new Promise<void>((ok, bad) => {
    server.once("error", (e: any) => bad(new Error(e.code === "EADDRINUSE" ? `port ${wantPort} is in use; set PYGMY_PROXY_PORT` : String(e.message))));
    server.listen(wantPort, "127.0.0.1", ok);
  });
  port = (server.address() as AddressInfo).port;
  const pf = join(home, "proxy.json");
  fs.writeFileSync(pf, JSON.stringify({ pid: process.pid, port, secret }), { mode: 0o600 });
  fs.chmodSync(pf, 0o600);
  return {
    port,
    secret,
    url: `http://127.0.0.1:${port}/u/${secret}`,
    stats,
    close: async () => {
      await new Promise<void>((ok) => (server.close(() => ok()), server.closeAllConnections()));
      try {
        if (JSON.parse(fs.readFileSync(pf, "utf8")).pid === process.pid) fs.rmSync(pf, { force: true });
      } catch {}
    },
  };
}

const isMain = (() => {
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) {
  const crash = (kind: string, e: unknown) => {
    console.error(`pygmy proxy: ${kind}: ${(e as any)?.name ?? "error"} ${(e as any)?.code ?? ""}`.trim());
    try {
      fs.appendFileSync(join(homeOf(process.env), "proxy.log"), JSON.stringify({ at: new Date().toISOString(), event: "crash", kind, name: (e as any)?.name, code: (e as any)?.code }) + "\n", { mode: 0o600 }); // no message: it can quote a request
    } catch {}
  };
  process.on("unhandledRejection", (e) => crash("unhandledRejection", e));
  process.on("uncaughtException", (e) => crash("uncaughtException", e));
  startProxy().then(
    (p) => {
      console.error(`pygmy proxy: pid ${process.pid}, port ${p.port}`);
      const stop = () => void p.close().finally(() => process.exit(0));
      process.on("SIGTERM", stop);
      process.on("SIGINT", stop);
    },
    (e) => {
      console.error(`pygmy proxy: ${e.message}`);
      process.exit(1);
    },
  );
}
