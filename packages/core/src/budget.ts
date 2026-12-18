// Dynamic in-turn byte budget (pure): what the current turn may add to the fixed part of the request.
export const FLOOR = 64 * 1024;
export const BYTES_PER_TOKEN = 3; // conservative: code and JSON run near 3 bytes per token
export const BPT_MIN = 1.5; // thinking-heavy transcripts were measured near 2 bytes/token
export const BPT_MAX = 4;
export const OUTPUT_RESERVE_CAP = 32_000;
export const TOOLS_ALLOWANCE = 16 * 1024; // used when tool schema bytes are not available
/** Used when the model's window is unknown. */
export const UNKNOWN_WINDOW_BUDGET = 256 * 1024;

export interface BudgetIn {
  window?: number; // model context window in tokens
  maxTokens?: number; // model max output tokens
  fixedBytes: number; // system prompt + tool schemas + view + pinned + tail
  upper?: number; // optional upper bound in bytes (0 or absent: none)
  bytesPerToken?: number;
  piReserve?: number; // pi's effective compaction reserveTokens for this model; absent when its auto-compaction is off
  anchor?: Anchor; // real token count of an earlier request this one extends: see anchorFor
}
export interface Budget {
  bytes: number; // what to cap the turn at: >= FLOOR
  raw: number; // before floor and upper bound; below FLOOR means the request cannot hold a turn
  fits: boolean; // raw >= FLOOR
  reserve: number; // tokens kept free: the larger of the output reserve and pi's compaction reserve plus a margin
  reserveSource: "output" | "pi";
  margin: number; // tokens added to pi's reserve
  bytesPerToken: number;
  anchored: boolean;
}

export const outputReserve = (maxTokens?: number): number => Math.min(maxTokens && maxTokens > 0 ? maxTokens : OUTPUT_RESERVE_CAP, OUTPUT_RESERVE_CAP);
export const clampBpt = (x: number): number => Math.min(BPT_MAX, Math.max(BPT_MIN, x));

export function turnBudget(a: BudgetIn): Budget {
  const bytesPerToken = clampBpt(a.bytesPerToken ?? BYTES_PER_TOKEN);
  const out = outputReserve(a.maxTokens);
  // Pi compacts when the last request is over window - reserveTokens, and pygmy cancels that on view turns: stay under it. The margin is 2% of the window (at least 2k tokens):
  // the estimate is only exact for the bytes the anchor measured, and the rest (new text, tool results) can tokenize a few percent denser than the ratio says.
  const known0 = typeof a.window === "number" && Number.isFinite(a.window);
  const margin = a.piReserve !== undefined && known0 ? Math.max(2000, Math.ceil(a.window! * 0.02)) : 0;
  const reserveSource = a.piReserve !== undefined && known0 && a.piReserve + margin > out ? "pi" : "output";
  const reserve = reserveSource === "pi" ? a.piReserve! + margin : out;
  const known = typeof a.window === "number" && Number.isFinite(a.window); // a window at or under the reserve is known, and leaves nothing
  const anchored = known && !!a.anchor;
  const room = Math.max(0, a.window! - reserve); // tokens
  // Inverse of estimateTokens: the most bytes beyond `fixedBytes` whose estimate still fits `room`.
  const raw = !known ? UNKNOWN_WINDOW_BUDGET : anchored ? Math.floor((room - a.anchor!.tokens) * bytesPerToken + a.anchor!.bytes - a.fixedBytes) : Math.floor(room * bytesPerToken - a.fixedBytes);
  const capped = a.upper && a.upper > 0 ? Math.min(raw, a.upper) : raw;
  return { bytes: Math.max(FLOOR, capped), raw, fits: raw >= FLOOR, reserve, reserveSource, margin: reserveSource === "pi" ? margin : 0, bytesPerToken, anchored };
}

/** Real input tokens of the last main call and the bytes counted for that call. */
export interface Anchor {
  tokens: number;
  bytes: number;
}
export interface AnchorRec extends Anchor {
  mode: "view" | "fallback"; // what the call sent: the pygmy view, or pi's own (bounded) messages
  model?: string;
  turnId: number;
  s: number; // tail start
  viewEnd: number;
}

/** undefined without a usable usage (a missing or zero token count). */
export function makeAnchor(sentBytes: number, tokens: number): Anchor | undefined {
  return tokens >= 1 && sentBytes > 0 ? { tokens, bytes: sentBytes } : undefined;
}

/**
 * The anchor for a request, or undefined when it is not an extension of the last call: same mode and model, and either the same turn,
 * or the next turn with the same tail start and view end and no merge (a jump or a view change breaks the shared prefix).
 * Fallback calls only extend fallback calls.
 */
export function anchorFor(last: AnchorRec | undefined, now: { mode: "view" | "fallback"; model?: string; turnId: number; s: number; viewEnd: number; changed?: boolean }): Anchor | undefined {
  if (!last || last.mode !== now.mode || last.model !== now.model) return undefined;
  const same = now.mode === "fallback" || last.turnId === now.turnId || (last.s === now.s && last.viewEnd === now.viewEnd && !now.changed);
  return same ? { tokens: last.tokens, bytes: last.bytes } : undefined;
}

/** Tokens of a request of `bytesNow`: the anchor's real count moved by the byte difference, else bytes / bytesPerToken. */
export function estimateTokens(bytesNow: number, bytesPerToken: number, anchor?: Anchor): number {
  return anchor ? Math.max(0, anchor.tokens + (bytesNow - anchor.bytes) / bytesPerToken) : bytesNow / bytesPerToken;
}

/** Observed bytes per token before any clamping; NaN for a sample too small to trust. */
export const measuredRatio = (sentBytes: number, inputTokens: number): number => (inputTokens >= 1000 && sentBytes > 0 ? sentBytes / inputTokens : NaN);

/** The bytes-per-token to use after a call: the observed ratio, only ever tighter than the default (a prose-heavy call must not loosen the cap). */
export function calibrate(sentBytes: number, inputTokens: number): number {
  const r = measuredRatio(sentBytes, inputTokens);
  return Number.isNaN(r) ? BYTES_PER_TOKEN : Math.min(BYTES_PER_TOKEN, clampBpt(r));
}

/** --pygmy-tail-step-kb in bytes: "0" turns the stepped tail off; empty, invalid or negative gives the default 64 KB. */
export function tailStepBytes(v: unknown): number {
  const t = String(v ?? "").trim();
  const n = Number(t);
  if (t !== "" && Number.isFinite(n) && n === 0) return 0;
  return (t !== "" && Number.isFinite(n) && n > 0 ? n : 64) * 1024;
}

/**
 * Pi's compaction reserve for a model, as pi resolves it (docs/compaction.md): the model override "provider/id", then the ordinary setting, then 16384.
 * undefined when auto-compaction is disabled (`enabled` is global). An invalid value falls back to the default rather than throwing.
 */
export function piCompactionReserve(compaction: { enabled?: boolean; reserveTokens?: number; modelOverrides?: Record<string, { reserveTokens?: number } | undefined> } | undefined, model: { provider?: string; id?: string } | undefined): number | undefined {
  if (compaction?.enabled === false) return undefined;
  const ok = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const o = model?.provider && model.id ? compaction?.modelOverrides?.[`${model.provider}/${model.id}`]?.reserveTokens : undefined;
  return ok(o) ? o : ok(compaction?.reserveTokens) ? compaction!.reserveTokens : 16384;
}
