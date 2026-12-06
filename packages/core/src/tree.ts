// Tree of summary nodes (spec 2) plus incremental work queues (spec 4: never scan for work).
import { cleanIds } from "./ids.ts";

export const MAX_LEAF_LOOKAHEAD = 8;
/** Leaves among the last LIVE_WINDOW messages are always built first (a live turn waits for them). */
export const LIVE_WINDOW = 64;
/** More unbuilt leaves than this: ready merges go before old leaves, so the backlog shrinks bottom-up. */
export const BACKLOG_LEAVES = 64;

export interface Node {
  text: string;
  size: number;
  /** Identifiers of the messages under this node, oldest first (R2); absent in chats written before they existed. */
  ids?: string[];
}
export type Job = { kind: "leaf"; i: number } | { kind: "merge"; l: number; i: number };

export const nodeKey = (l: number, i: number): string => `${l}:${i}`;
export const span = (l: number): number => 2 ** l;
/** "id+n" name of node (l, i). */
export const nameOf = (l: number, i: number): { id: number; n: number } => ({ id: i * span(l), n: span(l) });

/** Inverse of nameOf; null when n is not a power of 2 or id is not a multiple of n. */
export function fromName(id: number, n: number): [number, number] | null {
  if (!Number.isInteger(id) || !Number.isInteger(n) || id < 0 || n < 1) return null;
  const l = Math.log2(n);
  if (!Number.isInteger(l) || id % n !== 0) return null;
  return [l, id / n];
}

const startOf = (l: number, i: number): number => i * span(l);
const readyCmp = (a: [number, number], b: [number, number]): number => startOf(a[0], a[1]) - startOf(b[0], b[1]) || a[0] - b[0];

const jobKey = (j: Job): string => (j.kind === "leaf" ? nodeKey(0, j.i) : nodeKey(j.l, j.i));

export class Tree {
  nodes = new Map<string, Node>();
  count = 0;
  private unbuilt: number[] = []; // ascending ids of leaves without a node
  private ready: [number, number][] = []; // merge nodes whose halves are built (lazy-pruned), oldest first
  private busy = new Set<string>();
  private parked = new Set<string>(); // failed; retried at the next message
  /** A turn waits for every leaf with id < wanted: those go before ready merges, whatever the backlog. */
  wanted: number | undefined;
  /** Message timestamps in ms by message id, for the date prefix of coarse lines; the owner fills it (empty: no prefix). */
  times: number[] = [];

  /** One-pass rebuild of the queues from persisted nodes. */
  static restore(count: number, records: { l: number; i: number; text: string; size: number; ids?: string[] }[]): Tree {
    const t = new Tree();
    for (const r of records) t.nodes.set(nodeKey(r.l, r.i), { text: r.text, size: r.size, ids: cleanIds(r.ids) });
    t.count = count;
    for (let i = 0; i < count; i++) if (!t.nodes.has(nodeKey(0, i))) t.unbuilt.push(i);
    for (const r of records) {
      if (r.i % 2 === 0 && t.nodes.has(nodeKey(r.l, r.i + 1)) && !t.nodes.has(nodeKey(r.l + 1, r.i / 2)))
        t.ready.push([r.l + 1, r.i / 2]);
    }
    t.ready.sort(readyCmp);
    return t;
  }

  addMessage(): number {
    this.unbuilt.push(this.count);
    this.parked.clear();
    return this.count++;
  }

  get(l: number, i: number): Node | undefined {
    return this.nodes.get(nodeKey(l, i));
  }
  isBuilt(l: number, i: number): boolean {
    return this.nodes.has(nodeKey(l, i));
  }

  markBuilt(l: number, i: number, node: Node): boolean {
    const k = nodeKey(l, i);
    if (l === 0) {
      const at = this.unbuilt.indexOf(i); // idempotent: a leaf that already has a node never stays unbuilt
      if (at >= 0) this.unbuilt.splice(at, 1);
    }
    if (this.nodes.has(k)) return false;
    this.nodes.set(k, node);
    const sib = i % 2 === 0 ? i + 1 : i - 1;
    if (this.nodes.has(nodeKey(l, sib))) this.addReady([l + 1, Math.floor(i / 2)]);
    return true;
  }

  private addReady(m: [number, number]): void {
    let lo = 0;
    let hi = this.ready.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (readyCmp(this.ready[mid], m) < 0) lo = mid + 1;
      else hi = mid;
    }
    if (this.ready[lo] && readyCmp(this.ready[lo], m) === 0) return;
    this.ready.splice(lo, 0, m);
  }

  pendingLeaves(): number {
    return this.unbuilt.length;
  }
  pendingMerges(): number {
    return this.ready.filter(([l, i]) => !this.isBuilt(l, i)).length;
  }
  /** Number of unbuilt leaves with id < s. */
  unbuiltBefore(s: number): number {
    let n = 0;
    for (const i of this.unbuilt) {
      if (i >= s) break;
      n++;
    }
    return n;
  }
  /** True when nothing runs and every unbuilt leaf in the start window before s is parked: waiting would be useless. */
  stuckBefore(s: number): boolean {
    if (this.busy.size > 0) return false;
    let seen = 0;
    for (const i of this.unbuilt.slice(0, MAX_LEAF_LOOKAHEAD)) {
      if (i >= s) break;
      seen++;
      if (!this.parked.has(nodeKey(0, i))) return false;
    }
    return seen > 0;
  }
  unpark(): void {
    this.parked.clear();
  }

  /**
   * Up to `limit` startable jobs. Without a leaf backlog: leaves with < 8 unbuilt before them, then ready merges.
   * With one (> BACKLOG_LEAVES unbuilt): live leaves (last LIVE_WINDOW messages, same 8-wide window), then ready
   * merges oldest first, then the oldest leaves (8-wide window). While `wanted` is set, its leaves go first of all.
   */
  nextJobs(limit: number): Job[] {
    const out: Job[] = [];
    const seen = new Set<string>();
    const add = (job: Job): void => {
      const k = jobKey(job);
      if (out.length < limit && !seen.has(k) && !this.busy.has(k) && !this.parked.has(k)) {
        seen.add(k);
        out.push(job);
      }
    };
    const leaves = (from: number): void => {
      for (let r = from; r < Math.min(from + MAX_LEAF_LOOKAHEAD, this.unbuilt.length); r++) add({ kind: "leaf", i: this.unbuilt[r] });
    };
    if (this.wanted !== undefined) {
      const w = this.wanted;
      for (let r = 0; r < Math.min(MAX_LEAF_LOOKAHEAD, this.unbuilt.length) && this.unbuilt[r] < w; r++) add({ kind: "leaf", i: this.unbuilt[r] });
    }
    const backlog = this.unbuilt.length > BACKLOG_LEAVES;
    if (backlog) {
      let lo = 0;
      let hi = this.unbuilt.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.unbuilt[mid] < this.count - LIVE_WINDOW) lo = mid + 1;
        else hi = mid;
      }
      leaves(lo);
    } else leaves(0);
    let r = 0;
    const kept: [number, number][] = [];
    for (; r < this.ready.length && out.length < limit; r++) {
      const [l, i] = this.ready[r];
      if (this.isBuilt(l, i)) continue; // drop finished entries
      kept.push([l, i]);
      add({ kind: "merge", l, i });
    }
    this.ready.splice(0, r, ...kept);
    if (backlog) leaves(0);
    return out;
  }

  /** Up to `limit` unbuilt leaves of the last LIVE_WINDOW messages, newest first. */
  nextLiveLeaves(limit: number): Job[] {
    const out: Job[] = [];
    for (let r = this.unbuilt.length - 1; r >= 0 && out.length < limit; r--) {
      const i = this.unbuilt[r];
      if (i < this.count - LIVE_WINDOW) break;
      const k = nodeKey(0, i);
      if (!this.busy.has(k) && !this.parked.has(k)) out.push({ kind: "leaf", i });
    }
    return out;
  }

  start(job: Job): void {
    this.busy.add(jobKey(job));
  }
  finish(job: Job): void {
    this.busy.delete(jobKey(job));
  }
  fail(job: Job): void {
    this.busy.delete(jobKey(job));
    this.parked.add(jobKey(job));
  }
  busyCount(): number {
    return this.busy.size;
  }
}
