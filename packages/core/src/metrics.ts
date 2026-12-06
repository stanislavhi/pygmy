// Metrics (0): record shapes and summaries, no text of the chat ever.
export interface CallMetric {
  at: string;
  job: "leaf" | "merge";
  l: number;
  i: number;
  ms: number;
  stopReason: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
export interface TurnMetric {
  at: string;
  cacheRead: number;
  cacheWrite: number;
  input: number;
  viewChanged: boolean;
  tailStartChanged: boolean;
  budgetFallback?: true; // the turn used pi's own context: the fixed part left less than the floor for the turn
}
export type Metric = CallMetric | TurnMetric;

const num = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : 0);

export function callMetric(a: { job: "leaf" | "merge"; l: number; i: number; ms: number; stopReason?: string; usage?: any }): CallMetric {
  const u = a.usage ?? {};
  return {
    at: new Date().toISOString(),
    job: a.job,
    l: a.l,
    i: a.i,
    ms: Math.round(a.ms),
    stopReason: /^[a-zA-Z_]{1,20}$/.test(a.stopReason ?? "") ? a.stopReason! : "unknown",
    input: num(u.input),
    output: num(u.output),
    cacheRead: num(u.cacheRead),
    cacheWrite: num(u.cacheWrite),
  };
}

/** Nearest-rank percentile (p in 0..100) of `values`; NaN when empty. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

export const isCall = (m: Metric): m is CallMetric => "job" in m;

/** p50/p95 call ms per job over the last `n` calls of each kind; cache-read share over the last `n` main turns. */
export function summarize(all: readonly Metric[], n = 200): { leaf: { n: number; p50: number; p95: number }; merge: { n: number; p50: number; p95: number }; turns: number; cacheShare: number } {
  const calls = all.filter(isCall);
  const row = (job: "leaf" | "merge") => {
    const ms = calls.filter((c) => c.job === job).slice(-n).map((c) => c.ms);
    return { n: ms.length, p50: percentile(ms, 50), p95: percentile(ms, 95) };
  };
  const turns = all.filter((m): m is TurnMetric => !isCall(m) && !(m as TurnMetric).budgetFallback).slice(-n);
  const read = turns.reduce((s, t) => s + t.cacheRead, 0);
  const total = turns.reduce((s, t) => s + t.cacheRead + t.cacheWrite + t.input, 0);
  return { leaf: row("leaf"), merge: row("merge"), turns: turns.length, cacheShare: total > 0 ? read / total : NaN };
}

export function formatSummary(s: ReturnType<typeof summarize>): string[] {
  const f = (r: { n: number; p50: number; p95: number }) => (r.n ? `p50 ${r.p50} ms, p95 ${r.p95} ms (${r.n} calls)` : "no calls");
  return [`call time leaf: ${f(s.leaf)}`, `call time merge: ${f(s.merge)}`, `main-turn cache-read share: ${s.turns ? `${(s.cacheShare * 100).toFixed(1)}% (${s.turns} turns)` : "no turns"}`];
}
