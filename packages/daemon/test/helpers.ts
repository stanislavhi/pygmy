import { after } from "node:test";
import { Agent, request as httpRequest } from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { startDaemon, type Daemon, type DaemonOptions } from "../src/daemon.ts";
import type { Llm } from "../src/llm.ts";

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await Promise.resolve(c()).catch(() => {});
});

export const mkdir = (prefix = "pygmy-t-"): string => {
  const d = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), prefix)));
  cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

export const fakeLlm = (calls: { job?: string; system: string; messages: any[] }[] = [], reply = "sum"): Llm => async (system, messages, _s, opts) => {
  calls.push({ job: opts?.job, system, messages });
  return { content: [{ type: "text", text: reply }], stopReason: "stop", usage: {} };
};

export interface Rig {
  d: Daemon;
  home: string;
  repo: string;
  call: (method: "GET" | "POST", path: string, body?: unknown, token?: string | null) => Promise<{ status: number; body: any }>;
  post: (path: string, body: unknown) => Promise<any>;
  append: (agent: string, items: { kind: string; text: string; key?: string }[], repo?: string) => Promise<any>;
  stop: () => Promise<void>;
}

/** One request over a daemon socket, with or without a token, any body text. */
const keep = new Agent({ keepAlive: true });
const rawCall1 = (sock: string, method: string, path: string, token: string | null, body?: unknown, rawBody?: string): Promise<{ status: number; body: any }> =>
  new Promise((ok, bad) => {
    const payload = rawBody ?? (body === undefined ? undefined : JSON.stringify(body));
    let got = false;
    const req = httpRequest({ agent: keep, socketPath: sock, method, path, headers: { host: "pygmy", ...(token !== null && { authorization: `Bearer ${token}` }), ...(payload !== undefined && { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }) } }, (res) => {
      got = true;
      const c: Buffer[] = [];
      res.on("data", (d) => c.push(d));
      res.on("end", () => ok({ status: res.statusCode!, body: JSON.parse(Buffer.concat(c).toString("utf8") || "{}") }));
    });
    req.on("error", (e) => setTimeout(() => got || bad(e), 50)); // the daemon may answer 401 and close before the body is written
    req.end(payload);
  });

export const rawCall: typeof rawCall1 = (sock, method, path, token, body, rawBody) => rawCall1(sock, method, path, token, body, rawBody).catch((e) => (e?.code === "EPIPE" || e?.code === "ECONNRESET" ? rawCall1(sock, method, path, token, body, rawBody) : Promise.reject(e))); // a pooled socket of a restarted daemon

export async function boot(over: DaemonOptions & { home?: string; repo?: string } = {}): Promise<Rig> {
  const home = over.home ?? mkdir("pygmy-home-");
  const repo = over.repo ?? mkdir("pygmy-repo-");
  const d = await startDaemon({ home, env: { PYGMY_HOME: home }, llm: null, now: () => Date.UTC(2026, 0, 2, 3, 4), ...over });
  const call: Rig["call"] = async (method, path, body, token = d.token) => {
    return rawCall(d.sock, method, path, token, body);
  };
  const post = async (path: string, body: unknown) => {
    const r = await call("POST", path, body);
    if (r.status !== 200) throw new Error(`${path} -> ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const stop = () => d.close();
  cleanups.push(stop);
  return { d, home, repo, call, post, stop, append: (agent, items, r = repo) => post("/v1/append", { repo: r, agent, items }) };
}

export const msgs = (n: number, from = 0, size = 60) => Array.from({ length: n }, (_, i) => ({ kind: "user", text: `m${from + i} ${"x".repeat(size)}` }));

export async function until(f: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const settled = (h: { tree: { pendingLeaves(): number; pendingMerges(): number; busyCount(): number } }) =>
  until(() => h.tree.pendingLeaves() === 0 && h.tree.pendingMerges() === 0 && h.tree.busyCount() === 0);

export const ctxReq = (over: Record<string, unknown> = {}) => ({ agent: "cc", window: 1_000_000, maxOutput: 8000, fixedBytes: 20_000, turnBytes: 0, ...over });

/** pi-unii's history-search command as a `historySearch` template, read from its prompt ("use `<cmd>` via bash."). */
export async function piUniiSearch(pi: string): Promise<string> {
  const pp = await import(join(pi, "core", "prompt.ts"));
  const m = /use `([^`]+)` via bash\./.exec(pp.UNII_PROMPT);
  if (!m) throw new Error("pi-unii's prompt has no history-search line");
  return m[1].replace("<phrase>", "{q}");
}
