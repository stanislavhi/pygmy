// The messages of the current turn (pure): where it starts in pi's transcript, and the in-turn byte cap.
import { bytes, clipHeadTail } from "./nodes.ts";
import { clipHead } from "./tail.ts";

export interface TurnStart {
  ts?: number;
}

/** Index in `messages` where the current turn starts; fixes the turn's user message on the first call. */
export function sliceTurn(messages: any[], start: TurnStart): number {
  if (start.ts === undefined) {
    let k = messages.length - 1;
    while (k > 0 && messages[k].role !== "user") k--;
    start.ts = messages[k]?.timestamp;
    return Math.max(0, k);
  }
  const at = messages.findIndex((m) => m.role === "user" && m.timestamp === start.ts);
  if (at >= 0) return at;
  // Pi compacted in the turn and the user message went into the summary: keep the summary and what follows.
  for (let k = messages.length - 1; k >= 0; k--) if (messages[k].role === "compactionSummary") return k;
  return 0;
}

const blocks = (m: any): any[] => (Array.isArray(m?.content) ? m.content : []);

/** Counted per image: its data is base64 of a picture whose cost is in tokens, not bytes. A provider charges up to ~1,600 tokens for one; at ~3 bytes per token that is ~5 KB. A fixed value, because the measured bytes-per-token is itself calibrated from these counts. */
export const IMAGE_BYTES = 5 * 1024;

/** UTF-8 bytes of the content a message sends: text, tool-call name+input, tool-result text, thinking (text and signature or redacted payload), images. */
export function messageBytes(m: any): number {
  if (typeof m?.content === "string") return bytes(m.content);
  let n = 0;
  for (const b of blocks(m)) {
    if (b?.type === "text") n += bytes(String(b.text ?? ""));
    else if (b?.type === "toolCall") n += bytes(String(b.name ?? "")) + bytes(JSON.stringify(b.arguments ?? {}));
    else if (b?.type === "thinking") n += bytes(String(b.thinking ?? "")) + bytes(String(b.thinkingSignature ?? ""));
    else if (b?.type === "redacted_thinking") n += bytes(String(b.data ?? b.thinkingSignature ?? ""));
    else if (b?.type === "image") n += IMAGE_BYTES;
  }
  return n;
}

/** Decisions made so far in this turn; they only grow (monotonic). */
export interface CapState {
  results: Map<string, string>; // toolCallId -> replacement text
  clips: Map<string, any>; // "ts:block" -> replacement text (assistant text) or arguments (tool call)
  user?: { ts: unknown; content: any[] }; // the turn's user message, clipped to its head
}
export const newCapState = (): CapState => ({ results: new Map(), clips: new Map() });

/** Smallest head of an oversized user message that is still sent. */
const USER_MIN = 4096;

const userText = (m: any): string =>
  typeof m?.content === "string" ? m.content : blocks(m).filter((b) => b?.type === "text").map((b) => b.text).join("\n");

const CLIP = 1500;
const clipKey = (m: any, b: number): string => `${m.timestamp}:${b}`;

function applyState(current: any[], st: CapState): any[] {
  return current.map((m, k) => {
    if (k === 0) return st.user && m?.role === "user" && m.timestamp === st.user.ts ? { ...m, content: st.user.content } : m;
    if (m?.role === "toolResult" && st.results.has(m.toolCallId)) return { ...m, content: [{ type: "text", text: st.results.get(m.toolCallId) }] };
    if (m?.role === "assistant" && Array.isArray(m.content) && m.content.some((_: any, b: number) => st.clips.has(clipKey(m, b)))) {
      return {
        ...m,
        content: m.content.map((blk: any, b: number) => {
          const c = st.clips.get(clipKey(m, b));
          if (c === undefined) return blk;
          return blk.type === "toolCall" ? { ...blk, arguments: c } : { ...blk, text: c };
        }),
      };
    }
    return m;
  });
}

/**
 * Keep one long turn under `cap` bytes. Order: replace old tool results with their node (zoom id), then clip
 * older assistant text and tool-call inputs (head+tail). Never the last 2 results. The user message (index 0) only
 * as a last resort: its head plus a pointer to the logged messages `userIds` gives, which hold it whole.
 * Decisions are stored in `st` and applied again on every call, so a replaced result stays replaced.
 */
export function capTurn(
  current: any[],
  cap: number,
  st: CapState,
  zoomNode: (toolCallId: string) => { id: number; text: string } | undefined,
  userIds: (m: any) => { first: number; last: number } | undefined = () => undefined,
): any[] {
  let out = applyState(current, st);
  const total = () => out.reduce((a, m) => a + messageBytes(m), 0);
  if (total() <= cap) return out;
  const resultIdx = out.map((m, k) => (m?.role === "toolResult" ? k : -1)).filter((k) => k >= 0);
  for (const k of resultIdx.slice(0, -2)) {
    if (total() <= cap) return out;
    const m = out[k];
    if (st.results.has(m.toolCallId)) continue;
    const z = zoomNode(m.toolCallId);
    if (!z) continue;
    st.results.set(m.toolCallId, `${z.text} (zoom ${z.id} 1 for full)`);
    out = applyState(current, st);
  }
  if (total() <= cap) return out;
  // Still over: clip older assistant text and tool-call inputs, oldest first; keep the last assistant message whole.
  const lastAssistant = out.map((m) => m?.role).lastIndexOf("assistant");
  for (let k = 1; k < lastAssistant; k++) {
    const m = current[k];
    if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (let b = 0; b < m.content.length; b++) {
      if (total() <= cap) return out;
      const blk = m.content[b];
      const key = clipKey(m, b);
      if (st.clips.has(key)) continue;
      if (blk.type === "text" && bytes(blk.text) > CLIP) st.clips.set(key, clipHeadTail(blk.text, CLIP, "(clipped)"));
      else if (blk.type === "toolCall") {
        const json = JSON.stringify(blk.arguments ?? {});
        if (bytes(json) > CLIP) st.clips.set(key, { clipped: clipHeadTail(json, CLIP, "(clipped)") });
      } else continue;
      out = applyState(current, st);
    }
  }
  if (total() <= cap) return out;
  // Pi compaction is off while the view is sent, so an oversized paste would otherwise go to the provider whole and fail there.
  const u = current[0];
  const ids = u?.role === "user" && !st.user ? userIds(u) : undefined;
  if (ids) {
    const max = Math.max(USER_MIN, cap - (total() - messageBytes(out[0])) - blocks(u).filter((b) => b?.type === "image").length * IMAGE_BYTES);
    const text = clipHead(ids.first, ids.last, userText(u), max);
    st.user = { ts: u.timestamp, content: [{ type: "text", text }, ...blocks(u).filter((b) => b?.type === "image")] };
    out = applyState(current, st);
  }
  return out;
}
