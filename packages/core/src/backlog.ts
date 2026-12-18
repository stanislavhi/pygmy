// Backlog guard (pure): may the pygmy view replace pi's context this turn?
import { View } from "./view.ts";

/** More unbuilt leaves than this before the tail: the wait for them is hopeless, so do not even try. */
export const MAX_UNBUILT_BEFORE_TAIL = 64;

export type Plan =
  | { ok: true; view: View; merges: number }
  | { ok: false; reason: "leaves" | "size"; bytes: number };

/** Total nodes of a full tree over `count` leaves (levels 0..top, floor(count / 2^l) each). */
export function totalNodes(count: number): number {
  let n = 0;
  for (let w = count; w >= 1; w = Math.floor(w / 2)) n += w;
  return n;
}

/**
 * Try the append of messages view.end..s-1 on a copy of `view`. Ok only when the result is <= view.high bytes.
 * With more than MAX_UNBUILT_BEFORE_TAIL unbuilt leaves before s the result is "leaves" without simulating
 * (placeholders would make the size look small). The caller commits `plan.view` on ok and never mutates on failure.
 */
export function planView(a: {
  view: View;
  s: number;
  sizeOf: (l: number, i: number) => number;
  canMerge: (l: number, i: number) => boolean;
  unbuiltBefore: number;
  simulate?: boolean; // false: only the leaf check (before waiting for leaves)
  extra?: number; // bytes of the <pinned> section: sent with the view, so counted against high
}): Plan {
  if (a.unbuiltBefore > MAX_UNBUILT_BEFORE_TAIL) return { ok: false, reason: "leaves", bytes: a.view.bytes(a.sizeOf) };
  const v = new View(a.view.high, a.view.low, a.view.state());
  if (a.simulate === false) return { ok: true, view: v, merges: 0 };
  const merges = v.appendRange(a.s, a.sizeOf, a.canMerge, a.extra ?? 0);
  const bytes = v.bytes(a.sizeOf) + (a.extra ?? 0);
  return bytes > v.high ? { ok: false, reason: "size", bytes } : { ok: true, view: v, merges };
}
