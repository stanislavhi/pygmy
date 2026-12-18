// Split mode (pure): a resumed session with pre-pygmy history keeps pi's own view of it up to a boundary; pygmy covers only what comes after.
export interface Boundary {
  /** Id of the last transcript entry when split mode began. */
  id: string;
  /** Its timestamp (ms). */
  ts: number;
}

/** sessions.json holds `sessionId -> mark (number)`; the boundary of a session lives next to it under this key. */
export const boundaryKey = (sessionId: string): string => `${sessionId}#boundary`;

export function parseBoundary(v: unknown): Boundary | undefined {
  const b = v as any;
  return b && typeof b.id === "string" && typeof b.ts === "number" && Number.isFinite(b.ts) ? { id: b.id, ts: b.ts } : undefined;
}

/** An existing boundary is reused and never moved; otherwise the last entry of the branch (undefined if it is empty or has no usable id/timestamp). */
export function selectBoundary(branch: any[], existing: Boundary | undefined): Boundary | undefined {
  if (existing) return existing;
  const last = branch[branch.length - 1];
  return parseBoundary({ id: last?.id, ts: Date.parse(last?.timestamp) });
}

/**
 * Split pi's message list at the boundary. Messages carry no entry ids in the context event (only role/timestamp), so the
 * rule is by time: the prefix is the leading run of messages that are a pi compaction summary (always prefix, whatever its
 * timestamp) or have timestamp <= boundary.ts; the first other message starts the suffix.
 * A message without a numeric timestamp counts as prefix.
 */
export function partitionContext<T extends { role?: string; timestamp?: unknown }>(messages: T[], boundaryTs: number): { prefix: T[]; suffix: T[] } {
  let k = 0;
  while (k < messages.length) {
    const m = messages[k];
    const ts = Number(m?.timestamp);
    if (m?.role !== "compactionSummary" && typeof m?.timestamp === "number" && Number.isFinite(ts) && ts > boundaryTs) break;
    k++;
  }
  return { prefix: messages.slice(0, k), suffix: messages.slice(k) };
}

interface Projected {
  sourceEntry: { id: string; type: string };
  messages: any[];
}

/**
 * The prefix as pi's own projection (`sessionManager.buildSessionProjection().entries`, each entry with its messages) sees it:
 * the leading run of entries that are compaction entries or sit at or before the boundary entry on the branch (`getBranch()` ids).
 * Decided by entry position, not by time, so a backwards clock cannot move a message across the boundary.
 * undefined when the boundary entry is not on the branch.
 */
export function projectedPrefix(entries: Projected[], branchIds: string[], boundaryId: string): any[] | undefined {
  const at = new Map(branchIds.map((id, k) => [id, k]));
  const b = at.get(boundaryId);
  if (b === undefined) return undefined;
  const out: any[] = [];
  for (const e of entries) {
    if (e.messages.length === 0) continue;
    const k = at.get(e.sourceEntry.id);
    if (e.sourceEntry.type !== "compaction" && (k === undefined || k > b)) break;
    out.push(...e.messages);
  }
  return out;
}

const same = (a: any, b: any): boolean => a?.role === b?.role && a?.timestamp === b?.timestamp;

/** Prefix by entry position when the context event's messages start with exactly pi's projected prefix; otherwise (another handler edited the list) by time. */
export function splitContext<T extends { role?: string; timestamp?: unknown }>(messages: T[], projected: any[] | undefined, boundaryTs: number): { prefix: T[]; suffix: T[] } {
  if (projected && projected.length <= messages.length && projected.every((m, k) => same(m, messages[k]))) return { prefix: messages.slice(0, projected.length), suffix: messages.slice(projected.length) };
  return partitionContext(messages, boundaryTs);
}

/**
 * The newest suffix messages that fit `budget` bytes, for a turn that cannot use the pygmy view. The slice never starts on a tool
 * result (its call would be cut off) and never loses the current turn's user message.
 */
export function newestFitting<T extends { role?: string }>(suffix: T[], budget: number, sizeOf: (m: T) => number): T[] {
  let k = suffix.length;
  let used = 0;
  while (k > 0 && used + sizeOf(suffix[k - 1]) <= budget) used += sizeOf(suffix[--k]);
  while (k < suffix.length && suffix[k].role === "toolResult") k++;
  let turn = suffix.length - 1;
  while (turn > 0 && suffix[turn].role !== "user") turn--;
  return suffix.slice(Math.min(k, Math.max(0, turn)));
}

/** Messages pi would summarize that belong to the prefix; post-boundary raw messages are in the pygmy log and must not reach the summarizer. */
export function limitToPrefix<T extends { role?: string; timestamp?: unknown }>(toSummarize: T[], projected: any[] | undefined, boundaryTs: number): T[] {
  if (!projected) return partitionContext(toSummarize, boundaryTs).prefix;
  const keys = new Set(projected.map((p) => `${p.role}:${p.timestamp}`));
  return toSummarize.filter((m) => m.role === "compactionSummary" || keys.has(`${m.role}:${m.timestamp}`));
}
