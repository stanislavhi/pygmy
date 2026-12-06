import * as fs from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after } from "node:test";
import { startProxy } from "../src/proxy.ts";
import { mkdir } from "./helpers.ts";

const fakes = new Map<string, ReturnType<typeof createServer>>();
const servers: ReturnType<typeof createServer>[] = [];
const proxies: { close(): Promise<void> }[] = [];
const secrets = new Map<number, string>(); // proxy port -> its path secret: every request path must lead with /u/<secret>
after(async () => {
  for (const p of proxies) await p.close().catch(() => {});
  for (const s of servers) (s.closeAllConnections(), s.close());
});

export const SECRET = "Bearer sk-ant-oat01-SECRET-TOKEN-xyz";
export const HEADERS = { authorization: SECRET, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20,claude-code-20250219", "x-app": "cli", "user-agent": "claude-cli/2.1.329", "content-type": "application/json" };

export const sse = (o: { input?: number; cacheRead?: number; cacheWrite?: number; output?: number; stop?: string; empty?: boolean } = {}): Buffer[] => {
  const ev = (name: string, d: unknown) => `event: ${name}\ndata: ${JSON.stringify(d)}\n\n`;
  const all =
    ev("message_start", { type: "message_start", message: { id: "msg_1", role: "assistant", usage: { input_tokens: o.input ?? 10, cache_read_input_tokens: o.cacheRead ?? 5, cache_creation_input_tokens: o.cacheWrite ?? 2, output_tokens: 1 } } }) +
    (o.empty ? "" : ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
    ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "héllo" } })) +
    ev("message_delta", { type: "message_delta", delta: { stop_reason: o.stop ?? "end_turn" }, usage: { output_tokens: o.output ?? 7 } }) +
    ev("message_stop", { type: "message_stop" });
  const b = Buffer.from(all);
  const out: Buffer[] = [];
  for (let i = 0; i < b.length; i += 37) out.push(b.subarray(i, i + 37)); // cuts lines and multibyte characters
  return out;
};

export interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  raw: Buffer;
  json?: any;
}
export async function fakeAnthropic(o: { stops?: string[]; hang?: boolean; reject?: (json: any, n: number) => string | undefined; errorBytes?: number; lateError?: boolean; flood?: number; empty?: boolean } = {}) {
  const flow = { written: 0, total: o.flood ?? 0 };
  let nReq = 0;
  const seen: Seen[] = [];
  const closed: string[] = [];
  let nMsg = 0;
  const s = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    let json: any;
    try {
      json = JSON.parse(raw.toString("utf8"));
    } catch {}
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, raw, json });
    res.on("close", () => closed.push(req.url!));
    if (req.url!.startsWith("/v1/messages") && !req.url!.includes("count_tokens")) {
      // the API's own rule, so a shape it would refuse fails every test that sends one
      const ms: any[] = Array.isArray(json?.messages) ? json.messages : [];
      const bad = ms.findIndex((m, i) => m?.role === "system" && i < ms.length - 1 && ms[i + 1]?.role !== "assistant");
      const why = bad >= 0 ? `messages.${bad}: role 'system' must precede an 'assistant' message or end the array` : o.reject?.(json, nReq++);
      if (why !== undefined) {
        res.writeHead(400, { "content-type": "application/json", "request-id": "req_x" });
        return void res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: why + (o.errorBytes ? " ".padEnd(o.errorBytes, "e") : "") } }));
      }
      if (json?.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-up": "1" });
        const parts = sse({ stop: o.stops?.[nMsg++], empty: o.empty });
        if (o.hang) return void res.write(parts[0]); // never ends: the client aborts
        if (o.flood) {
          // as much as the client lets through: stops at a full socket until it drains
          const chunk = Buffer.from(": " + "f".repeat(65_534) + "\n\n");
          while (flow.written < flow.total) {
            flow.written += chunk.length;
            if (!res.write(chunk)) await new Promise((ok) => res.once("drain", ok).once("close", ok));
            if (res.destroyed) return;
          }
        }
        for (const p of parts) res.write(p);
        if (o.lateError) res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "late" } })}\n\n`);
        return void res.end();
      }
      res.writeHead(200, { "content-type": "application/json", "x-up": "1" });
      return void res.end(JSON.stringify({ id: "m", content: [{ type: "text", text: "S" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 1, cache_creation_input_tokens: 2 } }));
    }
    res.writeHead(200, { "content-type": "application/json", "x-up": "1" });
    res.end(JSON.stringify({ path: req.url, method: req.method }));
  });
  servers.push(s);
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, seen, closed, flow, messages: () => seen.filter((x) => x.url === "/v1/messages" && x.json?.stream === true) };
}

export async function proxyOn(env: Record<string, string>, home = mkdir("pygmy-home-"), opts: Omit<Parameters<typeof startProxy>[0] & object, "env" | "home"> = {}) {
  const p = await startProxy({ env: { PYGMY_HOME: home, PYGMY_PROXY_PORT: "0", ...env }, ...opts });
  proxies.push(p);
  secrets.set(p.port, (p as any).secret);
  return Object.assign(p, { home });
}

export function send(port: number, o: { method?: string; path: string; headers?: Record<string, string>; body?: Buffer | string; onFirstChunk?: (abort: () => void) => void; bare?: boolean }): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((ok, bad) => {
    const secret = secrets.get(port);
    const path = secret && !o.bare && !o.path.startsWith("/__pygmy/") ? `/u/${secret}${o.path}` : o.path;
    const req = request({ host: "127.0.0.1", port, method: o.method ?? "POST", path, headers: o.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => {
        chunks.push(c);
        o.onFirstChunk?.(() => req.destroy());
        o.onFirstChunk = undefined;
      });
      res.on("end", () => ok({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", bad);
    });
    req.on("error", bad);
    req.end(o.body);
  });
}
export const ccPost = (port: number, body: unknown, headers: Record<string, string> = {}) =>
  send(port, { path: "/v1/messages", headers: { ...HEADERS, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

/** A daemon stand-in: writes daemon.json for `home` and answers with `handler`. */
export async function fakeDaemon(home: string, handler: (path: string, body: any) => Promise<{ status?: number; body: unknown }> | { status?: number; body: unknown }, protocol = 1) {
  const calls: { path: string; body: any }[] = [];
  const token = randomBytes(8).toString("hex"); // a new daemon, a new token, as in the real one
  const s = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    if (req.headers.authorization !== `Bearer ${token}`) return void res.writeHead(401).end("{}");
    if (req.url === "/v1/hello") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, protocol, version: "test", pid: process.pid }));
    calls.push({ path: req.url!, body });
    const a = await handler(req.url!, body);
    res.writeHead(a.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(a.body));
  });
  servers.push(s);
  fs.mkdirSync(home, { recursive: true });
  const prev = fakes.get(home);
  if (prev) (prev.closeAllConnections(), prev.close()); // the old daemon is gone, with its connections
  fakes.set(home, s);
  fs.rmSync(join(home, "daemon.sock"), { force: true });
  await new Promise<void>((ok) => s.listen(join(home, "daemon.sock"), ok));
  fs.writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, token }));
  return { calls };
}

export const until2 = async (f: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};
export const grepDir = (dir: string, needle: string): string[] => {
  const hits: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) if (e.isFile() && !fs.lstatSync(join(e.parentPath, e.name)).isSocket() && fs.readFileSync(join(e.parentPath, e.name)).includes(needle)) hits.push(join(e.parentPath, e.name));
  return hits;
};
export const jsonl = (f: string): any[] => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
