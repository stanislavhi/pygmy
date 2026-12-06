// Pure compactor policy: thinking level per job (C6) and idle-only gating (C4).
const ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Reasoning level to ask for: `want` when supported, else the nearest lower supported one; undefined = no reasoning. */
export function pickThinking(supported: readonly string[], want: string): string | undefined {
  const w = ORDER.indexOf(want);
  for (let k = w; k >= 1; k--) if (supported.includes(ORDER[k])) return ORDER[k];
  if (supported.includes("off")) return undefined;
  const above = ORDER.slice(1).find((l) => supported.includes(l)); // nothing lower and off is not allowed: the lowest there is
  return above;
}

export const thinkingFor = (job: "leaf" | "merge"): string => (job === "merge" ? "high" : "medium");

/**
 * What may start now. Idle, or a turn waiting on leaves: everything, at full concurrency. While the main agent
 * streams: at most one job, a leaf of the live window (newest first), so the next turn finds its recent leaves built.
 * `urgent` (the session is catching up, or the view is over its high mark and needs merges) also gets everything.
 */
export function startMode(s: { streaming: boolean; waiting: boolean; urgent?: boolean }): "all" | "live" {
  return s.streaming && !s.waiting && !s.urgent ? "live" : "all";
}
export const STREAMING_CONCURRENCY = 1;
