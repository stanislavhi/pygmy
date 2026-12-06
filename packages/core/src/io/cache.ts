// Anthropic cache marks for the view (spec 3.3).
const MAX_MARKS = 4; // Anthropic allows at most 4 cache_control breakpoints per request

type Block = Record<string, any>;

/** The <chat> view message: [first..lastWhole] plus the index of the closing block. Normal mode: it is the first message; split mode: it follows the prefix. */
function viewBlocks(payload: any, split: boolean, head?: string, closeAt?: number): { at: number; content: Block[]; close: number } | undefined {
  const msgs: any[] = payload?.messages ?? [];
  // `head` is the exact first block of this turn's view message: a user text that merely starts with "<chat>" cannot be taken for it.
  const isView = (m: any) => m?.role === "user" && Array.isArray(m.content) && m.content[0]?.type === "text" && (head !== undefined ? m.content[0].text === head : String(m.content[0].text).startsWith("<chat>"));
  const at = split ? msgs.findIndex(isView) : isView(msgs[0]) ? 0 : -1;
  if (at < 0) return undefined;
  const content: Block[] = msgs[at].content;
  // The session knows which block holds </chat>; a string search is only for callers without a session (the compactor's own requests).
  const close = closeAt !== undefined && closeAt >= 0 && closeAt < content.length ? closeAt : content.findIndex((b) => b.type === "text" && String(b.text).includes("</chat>"));
  return close < 0 ? undefined : { at, content, close };
}

/** The block that ends the prefix: the last block of the message before the view that can carry a mark (no thinking, no empty text). */
function prefixEnd(messages: any[], at: number): Block | undefined {
  const m = messages[at - 1];
  if (!m) return undefined;
  if (typeof m.content === "string") {
    if (!m.content) return undefined;
    m.content = [{ type: "text", text: m.content }];
  }
  if (!Array.isArray(m.content)) return undefined;
  for (let k = m.content.length - 1; k >= 0; k--) {
    const b = m.content[k];
    if (b?.type === "thinking" || b?.type === "redacted_thinking" || (b?.type === "text" && !b.text)) continue;
    return b;
  }
  return undefined;
}

function allBlocks(payload: any): Block[] {
  const out: Block[] = [];
  if (Array.isArray(payload.tools)) out.push(...payload.tools);
  if (Array.isArray(payload.system)) out.push(...payload.system);
  for (const m of payload.messages ?? []) if (Array.isArray(m.content)) out.push(...m.content);
  return out;
}

/**
 * Put a mark on the last whole 4-line view block, on the last tail block before "</recent>" (`tailAt`, an index into the view message), and in split mode
 * on the end of the prefix before it; then drop the earliest other marks until at most 4 remain.
 * Pi already marks tools, system (twice with OAuth) and the last message block; the system mark covers
 * tools and the identity block, so those earlier marks are the safe ones to drop. Idempotent.
 * Untouched when the payload is not an Anthropic request or caching is off (no marks present).
 */
export function markView(payload: any, split = false, head?: string, closeAt?: number, tailAt?: number): any {
  const view = viewBlocks(payload, split, head, closeAt);
  if (!view || !Array.isArray(payload.messages) || typeof payload.model !== "string") return payload;
  const blocks = allBlocks(payload);
  const existing = [...blocks].reverse().find((b) => b.cache_control)?.cache_control;
  if (!existing) return payload;
  const target = view.content[view.close - 1];
  // The docs map comes before the chat and sits in the cached prefix already: it needs no mark of its own.
  if (target && !String(target.text).startsWith("<docs-map")) target.cache_control = { ...existing };
  // Split mode: the prefix is pi's own, byte-stable text; its end is a breakpoint of its own so it stays cached when the view changes.
  const end = split ? prefixEnd(payload.messages, view.at) : undefined;
  if (end) end.cache_control = { ...existing };
  // The tail block mark is what a next turn without a jump reads: everything up to the previous turn's last tail block.
  const tailBlock = tailAt !== undefined && tailAt > view.close ? view.content[tailAt] : undefined;
  if (tailBlock?.type === "text") tailBlock.cache_control = { ...existing };
  const marked = allBlocks(payload).filter((b) => b.cache_control);
  let n = marked.length;
  for (const b of marked) {
    if (n <= MAX_MARKS) break;
    if (b === target || b === end || b === tailBlock) continue;
    delete b.cache_control;
    n--;
  }
  return payload;
}
