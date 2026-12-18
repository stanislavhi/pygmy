// Verbatim tail: the most recent completed messages; the view covers exactly the rest (amendment 1).
// The limit holds for every kind: old messages are clipped (head+tail), and those that still do not fit
// move to the view side (the tail start moves up), so view [0,s) + tail [s,total) cover each message once.
import { bytes, defuseTags, headBytes, tailBytes } from "./nodes.ts";

/** Longest a message may be in the tail once clipped (bytes, before the marker). */
export const TAIL_CLIP = 2000;
/** Slack for the <recent> tags. */
export const TAIL_WRAP = 32;
const MARK_MAX = 90; // "(clipped: N lines, X KB cut; zoom <id> 1 (pages) for full)" with its 2 newlines: N up to 10 digits, X up to 6, id up to 15
/** A cut moves to a line break only when one lies this close to it. */
const SNAP = 200;

export interface TailItem {
  id: number;
  kind: string;
  /** Shown instead of `kind`; `kind` still picks the clip pass. */
  label?: string;
  text: string;
}

export const overhead = (id: number, kind: string): number => String(id).length + kind.length + 4; // "<id> <kind>: " + "\n"
const marker = (id: number, lines: number, cut: number, last = id): string => {
  const kb = cut / 1024;
  const where = last > id ? `zoom ${id} 1 to ${last} 1 (pages)` : `zoom ${id} 1 (pages)`;
  return `(clipped: ${lines} ${lines === 1 ? "line" : "lines"}, ${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB cut; ${where} for full)`;
};

const linesIn = (s: string): number => {
  const parts = s.split("\n");
  if (parts[0] === "") parts.shift();
  if (parts[parts.length - 1] === "") parts.pop();
  return Math.max(1, parts.length);
};

/** Head of `text` in at most `max` bytes plus a marker pointing at the logged messages first..last that hold it whole. */
export function clipHead(first: number, last: number, text: string, max: number): string {
  if (bytes(text) <= max) return text;
  const room = Math.max(0, max - MARK_MAX - 24); // 24: " 1 to <last>" of a range
  let head = headBytes(text, room);
  const nl = head.lastIndexOf("\n");
  if (nl >= 0 && bytes(head.slice(nl)) <= SNAP) head = head.slice(0, nl + 1);
  const rest = text.slice(head.length);
  return `${head}${head.endsWith("\n") ? "" : "\n"}${marker(first, linesIn(rest), bytes(rest), last)}`;
}

/**
 * Head + tail of `text` in at most `max` bytes, then a marker saying how much was cut. Each cut moves to a line
 * break when one is within SNAP bytes, else stays a UTF-8 safe byte cut.
 */
export function clipTail(id: number, text: string, max: number): string {
  if (bytes(text) <= max) return text;
  let head = headBytes(text, max >> 1);
  const nl = head.lastIndexOf("\n");
  if (nl >= 0 && bytes(head.slice(nl)) <= SNAP) head = head.slice(0, nl);
  let tail = tailBytes(text, max >> 1);
  const nt = tail.indexOf("\n");
  if (nt >= 0 && bytes(tail.slice(0, nt + 1)) <= SNAP) tail = tail.slice(nt + 1);
  const middle = text.slice(head.length, text.length - tail.length);
  return `${head}\n${marker(id, linesIn(middle), bytes(middle))}\n${tail}`;
}

// Clip passes: bulk machine output first, then Pygmy's own words, the user's last.
const PASSES: string[][] = [["echo", "tool", "work"], ["pygmy", "note"], ["user"]];

/** Upper bound of the rendered size of message i in the tail after maximal clipping. */
export function tailMinSize(id: number, kind: string, size: number): number {
  return overhead(id, kind) + Math.min(size, TAIL_CLIP + MARK_MAX);
}

/** First message id of the tail. At least the previous turn if it fits; shrinks from the oldest; extends back while it fits; never below viewEnd. */
export function chooseTail(args: {
  total: number;
  prevTurnStart: number;
  viewEnd: number;
  budget: number;
  minSize: (i: number) => number; // size of message i after maximal clipping, incl. its line overhead
}): number {
  const { total, prevTurnStart, viewEnd, minSize } = args;
  const budget = args.budget - TAIL_WRAP;
  let s = Math.max(viewEnd, Math.min(prevTurnStart, total));
  let sum = 0;
  for (let i = s; i < total; i++) sum += minSize(i);
  while (s < total && sum > budget) sum -= minSize(s++); // does not fit: the oldest go to the view side
  while (s > viewEnd && sum + minSize(s - 1) <= budget) sum += minSize(--s);
  return s;
}

const shown = (x: TailItem): string => x.label ?? x.kind;
const lineBytes = (x: TailItem): number => overhead(x.id, shown(x)) + bytes(x.text);

/** Clip messages of any kind, oldest first, until the tail fits `budget` bytes (as rendered). */
export function fitTail(items: TailItem[], budget: number): TailItem[] {
  const out = items.map((x) => ({ ...x }));
  let total = out.reduce((a, x) => a + lineBytes(x), 0);
  const limit = budget - TAIL_WRAP;
  for (const kinds of PASSES) {
    for (const x of out) {
      if (total <= limit) return out;
      if (!kinds.includes(x.kind) || bytes(x.text) <= TAIL_CLIP + MARK_MAX) continue; // clipping a message only just over would not shrink it
      const before = lineBytes(x);
      x.text = clipTail(x.id, x.text, TAIL_CLIP);
      total -= before - lineBytes(x);
    }
  }
  return out;
}

/**
 * Stepped tail (C1): the tail start and which messages are clipped are frozen between jumps, so the rendered tail
 * only grows at its end and the cached prefix stays valid. `clips` holds [id, rendered line bytes] of clipped messages.
 */
export interface FrozenTail {
  s: number;
  clips: [number, number][];
  /** First message id of each content block of the tail (first = s). Block edges are frozen too: a block never changes once sent, a later turn only adds one. */
  bounds: number[];
  /** Messages below this id are in the blocks above; the next turn's new messages start the next block. */
  end: number;
  /** Tail budget the last jump used when the base budget did not fit the model's window; absent: the configured one. */
  tb?: number;
}

/** Rendered bytes of the frozen tail s..total-1: clipped lines as frozen, newer and unclipped ones as they are. */
export function frozenTailBytes(st: FrozenTail, total: number, kindOf: (i: number) => string, sizeOf: (i: number) => number): number {
  const clip = new Map(st.clips);
  let sum = TAIL_WRAP;
  for (let i = st.s; i < total; i++) sum += clip.get(i) ?? overhead(i, kindOf(i)) + sizeOf(i);
  return sum;
}

/** A saved tail state as read from disk, or undefined when it is not usable. */
export function cleanFrozenTail(v: any, count: number): FrozenTail | undefined {
  if (!v || !Number.isInteger(v.s) || v.s < 0 || v.s > count || !Array.isArray(v.clips)) return undefined;
  const clips = v.clips.filter((c: any) => Array.isArray(c) && Number.isInteger(c[0]) && c[0] >= v.s && c[0] < count && Number.isInteger(c[1]) && c[1] > 0).map((c: any) => [c[0], c[1]] as [number, number]);
  const okBounds = Array.isArray(v.bounds) && v.bounds.length > 0 && v.bounds[0] === v.s && v.bounds.every((b: any, k: number) => Number.isInteger(b) && b <= count && (k === 0 || b >= v.bounds[k - 1]));
  const okEnd = Number.isInteger(v.end) && v.end <= count && v.end >= (okBounds ? v.bounds.at(-1) : v.s);
  return { s: v.s, clips, bounds: okBounds && okEnd ? [...v.bounds] : [v.s], end: okBounds && okEnd ? v.end : count, ...(typeof v.tb === "number" && v.tb > 0 && { tb: v.tb }) };
}

/** The tail as content blocks: the opening tag and the first messages, one block per later group, then "</recent>" alone. Joined, they read like renderTail. */
export function renderTailBlocks(items: TailItem[], bounds: readonly number[]): string[] {
  const line = (x: TailItem) => defuseTags(`${x.id} ${shown(x)}: ${x.text}`) + "\n";
  const out: string[] = [];
  for (let k = 0; k < Math.max(1, bounds.length); k++) {
    const lo = bounds[k] ?? 0;
    const hi = bounds[k + 1] ?? Infinity;
    const text = (k === 0 ? "<recent>\n" : "") + items.filter((x) => x.id >= lo && x.id < hi).map(line).join("");
    if (text) out.push(text);
  }
  out.push("</recent>");
  return out;
}

export function renderTail(items: TailItem[]): string {
  if (items.length === 0) return "<recent>\n</recent>";
  return "<recent>\n" + items.map((x) => defuseTags(`${x.id} ${shown(x)}: ${x.text}`)).join("\n") + "\n</recent>";
}
