// message_end -> log records (spec 1): thoughts are never logged.
import type { Kind } from "./store.ts";

export const MAX_CHARS = 30000;

export interface LogItem {
  kind: Kind;
  text: string;
  toolCallId?: string; // set on echo items
}

/** Head and tail, MAX_CHARS in all. */
export function clipEcho(text: string): string {
  if (text.length <= MAX_CHARS) return text;
  const half = MAX_CHARS >> 1;
  return text.slice(0, half) + text.slice(text.length - half);
}

/** Other long text is never cut: several messages in a row. */
export function splitLong(text: string): string[] {
  const out: string[] = [];
  for (let at = 0; at < text.length; ) {
    let end = Math.min(at + MAX_CHARS, text.length);
    const c = text.charCodeAt(end - 1);
    if (end < text.length && c >= 0xd800 && c <= 0xdbff) end--; // keep surrogate pairs whole
    out.push(text.slice(at, end));
    at = end;
  }
  return out;
}

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n")
      : "";

// A recall result is a copy of older history: logged whole, it would be summarized again as a fresh line and could outrank the correction that came after the original.
function recallPointer(message: any): string | undefined {
  const name = message?.toolName;
  if (name !== "zoom" && name !== "date") return undefined;
  const d = message.details;
  if (message.isError || !Number.isInteger(d?.id)) return `${name} failed`;
  if (d.chat && name === "date") return `date ${d.id} of chat ${d.chat}`;
  if (d.chat) return `zoomed chat ${d.chat}${d.top ? " top lines" : ` ${d.id}+${d.n}${d.page > 1 ? ` page ${d.page}` : ""}`}`;
  if (name === "date") return `date ${d.id}`;
  return `zoomed ${d.id}+${d.n}${d.page > 1 ? ` page ${d.page}` : ""}`;
}

export function toLogItems(message: any): LogItem[] {
  const out: LogItem[] = [];
  const add = (kind: Kind, text: string) => {
    for (const part of splitLong(text)) if (part.trim()) out.push({ kind, text: part });
  };
  if (message?.role === "user") add("user", textOf(message.content));
  else if (message?.role === "assistant") {
    for (const b of message.content ?? []) {
      if (b.type === "text") add("pygmy", b.text);
      else if (b.type === "toolCall") add("tool", `${b.name} ${JSON.stringify(b.arguments ?? {})}`);
    }
  } else if (message?.role === "toolResult") {
    const text = recallPointer(message) ?? clipEcho(textOf(message.content));
    if (text.trim()) out.push({ kind: "echo", text, toolCallId: message.toolCallId });
  } else if (message?.role === "bashExecution") {
    // `!cmd` results never reach message_end; the session logs them from the transcript. `!!cmd` stays out of context.
    if (message.excludeFromContext) return out;
    const status = message.cancelled ? "\n(command cancelled)" : message.exitCode ? `\n(exit code ${message.exitCode})` : "";
    const text = clipEcho(`!${message.command}\n${message.output || "(no output)"}${status}`);
    out.push({ kind: "echo", text });
  } else if (message?.role === "branchSummary") {
    add("note", `[branch summary] ${message.summary ?? ""}`);
  } else if (message?.role === "custom") {
    const body = textOf(message.content);
    if (body.trim()) add("note", `[${message.customType}] ${body}`);
  }
  return out;
}

/** `!cmd` results in the transcript newer than `mark` (bashExecution messages have no message_end). */
export function freshBash(entries: any[], mark: number): any[] {
  return entries.filter((e) => e?.type === "message" && e.message?.role === "bashExecution" && e.message.timestamp > mark).map((e) => e.message);
}

/** `/tree` summaries of an abandoned branch (entries of type branch_summary) newer than `mark`, as messages. */
export function freshBranchSummaries(entries: any[], mark: number): any[] {
  return entries
    .filter((e) => e?.type === "branch_summary" && Date.parse(e.timestamp) > mark)
    .map((e) => ({ role: "branchSummary", summary: e.summary, timestamp: Date.parse(e.timestamp) }));
}

const IMPORT_ROLES = new Set(["user", "assistant", "toolResult", "bashExecution", "custom"]);

/**
 * Raw conversation messages of a transcript branch newer than `mark` (ms), in branch order.
 * Compaction and branch summaries and all other entry types are not conversation and are skipped.
 */
export function selectImport(entries: any[], mark: number): { message: any; ts: number }[] {
  const out: { message: any; ts: number }[] = [];
  for (const e of entries) {
    let message: any;
    let ts: number;
    if (e?.type === "message" && IMPORT_ROLES.has(e.message?.role)) {
      message = e.message;
      ts = Number(message.timestamp ?? Date.parse(e.timestamp));
    } else if (e?.type === "custom_message") {
      ts = Date.parse(e.timestamp);
      message = { role: "custom", customType: e.customType, content: e.content, timestamp: ts };
    } else continue;
    if (Number.isFinite(ts) && ts > mark) out.push({ message, ts });
  }
  return out;
}
