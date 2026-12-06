import * as fs from "node:fs";
import { markView, thinkingFor } from "./core.ts";
import type { Llm, LlmMessage } from "./llm.ts";

export const DEFAULT_MODEL = "claude-haiku-5-5";
const MAX_TOKENS = 16000;
const CALL_TIMEOUT_MS = 180_000;

export interface Upstream {
  url: string;
  headersFile?: string;
  /** Used when there is no headers file: the daemon's in-memory copy of what the proxy saw. */
  getHeaders?: () => Record<string, string> | undefined;
  model: string;
  /** Read at every call: a profile change of the repo applies to the next leaf. */
  getModel?: () => string | undefined;
}
const CC_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

/** undefined: no upstream configured; the daemon then leaves leaves pending. */
export function upstreamFromEnv(env: NodeJS.ProcessEnv): Upstream | undefined {
  const url = env.PYGMY_UPSTREAM_URL?.trim();
  if (!url) return undefined;
  return { url, headersFile: env.PYGMY_UPSTREAM_HEADERS_FILE?.trim() || undefined, model: env.PYGMY_MODEL?.trim() || DEFAULT_MODEL };
}

export const messagesUrl = (base: string): string => `${base.replace(/\/+$/, "")}/v1/messages`;

/** Never put header values or response text in a message: errors reach errors.jsonl and logs. */
export class UpstreamError extends Error {
  status: number;
  type?: string;
  constructor(status: number, type?: string) {
    super(`upstream error ${status}${type ? ` "type":"${type}"` : ""}`);
    this.status = status;
    this.type = type;
  }
}

function readHeaders(file: string | undefined): Record<string, string> {
  if (!file) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8")); // read per call: tokens in the file may rotate
  } catch {
    throw new Error("upstream headers file unreadable or not JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("upstream headers file must hold a JSON object");
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, String(v)]));
}

const STOP: Record<string, string> = { end_turn: "stop", stop_sequence: "stop", max_tokens: "length" };

export function makeFetchLlm(up: Upstream, fetchImpl: typeof fetch = fetch): Llm {
  return async (system, messages: LlmMessage[], signal, opts) => {
    const extra = up.headersFile ? readHeaders(up.headersFile) : up.getHeaders?.() ?? {};
    const names = Object.keys(extra).map((k) => k.toLowerCase());
    const oauth = names.includes("authorization") && !names.includes("x-api-key"); // an OAuth token is only valid with the Claude Code identity first
    const wire = messages.map((m) => ({ role: m.role, content: m.content.map((b) => ({ type: "text", text: b.text })) }));
    const last = wire.at(-1)!.content.at(-1)!;
    (last as any).cache_control = { type: "ephemeral" };
    const payload: any = {
      model: up.getModel?.() ?? up.model,
      max_tokens: MAX_TOKENS,
      system: [...(oauth ? [{ type: "text", text: CC_IDENTITY }] : []), { type: "text", text: system, cache_control: { type: "ephemeral" } }],
      messages: wire,
      thinking: { type: "adaptive" },
      output_config: { effort: thinkingFor(opts?.job ?? "leaf") },
    };
    markView(payload); // the stable <chat> prefix gets its own mark (the last whole block before </chat>)
    const res = await fetchImpl(messagesUrl(up.url), {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...extra },
      body: JSON.stringify(payload),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]) : AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    const body: any = await res.json().catch(() => undefined);
    if (!res.ok) throw new UpstreamError(res.status, /^[a-z_]{1,40}$/.test(body?.error?.type) ? body.error.type : undefined);
    if (body?.stop_reason === "refusal") throw new Error("refused to complete");
    const u = body?.usage ?? {};
    return {
      content: (Array.isArray(body?.content) ? body.content : []).filter((b: any) => b?.type === "text").map((b: any) => ({ type: "text" as const, text: String(b.text ?? "") })),
      stopReason: STOP[body?.stop_reason] ?? "unknown",
      usage: { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens },
    };
  };
}
