// Auto-activation decision (pure): inputs gathered by the boundary, answer on/off with a reason.
export interface ActivationInput {
  /** Raw PI_SUBAGENT_DEPTH. */
  depth: string | undefined;
  /** True only in the interactive TUI (ctx.mode === "tui"). */
  interactive: boolean;
  /** Raw PYGMY_PI_AUTO. */
  auto: string | undefined;
  /** The session has messages that are not in the pygmy log. */
  unloggedHistory: boolean;
  /** This session already has a split boundary (it was resumed under pygmy before). */
  hasBoundary: boolean;
  /** Pid of another live process holding the chat lock, if any (a dead pid's lock counts as free). */
  lockPid: number | undefined;
}
export type ActivationReason = "subagent" | "non-interactive" | "env-off" | "locked" | "ok";
export interface Activation {
  on: boolean;
  reason: ActivationReason;
  /** "split": earlier pi history is kept as pi has it, pygmy covers what follows. */
  mode?: "normal" | "split";
  /** One line for the user; only set for the two cases that are not silent. */
  notice?: string;
}

export function decideActivation(i: ActivationInput): Activation {
  const d = Number(i.depth);
  if (i.depth !== undefined && i.depth.trim() !== "" && Number.isFinite(d) && d > 0) return { on: false, reason: "subagent" };
  if (!i.interactive) return { on: false, reason: "non-interactive" };
  if (i.auto === "0") return { on: false, reason: "env-off" };
  if (i.lockPid !== undefined) return { on: false, reason: "locked", notice: `pygmy: read-only (chat in use by pid ${i.lockPid})` };
  if (i.unloggedHistory || i.hasBoundary) return { on: true, reason: "ok", mode: "split", notice: "pygmy: on (forward only; earlier history of this session kept as pi has it)" };
  return { on: true, reason: "ok", mode: "normal" };
}
