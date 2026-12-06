// Pure helpers for Anthropic Messages requests: logging, turn detection, the pygmy rewrite and the size fallback.
import { createHash } from "node:crypto";
import { markView, promptFor, newestFitting, toLogItems, turnBudget, type Kind } from "./core.ts";

export const ZOOM_NOTE =
  "In this client zoom/date/pin are CLI commands, not tools: run `pygmy zoom <id> <n>` (options --depth d, --page p), `pygmy date <id>`, `pygmy pin <id>`, `pygmy unpin <id>` with Bash. Wherever the text above says zoom(id, n), date(id) or pin(id), run the matching command.";

type Block = Record<string, any>;
export interface Item {
  kind: Kind;
  text: string;
  key: string;
  /** Index of the request message the item came from. */
  msg: number;
}
export const DEFAULT_PROMPT = promptFor({ agentName: "Pygmy", docs: false, historySearch: "" });
export interface CtxOk {
  /** The system prompt of this chat from the daemon; absent: the default one. */
  prompt?: string;
  blocks: string[];
  viewClose: number;
  tailAt: number;
}

const blocksOf = (m: any): Block[] => (typeof m?.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m?.content) ? m.content : []);
// Claude Code wraps its own context (CLAUDE.md, date, todos) in these; they are not the user's words.
export const isReminder = (b: any): boolean => b?.type === "text" && /^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/.test(String(b.text));
const isUserText = (b: Block): boolean => b?.type === "text" && !isReminder(b) && String(b.text).trim() !== "";

/** Index of the last user message with a text block of the user's own; -1 when none. */
export function turnStart(messages: any[]): number {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === "user" && blocksOf(messages[i]).some(isUserText)) return i;
  return -1;
}

const partText = (b: Block): string | undefined => (b?.type === "text" ? String(b.text ?? "") : b?.type === "image" || b?.type === "document" ? `[${b.type}]` : undefined);
const joinParts = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map(partText).filter((t) => t !== undefined).join("\n") : "";

/** `pygmy zoom|date ...` run through Bash: pi-unii logs only a pointer to a recall result. */
function recall(use: { name: string; input: any } | undefined): { toolName: string; details: Record<string, number> } | undefined {
  const cmd = use?.name === "Bash" && typeof use.input?.command === "string" ? use.input.command : "";
  const m = /^\s*(?:\S*\/)?pygmy\s+(zoom|date)\s+(\d+)(?:\s+(\d+))?(.*)$/.exec(cmd);
  if (!m) return undefined;
  const page = /--page[= ](\d+)/.exec(m[4]);
  return { toolName: m[1], details: m[1] === "date" ? { id: Number(m[2]) } : { id: Number(m[2]), n: Number(m[3] ?? 1), page: page ? Number(page[1]) : 1 } };
}

/** Same semantics as pi-unii's toLogItems (which does the work), for the request messages; keys make resends idempotent. */
/** The fixed assistant text between the merged system message and the turn text of a before-turn request. */
export const CONTEXT_LOADED = "(context loaded)";
/** First user message when there are no reminders to put there: a request must start with a user message. */
export const CONTEXT_FOLLOWS = "(earlier context follows)";
const isSynthetic = (messages: any[], i: number) => {
  const m = messages[i];
  const bs = m?.role === "assistant" ? blocksOf(m) : [];
  if (messages[i - 1]?.role === "system" && bs.length === 1 && bs[0].type === "text" && bs[0].text === CONTEXT_LOADED) return true;
  const us = m?.role === "user" ? blocksOf(m) : [];
  return messages[i + 1]?.role === "system" && us.length === 1 && us[0].type === "text" && us[0].text === CONTEXT_FOLLOWS;
};

/** The session id Claude Code puts in metadata.user_id (a JSON object in 2.1.x, `user_..._session_<uuid>` before). */
export function sessionOf(body: any): string | undefined {
  const u = body?.metadata?.user_id;
  if (typeof u !== "string") return undefined;
  try {
    const id = JSON.parse(u)?.session_id;
    if (typeof id === "string" && id) return id;
  } catch {}
  return /session[_-]([0-9a-f][0-9a-f-]{7,})/i.exec(u)?.[1];
}

/** Text of the first user message: what identifies a conversation that carries no session id. */
export function firstUserText(body: any): string {
  const m = (Array.isArray(body?.messages) ? body.messages : []).find((x: any) => x?.role === "user");
  return blocksOf(m ?? {}).filter((b) => b.type === "text" && isUserText(b)).map((b) => b.text).join("\n");
}

const norm = (t: string): string => t.replace(/\s+/g, " ").trim();

/**
 * Seed of the key chain: the first user text and the first assistant message (normalised text and tool_use ids), the same in every request of a
 * conversation, a --resume and a fork. undefined while no answer exists: nothing is keyed or logged before then. Two conversations with the same
 * first text and the same text-only first answer share keys (documented limit).
 */
export function chainSeed(messages: any[]): string | undefined {
  const first = messages.find((m) => m?.role === "assistant");
  if (!first) return undefined;
  const bs = blocksOf(first);
  const answer = bs.filter((b) => b.type === "text").map((b) => norm(String(b.text))).join(" ") + "|" + bs.filter((b) => b.type === "tool_use").map((b) => b.id).join(",");
  return createHash("sha1").update(norm(firstUserText({ messages }))).update("\0").update(answer).digest("hex").slice(0, 16);
}

/** What the history before `start` says, without reminders, marks or thinking: a /rewind to the same turn text over another history differs here. */
const historyHash = (messages: any[], start: number): string => {
  const h = createHash("sha1");
  for (const m of messages.slice(0, start)) {
    if (m?.role !== "user" && m?.role !== "assistant") continue;
    h.update(m.role);
    for (const b of blocksOf(m)) h.update(b.type === "text" ? (isReminder(b) ? "" : norm(String(b.text))) : b.type === "tool_use" ? String(b.id) : b.type === "tool_result" ? String(b.tool_use_id) : b.type).update("\0");
  }
  return h.digest("hex");
};

/** Identity of a turn that does not change when the conversation's first answer arrives: the history before it, the first user text and its own text. */
export function turnId(messages: any[], start: number): string {
  return createHash("sha1").update(`${historyHash(messages, start)}\0${norm(firstUserText({ messages }))}\0${norm(blocksOf(messages[start]).filter(isUserText).map((b) => b.text).join("\n"))}`).digest("hex").slice(0, 20);
}

/**
 * `seed` starts the key chain: two sessions that begin the same way must not share keys. Keys count user and assistant messages only,
 * so a role:system message that shows up earlier on a later request does not re-key what follows it.
 */
export function toItems(messages: any[], seed = ""): Item[] {
  const out: Item[] = [];
  const uses = new Map<string, { name: string; input: any }>();
  let prev = seed;
  let n = 0;
  messages.forEach((m, msg) => {
    const pi: any[] = [];
    if (isSynthetic(messages, msg)) return; // ours, from a rewritten request: not a message of the chat
    if (m?.role === "user" || m?.role === "assistant") n++;
    if (m?.role === "assistant") {
      const content = blocksOf(m).flatMap((b) => {
        if (b.type === "text") return [{ type: "text", text: b.text }];
        if (b.type !== "tool_use") return []; // thinking and redacted_thinking are never logged
        uses.set(b.id, { name: b.name, input: b.input });
        return [{ type: "toolCall", id: b.id, name: b.name, arguments: b.input }];
      });
      pi.push({ role: "assistant", content });
    } else if (m?.role === "user") {
      const bs = blocksOf(m);
      for (const b of bs) {
        if (b.type !== "tool_result") continue;
        const r = recall(uses.get(b.tool_use_id));
        pi.push({ role: "toolResult", toolCallId: b.tool_use_id, content: [{ type: "text", text: joinParts(b.content) }], isError: !!b.is_error, ...r });
      }
      const text = bs.filter((b) => (b.type === "text" && isUserText(b)) || b.type === "image" || b.type === "document").map(partText).join("\n");
      if (text.trim()) pi.push({ role: "user", content: text });
    }
    let ord = 0;
    for (const p of pi) {
      const calls = p.role === "assistant" ? p.content.filter((b: any) => b.type === "toolCall") : [];
      let c = 0;
      for (const it of toLogItems(p)) {
        const key =
          it.kind === "tool" && calls[c] ? `tu:${calls[c++].id}` : it.toolCallId ? `tr:${it.toolCallId}` : createHash("sha1").update(`${prev}\0${it.kind}\0${n}\0${ord}\0${it.kind === "unii" ? norm(it.text) : it.text}`).digest("hex");
        out.push({ kind: it.kind, text: it.text, key, msg });
        prev = key;
        ord++;
      }
    }
  });
  return out;
}

/** Text of the system blocks, of role:system messages and of <system-reminder> blocks of user messages: Claude Code 2.1.329 carries its working-directory line in the latter. */
export function systemTexts(body: any): string[] {
  const sys = typeof body?.system === "string" ? [body.system] : Array.isArray(body?.system) ? body.system.map((b: any) => (typeof b?.text === "string" ? b.text : "")) : [];
  const msgs = (Array.isArray(body?.messages) ? body.messages : []).filter((m: any) => m?.role === "system").flatMap((m: any) => blocksOf(m).map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : "")));
  // a retry of Claude Code 2.1.329 carried the line in a <system-reminder> of a user message, with no role:system message at all
  const reminders = (Array.isArray(body?.messages) ? body.messages : []).filter((m: any) => m?.role === "user").flatMap((m: any) => blocksOf(m).filter(isReminder).map((b) => b.text as string));
  return [...sys, ...msgs, ...reminders];
}

export function repoFromSystem(system: unknown): string | undefined {
  const text = typeof system === "string" ? system : Array.isArray(system) ? system.map((b) => (typeof b === "string" ? b : typeof b?.text === "string" ? b.text : "")).join("\n") : "";
  for (const label of ["Primary working directory", "Working directory"]) {
    const p = new RegExp(`^[ \\t-]*${label}:[ \\t]*(.+?)[ \\t]*$`, "m").exec(text)?.[1];
    if (p?.startsWith("/")) return p;
  }
  return undefined;
}

const SUBAGENT = /You are an agent for Claude Code/; // unverified: the opening line of Claude Code's subagent prompts; the fixture has no subagent call

/**
 * undefined: a main-loop call, rewrite it. Otherwise why not. Rule: stream, tools and the working-directory line.
 * Subagents are told apart by heuristics only (identity line, no Agent tool): a wrong skip only turns pygmy off for that call.
 */
export function gateOf(body: any): { reason: string; log: boolean } | undefined {
  const main = body?.stream === true && Array.isArray(body.messages) && Array.isArray(body.tools) && body.tools.length > 0 && systemTexts(body).some((t) => t.includes("Primary working directory:"));
  if (!main) return { reason: "not-main", log: false };
  if (systemTexts({ system: body.system }).some((t) => SUBAGENT.test(t))) return { reason: "subagent", log: true };
  if (!body.tools.some((t: any) => t?.name === "Agent" || t?.name === "Task")) return { reason: "no-agent-tool", log: true };
  return undefined;
}

const bytes = (x: unknown): number => (x === undefined ? 0 : Buffer.byteLength(JSON.stringify(x), "utf8"));
const sizeOf = (p: { system?: unknown; tools?: unknown; messages: unknown }): number => bytes(p.system) + bytes(p.tools) + bytes(p.messages);

/** Drop Claude Code's own marks until `keep` remain: older message marks, then tools, then the earliest system marks, last of all the newest message mark. */
function trimMarks(p: any, keep: number): void {
  const marked = (bs: Block[]) => bs.filter((b) => b?.cache_control);
  const sys = marked(Array.isArray(p.system) ? p.system : []);
  const tools = marked(Array.isArray(p.tools) ? p.tools : []);
  const msgs = marked(p.messages.flatMap(blocksOf));
  let n = sys.length + tools.length + msgs.length;
  for (const b of [...msgs.slice(0, -1), ...tools, ...sys, ...msgs.slice(-1)]) {
    if (n <= keep) break;
    delete b.cache_control;
    n--;
  }
}

/** First message of the turn as it is sent: the turn start, or for one that carries tool results the assistant message before it. */
export function headOf(messages: any[], start: number): number {
  if (!blocksOf(messages[start]).some((b) => b.type === "tool_result")) return start;
  for (let j = start - 1; j >= 0; j--) if (messages[j]?.role === "assistant") return j;
  return start;
}

export type Placement = "system-first" | "before-turn" | "after-turn";

const plain = (m: any) => JSON.stringify(blocksOf(m).map(({ cache_control: _c, ...b }) => b)); // a mark moves every turn; it is not content
const STATE = /deferred tools/i; // "now available" / "no longer available" notices are state: kept in order, even when a text repeats

/**
 * Role:system messages as the merged message gets them: in arrival order, an exact duplicate (a style reminder sent every turn)
 * keeps its FIRST place, so the merged message only ever grows at its end. Tool-state notices never collapse.
 */
export function collapse(systems: any[]): any[] {
  const seen = new Set<string>();
  return systems.filter((m) => {
    const k = plain(m);
    return STATE.test(k) || (!seen.has(k) && !!seen.add(k));
  });
}

/** What earlier messages leave behind for the model: their <system-reminder> blocks (identical ones once) and their role:system messages, see collapse. */
export function prelude(messages: any[], head: number): { reminders: Block[]; systems: any[] } {
  const seen = new Set<string>();
  const reminders = messages
    .slice(0, head)
    .filter((m) => m?.role === "user")
    .flatMap(blocksOf)
    .filter((b) => isReminder(b) && !seen.has(b.text) && !!seen.add(b.text));
  return { reminders, systems: collapse(messages.slice(0, head).filter((m) => m?.role === "system")) };
}

export const MAX_SYSTEM_BYTES = 64 * 1024;
export const MAX_CARRIED_BYTES = 16 * 1024;
const NOTICE = /^\s*The following deferred tools are (now available|no longer available)[^:]*:\s*([\s\S]*?)\s*$/;

/**
 * The merged system message past its cap, rebuilt once: the distinct non-state texts in first-seen order, then the net state of the
 * deferred tools (adds minus removes) as one notice. It costs one cache miss, and again whenever the net state or a new hook text changes.
 */
export function compactSystems(systems: any[]): any[] {
  const live = new Set<string>();
  const kept: any[] = [];
  const seen = new Set<string>();
  for (const m of systems) {
    const t = blocksOf(m).map((b) => String(b?.text ?? "")).join("\n");
    const n = NOTICE.exec(t);
    if (!n) {
      const k = plain(m);
      if (!seen.has(k)) kept.push(m), seen.add(k);
      continue;
    }
    for (const name of n[2].split(/\s*,\s*/).filter(Boolean)) n[1] === "now available" ? live.add(name) : live.delete(name);
  }
  if (live.size) kept.push({ role: "system", content: [{ type: "text", text: `The following deferred tools are now available: ${[...live].join(", ")}` }] });
  return kept;
}

const textual = (m: any) => m?.role === "system" && (Array.isArray(m.content) || typeof m.content === "string");
const asBlocks = (c: any): Block[] => (typeof c === "string" ? [{ type: "text", text: c }] : c);

/**
 * Adjacent role:system messages become one: content in order (a string becomes a text block), other fields such as output_config
 * joined with the later one winning per field. The API wants a system message followed by an assistant message or last.
 */
export function mergeSystem(messages: any[]): any[] {
  const out: any[] = [];
  for (const m of messages) {
    const last = out.at(-1);
    if (textual(m) && textual(last)) out[out.length - 1] = { ...last, ...m, content: [...asBlocks(last.content), ...asBlocks(m.content)] };
    else out.push(m);
  }
  return out;
}

/** Reminders that first appear after the first turn: one block, identical ones once at their newest place, at most 16 KB, newest kept. */
export function carriedReminders(messages: any[], head: number, frozen: Set<string>, skip: Set<string>): Block | undefined {
  const last = new Map<string, Block>();
  for (const m of messages.slice(0, head)) {
    if (m?.role !== "user") continue;
    for (const b of blocksOf(m)) {
      if (!isReminder(b) || frozen.has(b.text) || skip.has(b.text)) continue;
      last.delete(b.text);
      last.set(b.text, b);
    }
  }
  const texts = [...last.keys()];
  let total = 0;
  const keep: string[] = [];
  for (let i = texts.length - 1; i >= 0; i--) {
    const n = Buffer.byteLength(texts[i]) + 1;
    if (total + n > MAX_CARRIED_BYTES) break;
    total += n;
    keep.unshift(texts[i]);
  }
  return keep.length ? { type: "text", text: keep.join("\n") } : undefined;
}

const unmark = (m: any) => (Array.isArray(m.content) ? { ...m, content: m.content.map(({ cache_control: _c, ...b }: Block) => b) } : m);

/**
 * Request body for a turn on the pygmy view. `start` is the turn start index. The result is a clone; the input is untouched.
 * system-first: [reminders], the earlier system messages merged, a fixed assistant text, [docs + view + pinned + tail + clock + turn text], the turn's raw messages.
 *   The hook message (system) sits before anything that changes, so a new pin, a view line or a merge rewrites only the last user message.
 * before-turn: [reminders + view + tail], the earlier system messages, then [clock block + the turn's first message], the turn's raw messages.
 *   The first message and the system messages are the same bytes until the tail grows, so they stay in the cache. user, system, user is
 *   a shape Claude Code never sends: the API may refuse it (switch to after-turn).
 * after-turn: [reminders + view + tail + the turn's first message], the earlier system messages, the turn's raw messages (Claude Code's own order).
 */
export function buildRewrite(body: any, ctx: CtxOk, start: number, placement: Placement = "system-first", opts: { mergeSystem?: boolean } = {}): { body: any; sentBytes: number; systemCompacted?: { before: number; after: number } } {
  const p = structuredClone(body);
  const existing = [...(p.tools ?? []), ...(Array.isArray(p.system) ? p.system : []), ...p.messages.flatMap(blocksOf)].reverse().find((b: any) => b?.cache_control)?.cache_control;
  const sys: Block[] = typeof p.system === "string" ? [{ type: "text", text: p.system }] : Array.isArray(p.system) ? p.system : [];
  p.system = [...sys, { type: "text", text: ctx.prompt ?? DEFAULT_PROMPT }, { type: "text", text: ZOOM_NOTE }];
  const head = headOf(p.messages, start);
  let { reminders, systems: pre } = prelude(p.messages, head);
  const firstUser = p.messages.findIndex((m: any) => m?.role === "user");
  const frozen = new Set<string>(blocksOf(p.messages[firstUser]).filter(isReminder).map((b) => b.text as string));
  let carried: Block | undefined;
  let compacted: { before: number; after: number } | undefined;
  let restAt = head < start ? head : start + 1;
  let turnFirst = head < start ? [] : blocksOf(p.messages[start]);
  if (placement === "system-first" && head === start && !p.messages.slice(0, start).some((m: any) => m?.role === "user")) {
    // First turn: the reminders and the hook messages right after the prompt go where turn 2 will find them, so the head does not change then.
    let j = start + 1;
    while (textual(p.messages[j])) j++;
    if (j > start + 1) {
      const seen = new Set<string>();
      reminders = turnFirst.filter((b) => isReminder(b) && !seen.has(b.text) && !!seen.add(b.text));
      turnFirst = turnFirst.filter((b) => !isReminder(b));
      pre = collapse(p.messages.slice(start + 1, j));
      restAt = j;
    }
  } else if (placement === "system-first" && pre.length > 0 && p.messages.slice(0, start).some((m: any) => m?.role === "user")) {
    // Later turns: messages[0] stays what the first turn sent; reminders that came after it ride in the last message, behind the cached tail.
    const seen = new Set<string>();
    reminders = blocksOf(p.messages[firstUser]).filter((b) => isReminder(b) && !seen.has(b.text) && !!seen.add(b.text));
    carried = carriedReminders(p.messages, head, frozen, new Set(turnFirst.filter(isReminder).map((b) => b.text as string)));
  }
  const off = reminders.length;
  const rest = p.messages.slice(restAt);
  const tailEnd = ctx.tailAt + 1;
  const clock: Block[] = ctx.blocks.slice(tailEnd).map((text) => ({ type: "text", text }));
  const blocksOf2 = (from: number, to?: number): Block[] => ctx.blocks.slice(from, to).map((text) => ({ type: "text", text }));
  const first = placement === "system-first";
  const cut = placement === "before-turn" ? tailEnd : -1;
  const split = pre.length > 0 && (first || (cut > 0 && ctx.blocks.length - cut + turnFirst.length > 0));
  const at = split && !first ? cut : ctx.blocks.length;
  const lead: Block[] = [...reminders, ...blocksOf2(0, at)];
  if (split && first) {
    // The API wants a role:system message followed by an assistant message (or last): one merged system message, then a fixed assistant text.
    let merged = mergeSystem(pre.map(unmark));
    const before = bytes(merged);
    if (before > MAX_SYSTEM_BYTES) {
      merged = mergeSystem(compactSystems(pre).map(unmark));
      compacted = { before, after: bytes(merged) };
    }
    const second: Block[] = [...blocksOf2(0, tailEnd), ...(carried ? [carried] : []), ...blocksOf2(tailEnd), ...turnFirst];
    const head0: Block[] = reminders.length ? reminders : [{ type: "text", text: CONTEXT_FOLLOWS }];
    p.messages = [{ role: "user", content: head0 }, ...merged, { role: "assistant", content: [{ type: "text", text: CONTEXT_LOADED }] }, { role: "user", content: second }, ...rest];
    trimMarks(p, 1); // room for three of ours (merged system message, last view block, last tail block): keep one of Claude Code's
    const mark = (b: Block | undefined) => existing && b?.type === "text" && (b.cache_control = { ...existing });
    const last = merged.at(-1);
    if (Array.isArray(last?.content)) mark([...last.content].reverse().find((b: Block) => b?.type === "text")); // the hook message may end in tool_addition blocks, which take no mark
    const v = ctx.viewClose - 1; // the last whole view block; the docs map before the chat is cached already
    if (v >= 0 && !String(second[v]?.text).startsWith("<docs-map")) mark(second[v]);
    if (ctx.tailAt > ctx.viewClose) mark(second[ctx.tailAt]);
  } else if (split) {
    const merged = mergeSystem(pre.map(unmark));
    const second: Block[] = [...blocksOf2(cut), ...turnFirst];
    p.messages = [{ role: "user", content: lead }, ...merged, { role: "assistant", content: [{ type: "text", text: CONTEXT_LOADED }] }, { role: "user", content: second }, ...rest];
    trimMarks(p, 1);
    const last = merged.at(-1);
    if (existing && Array.isArray(last?.content) && last.content.length) last.content.at(-1).cache_control = { ...existing };
    markView(p, false, lead[0].text, off + ctx.viewClose, off + ctx.tailAt);
  } else {
    p.messages = [{ role: "user", content: [...lead, ...turnFirst] }, ...pre, ...rest];
    trimMarks(p, 2);
    markView(p, false, lead[0].text, off + ctx.viewClose, off + ctx.tailAt);
  }
  if (opts.mergeSystem ?? true) p.messages = mergeSystem(p.messages); // Claude Code itself only sends one at a time between other roles
  return { body: p, sentBytes: sizeOf(p), ...(compacted && { systemCompacted: compacted }) };
}

/** pi-unii's fallback shape on Anthropic messages: tool results and their calls move together. */
const piRole = (m: any): string => {
  const bs = blocksOf(m);
  return m?.role === "user" && (bs.some((b) => b.type === "tool_result") || !bs.some(isUserText)) ? "toolResult" : m?.role;
};

/**
 * Claude Code's own system and tools plus the newest messages that fit window - output - fixed bytes (pi-unii's budget and newestFitting).
 * undefined when not even the fixed part and the current turn fit: the caller forwards the request unchanged.
 */
export function buildFallback(body: any, o: { window: number; maxOutput?: number; bytesPerToken?: number; mergeSystem?: boolean }): { body: any; sentBytes: number } | undefined {
  const msgs: any[] = body.messages;
  const fixed = bytes(body.system) + bytes(body.tools);
  const budget = (extra: number) => turnBudget({ window: o.window, maxTokens: o.maxOutput, fixedBytes: fixed + extra, bytesPerToken: o.bytesPerToken }).raw;
  const cut = (room: number): number => {
    const tagged = msgs.map((m) => ({ role: piRole(m), m }));
    let at = msgs.length - newestFitting(tagged, room, (t) => bytes(t.m)).length;
    while (at < msgs.length - 1 && msgs[at].role !== "user") at++; // the API wants a user message first; a result cannot start without its call
    while (at < msgs.length - 1 && piRole(msgs[at]) === "toolResult") at++;
    return at;
  };
  let room = budget(0);
  if (room <= 0) return undefined;
  let at = cut(room);
  let kept = msgs.slice(at);
  if (at > 0) {
    // Hook context, loaded-tool notices and CLAUDE.md reminders live in the part that was cut: keep them when they fit.
    const { reminders, systems } = prelude(msgs, at);
    const extra = bytes(reminders) + bytes(systems);
    if (extra > 0 && budget(0) - extra > 0) {
      room = budget(extra);
      at = cut(room);
      const again = prelude(msgs, at);
      kept = msgs.slice(at);
      const user0 = { ...kept[0], content: [...again.reminders, ...blocksOf(kept[0])] };
      kept = [user0, ...again.systems, ...kept.slice(1)];
    }
  }
  if (bytes(kept) > budget(0)) return undefined;
  const p = { ...body, messages: (o.mergeSystem ?? true) ? mergeSystem(kept) : kept };
  return { body: p, sentBytes: sizeOf(p) };
}
