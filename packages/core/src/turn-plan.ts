import { createHash } from "node:crypto";
import { planView } from "./backlog.ts";
import { FLOOR } from "./budget.ts";
import { nowLine } from "./dates.ts";
import { renderBlocks, viewLine, viewLineBytes } from "./render.ts";
import { TAIL_CLIP, chooseTail, clipTail, fitTail, frozenTailBytes, overhead, renderTailBlocks, tailMinSize, type FrozenTail } from "./tail.ts";
import type { Tree } from "./tree.ts";
import type { View } from "./view.ts";


const MIN_TAIL = 32 * 1024; // a budget-driven shrink never goes below this

export interface BudgetInfo {
  bytes: number;
  raw: number;
  fits: boolean;
  reserve: number;
  bytesPerToken: number;
  fixedBytes: number;
  viewBytes: number;
}

export interface TurnPlanInput {
  total: number;
  prevTurn: number;
  forceTb: number | undefined; // a smaller tail budget asked for by an earlier "retry"
  canShrink: boolean;
  allowWait: boolean;
  tailBytes: number;
  tailStep: number;
  view: View;
  tailState: FrozenTail | undefined;
  tree: Tree;
  kinds: ArrayLike<string>;
  sizes: ArrayLike<number>;
  readMessage: (i: number) => { kind: string; text: string } | undefined;
  /** Display name of a stored kind (the agent's label); the identity when absent. */
  label?: (kind: string) => string;
  pinned: string;
  docsBlock: string;
  extraFixed: number; // client bytes that count against the budget besides view, pinned, tail and docs
  refused: string | undefined;
  hasUpstream: boolean;
  nowMs: number;
  lastViewHash: string | undefined;
  lastTailStart: number | undefined;
  /** Budget of a fixed part of `fixed` bytes (view included); `viewEnd` anchors it; `changed`: the view was merged by this plan. */
  budget: (fixed: number, s: number, viewEnd: number, changed: boolean) => BudgetInfo;
}

export type TurnPlan =
  | { kind: "retry"; tb: number }
  | { kind: "wait"; s: number }
  | { kind: "fallback"; reason: "leaves" | "size"; refused?: string }
  | { kind: "budget"; budget: BudgetInfo }
  | {
      kind: "ok";
      s: number;
      view: View;
      merges: number;
      tailState: FrozenTail;
      blocks: string[];
      viewClose: number;
      tailAt: number;
      hash: string;
      viewChanged: boolean;
      tailJumped: boolean;
      budget: BudgetInfo;
    };

/** One build of a turn's view and tail. Pure: it reads its input and returns what the caller must commit. */
export function planTurn(a: TurnPlanInput): TurnPlan {
  const { total, tree, view } = a;
  const label = a.label ?? ((k: string) => k);
  const sizeOf = (l: number, i: number): number => viewLineBytes(tree, l, i);
  const canMerge = (l: number, i: number): boolean => tree.isBuilt(l, i);
  const base = a.tailBytes;
  const step = a.tailStep;
  const st = a.tailState;
  const frozen = a.forceTb === undefined && step > 0 && st && st.s <= total && st.end <= total && st.s >= view.end && frozenTailBytes(st, total, (i) => label(a.kinds[i]), (i) => a.sizes[i]) <= (st.tb ?? base) + step ? st : undefined;
  const jumpBudget = a.forceTb ?? base;
  const s = frozen ? frozen.s : chooseTail({ total, prevTurnStart: Math.min(a.prevTurn, total), viewEnd: view.end, budget: jumpBudget, minSize: (i) => tailMinSize(i, label(a.kinds[i]), a.sizes[i]) });
  const items = [];
  for (let i = s; i < total; i++) {
    const m = a.readMessage(i);
    if (m) items.push({ id: i, kind: m.kind, label: label(m.kind), text: m.text });
  }
  let shown;
  let next: FrozenTail;
  if (frozen) {
    const clipped = new Set(frozen.clips.map((c) => c[0]));
    shown = items.map((x) => (clipped.has(x.id) ? { ...x, text: clipTail(x.id, x.text, TAIL_CLIP) } : x));
    // New messages go in a block of their own: the blocks sent before stay as they were.
    next = total > frozen.end ? { ...frozen, bounds: [...frozen.bounds, frozen.end], end: total } : frozen;
  } else {
    shown = fitTail(items, jumpBudget);
    const clips: [number, number][] = [];
    shown.forEach((x, k) => x.text !== items[k].text && clips.push([x.id, overhead(x.id, x.label ?? x.kind) + Buffer.byteLength(x.text)]));
    next = { s, clips, bounds: [s], end: total, ...(a.forceTb !== undefined && { tb: a.forceTb }) };
  }
  const tailBlocks = renderTailBlocks(shown, next.bounds);
  // After the last cache mark and rebuilt every turn anyway, so the clock costs no cache.
  tailBlocks[tailBlocks.length - 1] += `\n${nowLine(a.nowMs)}`;
  const tailBytes = tailBlocks.reduce((x, b) => x + Buffer.byteLength(b, "utf8"), 0);
  const pinnedBytes = Buffer.byteLength(a.pinned, "utf8");
  const fixedWith = (viewBytes: number) => viewBytes + pinnedBytes + tailBytes + Buffer.byteLength(a.docsBlock, "utf8") + a.extraFixed;
  let lastBudget: BudgetInfo | undefined;
  // false: fits. A number: build again with that tail budget. -1: no smaller tail helps.
  const tooBig = (viewBytes: number, changed = false, viewEnd = view.end): number | false => {
    const b = a.budget(fixedWith(viewBytes), s, viewEnd, changed);
    if (b.fits) return false;
    const target = Math.max(MIN_TAIL, Math.min(base, tailBytes - (FLOOR - b.raw) - 4096 - step)); // leave room for the step: the next turns append without a jump
    if (a.canShrink && tailBytes > MIN_TAIL && target < tailBytes) return target;
    lastBudget = b;
    return -1;
  };
  const budgetOut = (): TurnPlan => ({ kind: "budget", budget: lastBudget! });
  const ask = (simulate: boolean) => planView({ view, s, sizeOf, canMerge, unbuiltBefore: tree.unbuiltBefore(s), simulate, extra: pinnedBytes });
  const key = `${view.end}:${s}:${tree.nodes.size}:${pinnedBytes}:${createHash("sha1").update(a.pinned).digest("hex").slice(0, 8)}`;
  if (a.refused === key) return { kind: "fallback", reason: "size" }; // nothing changed since the last refusal: skip the O(appends) simulation
  if (!ask(false).ok) return { kind: "fallback", reason: "leaves" }; // hopeless backlog: do not wait for it
  const early = tooBig(Math.min(view.bytes(sizeOf), view.low));
  if (early !== false) return early === -1 ? budgetOut() : { kind: "retry", tb: early };
  const waiting = tree.unbuiltBefore(s) > 0;
  if (waiting && !ask(true).ok) return { kind: "fallback", reason: "size", refused: key }; // placeholders only shrink lines, so waiting cannot help
  if (waiting && a.allowWait && a.hasUpstream) return { kind: "wait", s };
  const plan = ask(true); // on a copy: a refused plan leaves the saved view untouched
  if (!plan.ok) return { kind: "fallback", reason: "size", refused: key };
  const late = tooBig(plan.view.bytes(sizeOf), plan.merges > 0);
  if (late !== false) return late === -1 ? budgetOut() : { kind: "retry", tb: late };
  const lines = plan.view.lines.map(([l, i]) => viewLine(tree, l, i));
  const { blocks } = renderBlocks(lines);
  const lead = a.docsBlock ? 1 : 0;
  const texts = [...(a.docsBlock ? [a.docsBlock] : []), ...blocks, ...(a.pinned ? [a.pinned] : []), ...tailBlocks];
  const hash = createHash("sha1").update(a.pinned).update(blocks.join("\0")).digest("hex");
  return {
    kind: "ok",
    s,
    view: plan.view,
    merges: plan.merges,
    tailState: next,
    blocks: texts,
    viewClose: lead + blocks.length - 1,
    tailAt: texts.length - 2,
    hash,
    viewChanged: hash !== a.lastViewHash,
    tailJumped: s !== a.lastTailStart,
    budget: a.budget(fixedWith(plan.view.bytes(sizeOf)), s, plan.view.end, plan.merges > 0),
  };
}
