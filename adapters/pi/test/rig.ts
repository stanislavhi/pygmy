// Test rig: a fake pi (extension API, context, model registry) that drives an extension's handlers the way pi does.
import { register } from "node:module";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";

register("./stubs/hooks.mjs", import.meta.url);

export const PI = process.env.PYGMY_PARITY_PI_UNII || join(os.homedir(), ".pi", "agent", "packages", "pi-unii");
export const PI_SKIP = fs.existsSync(join(PI, "boundary", "index.ts")) ? false : `pi-unii not found at ${PI} (set PYGMY_PARITY_PI_UNII)`;
export const ADAPTER = new URL("../src/", import.meta.url).pathname;

export const tmpdir = (p = "pygmy-pi-"): string => fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), p)));
export const until = async (f: () => boolean, ms = 8000): Promise<void> => {
  for (const t0 = Date.now(); !f(); ) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 5));
  }
};

export const sumOf = (messages: any[]): string => {
  const last = messages[messages.length - 1];
  const t = Array.isArray(last.content) ? last.content.map((b: any) => b.text ?? "").join("|") : String(last.content);
  return "S" + createHash("sha1").update(t).digest("hex").slice(0, 10);
};

/** What pi hands to onPayload: an Anthropic request with the marks pi itself sets (system and the last block). */
export function anthropicPayload(req: { systemPrompt: string; messages: any[] }, model: any): any {
  const cc = { type: "ephemeral" };
  const messages = req.messages.map((m) => ({ role: m.role, content: Array.isArray(m.content) ? m.content.map((b: any) => ({ ...b })) : m.content }));
  const lastBlocks = messages[messages.length - 1].content;
  if (Array.isArray(lastBlocks)) lastBlocks[lastBlocks.length - 1].cache_control = { ...cc };
  return { model: model.id, system: [{ type: "text", text: req.systemPrompt, cache_control: { ...cc } }], messages };
}

export interface Sent {
  system: string;
  messages: any[];
  payload: any; // after onPayload
  opts: any; // what pi's registry was asked for besides the messages
}

export interface FakeEnv {
  cwd: string;
  sid?: string;
  provider?: string;
  window?: number;
  maxTokens?: number;
  branch?: () => any[];
  projection?: () => any[];
  llm?: (req: { systemPrompt: string; messages: any[] }) => string | Promise<string>;
  hold?: Promise<void>; // summarizer replies wait for it
  mode?: string;
}

export function fakeEnv(e: FakeEnv) {
  const notes: [string, string][] = [];
  const status: (string | undefined)[] = [];
  const sent: Sent[] = [];
  const compacts: any[] = [];
  const model = { provider: e.provider ?? "anthropic", id: "claude-opus-5-5", contextWindow: e.window ?? 1_000_000, maxTokens: e.maxTokens ?? 32_000 };
  const registry = {
    find: (provider: string, id: string) => ({ provider, id }),
    streamSimple(m: any, req: any, o: any) {
      return {
        result: async () => {
          const p = anthropicPayload(req, m);
          const out = (await o?.onPayload?.(p, m)) ?? p;
          sent.push({ system: req.systemPrompt, messages: req.messages, payload: out, opts: { reasoning: o?.reasoning, maxTokens: o?.maxTokens, model: m } });
          if (e.hold) await e.hold;
          const text = await (e.llm ?? ((r) => sumOf(r.messages)))(req);
          return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", usage: { input: 1, output: 1 } };
        },
      };
    },
  };
  const sid = e.sid ?? "sid";
  const ctx: any = {
    cwd: e.cwd,
    mode: e.mode ?? "tui",
    model,
    modelRegistry: registry,
    getSystemPrompt: () => "SYS",
    sessionManager: {
      getSessionId: () => sid,
      getBranch: () => e.branch?.() ?? [],
      getHeader: () => ({ timestamp: "2026-01-01T00:00:00.000Z", cwd: e.cwd }),
      getSessionFile: () => undefined,
      buildSessionProjection: () => ({ entries: e.projection?.() ?? [], messages: [] }),
    },
    ui: { notify: (m: string, l: string) => notes.push([m, l]), setStatus: (_k: string, t?: string) => status.push(t) },
    isIdle: () => true,
    waitForIdle: async () => {},
    compact: (o: any) => compacts.push(o),
  };
  return { ctx, notes, status, sent, compacts, model };
}

/** A pi extension API that records what the extension registers and lets a test fire its events. */
export function fakePi(over: Record<string, unknown> = {}) {
  const flags = new Map<string, unknown>();
  const given = new Map<string, unknown>(Object.entries(over));
  const handlers = new Map<string, ((e: any, c: any) => any)[]>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerFlag: (n: string, o: any) => flags.set(n, o),
    getFlag: (n: string) => (given.has(n) ? given.get(n) : flags.get(n)?.default),
    on: (n: string, h: any) => handlers.set(n, [...(handlers.get(n) ?? []), h]),
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: (n: string, o: any) => commands.set(n, o),
    getActiveTools: () => ["read", "zoom"],
    getAllTools: () => [{ name: "read", description: "r", parameters: { type: "object" } }, ...[...tools.values()].map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))],
    getSettings: () => ({ compaction: { reserveTokens: 16384 } }),
  };
  const emit = async (name: string, ev: any, ctx: any): Promise<any> => {
    let out: any;
    for (const h of handlers.get(name) ?? []) out = (await h(ev, ctx)) ?? out;
    return out;
  };
  const command = (args: string, ctx: any) => commands.get("unii").handler(args, ctx);
  return { pi, flags, handlers, tools, commands, emit, command, set: (k: string, v: unknown) => given.set(k, v) };
}

export const idleLine = (text: string): boolean => /pending leaves: 0 {2}ready merges: 0 {2}running: 0/.test(text);
