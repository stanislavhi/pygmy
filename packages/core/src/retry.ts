// Rate-limit handling and error classification (pure): which errors are "slow down", how long to wait, and the
// fixed-vocabulary description of an error that may be written to disk (never provider text).
export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_CAP_MS = 60_000;
/** Total rate-limit wait one job may spend before it is parked. */
export const RATE_LIMIT_BUDGET_MS = 30 * 60_000;

export const ERR_CLASSES = ["rate_limit", "overloaded", "timeout", "context_length", "auth", "provider_mismatch", "empty_reply", "refused", "too_long", "other"] as const;
export type ErrClass = (typeof ERR_CLASSES)[number];
export interface ErrInfo {
  cls: ErrClass;
  status?: number;
  type?: string;
}
const ERR_TYPES = new Set([
  "rate_limit_error", "overloaded_error", "invalid_request_error", "authentication_error", "permission_error", "not_found_error",
  "api_error", "timeout_error", "request_too_large", "insufficient_quota", "rate_limit_exceeded", "context_length_exceeded", "server_error", "quota",
]);

/** The compactor must stop for a while (not a failed try): provider switch or a quota error. */
export class PauseError extends Error {
  cls: ErrClass;
  constructor(cls: ErrClass, message: string) {
    super(message);
    this.cls = cls;
  }
}

const msgOf = (e: unknown): string => String((e as any)?.message ?? e ?? "");

/** Quota/billing errors: retrying cannot help (they often arrive as 429 too). */
export function isQuota(e: unknown): boolean {
  return /insufficient_quota|exceeded your current quota|quota exceeded|credit balance is too low|out of credits|billing/i.test(msgOf(e));
}

export function isRateLimit(e: unknown): boolean {
  if (isQuota(e)) return false;
  const x = e as any;
  if (x?.status === 429 || x?.statusCode === 429) return true;
  return /\b(429|529)\b|rate[ _-]?limit|overloaded|too many requests/i.test(msgOf(e));
}

/** Status code, error type (from a fixed list) and class of an error. No other text is kept. */
export function describeError(e: unknown): ErrInfo {
  const x = e as any;
  const m = msgOf(e);
  let status: number | undefined;
  for (const c of [x?.status, x?.statusCode, x?.response?.status, /\b([45]\d\d)\b/.exec(m)?.[1]]) {
    const n = Number(c);
    if (Number.isInteger(n) && n >= 400 && n <= 599) {
      status = n;
      break;
    }
  }
  let type = [x?.error?.type, x?.type, x?.code].find((t) => typeof t === "string" && ERR_TYPES.has(t));
  if (!type) for (const t of m.matchAll(/"(?:type|code)"\s*:\s*"([a-z_]+)"/g)) if (ERR_TYPES.has(t[1])) (type = t[1]);
  if (!type && isQuota(e)) type = "quota";
  let cls: ErrClass = "other";
  if (e instanceof PauseError) cls = e.cls;
  else if (isQuota(e)) cls = "other";
  else if (status === 429 || /rate[ _-]?limit|too many requests/i.test(m)) cls = "rate_limit";
  else if (status === 529 || /overloaded/i.test(m)) cls = "overloaded";
  else if (/context[ _-]?length|too many tokens|prompt is too long|maximum context/i.test(m)) cls = "context_length";
  else if (/time[ds]? ?out|ETIMEDOUT|timeout/i.test(m)) cls = "timeout";
  else if (/refused to complete/i.test(m)) cls = "refused";
  else if (status === 401 || status === 403 || /unauthori[sz]ed|invalid api key|authentication|forbidden|permission/i.test(m)) cls = "auth";
  return { cls, ...(status !== undefined && { status }), ...(type !== undefined && { type }) };
}

/** Exponential backoff with jitter: attempt 0 -> ~1 s, doubling, never above 60 s. `rnd` in [0,1). */
export function backoffMs(attempt: number, rnd: () => number = Math.random): number {
  const top = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.min(attempt, 10));
  return Math.round(top / 2 + (top / 2) * rnd()); // [top/2, top): never zero, never above the cap
}

/** True when the session moved to another provider than the pinned compactor model's. */
export const providerMismatch = (sessionProvider: string | undefined, modelProvider: string, pinned: boolean): boolean =>
  pinned && !!sessionProvider && sessionProvider !== modelProvider;
