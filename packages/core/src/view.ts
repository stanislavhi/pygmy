// The view: lines [l, i] covering messages 0..end-1, merged by due-order in sawtooth batches (spec 3.2).
import { span } from "./tree.ts";

export type Line = [number, number];
export type DueFn = (l: number, i: number, total: number) => number;

/** Age of the pair starting at (l, i), in units of its own line size, measured from its LAST message. */
export const dueLast: DueFn = (l, i, total) => (total - ((i + 2) * span(l) - 1)) / span(l);
/** Wrong variant (spec 3.2): measured from the pair's first message. */
export const dueFirst: DueFn = (l, i, total) => (total - i * span(l)) / span(l);

/** Index of the first line of the most due mergeable pair (ties: oldest), or -1. */
export function pickMerge(
  lines: Line[],
  total: number,
  canMerge: (l: number, i: number) => boolean,
  due: DueFn = dueLast,
): number {
  let best = -1;
  let bestDue = -Infinity;
  for (let x = 0; x + 1 < lines.length; x++) {
    const [l, i] = lines[x];
    const [l2, i2] = lines[x + 1];
    if (l !== l2 || i % 2 !== 0 || i2 !== i + 1 || !canMerge(l + 1, i / 2)) continue;
    const d = due(l, i, total);
    if (d > bestDue) {
      bestDue = d;
      best = x;
    }
  }
  return best;
}

export interface ViewState {
  lines: Line[];
  end: number;
  draining: boolean;
}

export class View {
  lines: Line[] = [];
  end = 0;
  draining = false;
  high: number;
  low: number;

  constructor(high: number, low: number, state?: ViewState) {
    this.high = high;
    this.low = low;
    if (state) {
      this.lines = state.lines.map((x) => [x[0], x[1]] as Line);
      this.end = state.end;
      this.draining = state.draining;
    }
  }

  state(): ViewState {
    return { lines: this.lines, end: this.end, draining: this.draining };
  }

  bytes(sizeOf: (l: number, i: number) => number): number {
    let b = 0;
    for (const [l, i] of this.lines) b += sizeOf(l, i);
    return b;
  }

  mergeAt(x: number): void {
    const [l, i] = this.lines[x];
    this.lines.splice(x, 2, [l + 1, i / 2]);
  }

  /** Merge most-due pairs down to `low`; returns the number of merges. Stops when no parent is built. */
  drain(sizeOf: (l: number, i: number) => number, canMerge: (l: number, i: number) => boolean): number {
    return this.drainFrom(this.bytes(sizeOf), sizeOf, canMerge).merges;
  }

  /** drain() with the current byte total given (callers that track it avoid an O(lines) re-measure). */
  private drainFrom(b: number, sizeOf: (l: number, i: number) => number, canMerge: (l: number, i: number) => boolean, extra = 0): { merges: number; bytes: number } {
    let merges = 0;
    while (b + extra > this.low) {
      const x = pickMerge(this.lines, this.end, canMerge);
      if (x < 0) break;
      const [l, i] = this.lines[x];
      b -= sizeOf(l, i) + sizeOf(l, i + 1);
      this.mergeAt(x);
      b += sizeOf(l + 1, i / 2);
      merges++;
    }
    this.draining = b + extra > this.low;
    return { merges, bytes: b };
  }

  /** Append message i's line. Merges only when over `high`, or while a batch is unfinished. Returns merges done. */
  append(i: number, sizeOf: (l: number, i: number) => number, canMerge: (l: number, i: number) => boolean): number {
    if (i !== this.end) throw new Error(`view append out of order: ${i} != ${this.end}`);
    this.lines.push([0, i]);
    this.end = i + 1;
    if (!this.draining && this.bytes(sizeOf) > this.high) this.draining = true;
    return this.draining ? this.drain(sizeOf, canMerge) : 0;
  }

  /**
   * append() of messages end..to-1 with the byte total kept incrementally (O(lines + appends), not O(lines x appends)).
   * Ends with a drain when still over `high` or a batch is unfinished, so it also works when nothing is appended:
   * nodes built since the view was saved may have made it too big. `extra` is what is sent beside the view lines
   * (the pinned section): it counts toward high and low.
   */
  appendRange(to: number, sizeOf: (l: number, i: number) => number, canMerge: (l: number, i: number) => boolean, extra = 0): number {
    let b = this.bytes(sizeOf);
    let merges = 0;
    const step = () => {
      const r = this.drainFrom(b, sizeOf, canMerge, extra);
      merges += r.merges;
      b = r.bytes;
    };
    while (this.end < to) {
      this.lines.push([0, this.end]);
      b += sizeOf(0, this.end++);
      if (!this.draining && b + extra > this.high) this.draining = true;
      if (this.draining) step();
    }
    if (b + extra > this.high) this.draining = true;
    if (this.draining) step();
    return merges;
  }

  /** Lines wholly inside messages 0..e-1. */
  before(e: number): Line[] {
    const out: Line[] = [];
    for (const ln of this.lines) {
      if ((ln[1] + 1) * span(ln[0]) > e) break;
      out.push(ln);
    }
    return out;
  }
}

/** A saved view is sane when its lines cover exactly 0..end-1 in order, and end <= count. */
export function validViewState(s: any, count: number): s is ViewState {
  if (!s || !Array.isArray(s.lines) || !Number.isInteger(s.end) || s.end < 0 || s.end > count) return false;
  let next = 0;
  for (const ln of s.lines) {
    if (!Array.isArray(ln) || !Number.isInteger(ln[0]) || !Number.isInteger(ln[1]) || ln[0] < 0 || ln[1] < 0) return false;
    if (ln[1] * span(ln[0]) !== next) return false;
    next += span(ln[0]);
  }
  return next === s.end;
}
