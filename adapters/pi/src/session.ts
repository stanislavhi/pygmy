// One pygmy chat open in this process: logs, view, tail, compactor, and the per-turn context.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MAX_UNBUILT_BEFORE_TAIL, totalNodes } from "../../../packages/core/src/backlog.ts";
import { Tree, nameOf } from "../../../packages/core/src/tree.ts";
import { View, validViewState } from "../../../packages/core/src/view.ts";
import { viewLine, viewLineBytes } from "../../../packages/core/src/render.ts";
import { addPin, cleanPins, pinLine, removePin, renderPinned } from "../../../packages/core/src/pins.ts";
import { formatSummary, summarize } from "../../../packages/core/src/metrics.ts";
import { type FrozenTail, cleanFrozenTail } from "../../../packages/core/src/tail.ts";
import { boundaryKey, limitToPrefix, newestFitting, parseBoundary, projectedPrefix, selectBoundary, splitContext, type Boundary } from "../../../packages/core/src/split.ts";
import { TOOLS_ALLOWANCE, anchorFor, calibrate, makeAnchor, measuredRatio, turnBudget, type AnchorRec, type Budget } from "../../../packages/core/src/budget.ts";
import { DocsMapCache } from "../../../packages/core/src/io/docs.ts";
import { DOCS_MAP_PATH } from "../../../packages/core/src/docs.ts";
import { PI_SETTINGS, promptFor } from "../../../packages/core/src/prompt.ts";
import { badValue } from "../../../packages/core/src/settings.ts";
import { capTurn, messageBytes, newCapState, sliceTurn, type CapState, type TurnStart } from "../../../packages/core/src/turn.ts";
import { planTurn } from "../../../packages/core/src/turn-plan.ts";
import { Compactor } from "../../../packages/core/src/io/compactor.ts";
import { providerMismatch } from "../../../packages/core/src/retry.ts";
import type { Llm } from "../../../packages/core/src/io/llm.ts";
import { freshBash, freshBranchSummaries, selectImport, toLogItems } from "../../../packages/core/src/io/logger.ts";
import { Store } from "../../../packages/core/src/io/store.ts";

/**
 * The pi prompt (agent "Pygmy", docs sentence, chats line), with a history-search line only when
 * PYGMY_HISTORY_SEARCH holds a valid template (a command with {q}); an invalid value is ignored.
 * Never taken from a settings default (those say "Pygmy").
 */
export function promptOf(env: Record<string, string | undefined>): string {
  const search = env.PYGMY_HISTORY_SEARCH ?? "";
  return promptFor({ ...PI_SETTINGS, historySearch: badValue("historySearch", search) ? "" : search });
}
export const PROMPT = promptOf(process.env);

export interface Limits {
  tailBytes: number;
  turnBytes: number; // optional upper bound of the in-turn cap; 0: only the dynamic budget (core/budget.ts)
  viewHigh: number;
  viewLow: number;
  model: string;
  /** Default model on the session's provider: pause the compactor if the session moves to another provider. */
  pinProvider: boolean;
  concurrency: number;
  /** Stepped tail (C1): bytes the frozen tail may grow past tailBytes before it jumps; 0 or absent: recomputed every turn. */
  tailStep?: number;
}
/** Builds the compactor's model call; injected so tests need no model registry. */
export type LlmFactory = (ctx: ExtensionContext, modelSpec: string, pinProvider: boolean) => Llm;

/** pi's threshold compaction is cancelled only while the turn really sends the pygmy view; on a fallback turn pi's own context is sent and must stay bounded. */
export const cancelThreshold = (session: Pick<Session, "usingView"> | undefined, reason: string): boolean => !!session && reason === "threshold" && session.usingView(); // split mode too: the prefix is frozen and pygmy bounds the rest

const WAIT_CAP_MS = 60_000;
const SHUTDOWN_CAP_MS = 30_000;
const KB = 1024;
const TOO_LARGE = "pygmy: fallback, newest messages that fit sent (view, tail and turn too large for the window)";

interface Turn {
  viewMessage: any;
  closeAt: number;
  fz: { system: number; tools: number; bpt: number }; // measured once at turn setup: a calibration or a prompt change applies from the next turn
  id: number; // this turn's number: a call of the same turn extends the previous call
  tailAt: number; // index of the last tail block before </recent>
  viewBytes: number; // view message as sent: view blocks, pinned, tail
  start: TurnStart;
  cap: CapState;
}

export class Session {
  store: Store;
  tree: Tree;
  view: View;
  compactor: Compactor;
  limits: Limits;
  key: string;
  private curTurn: number;
  private echoIds = new Map<string, number>();
  private userIds: { ts: unknown; first: number; last: number } | undefined;
  private turn: Turn | undefined;
  tailStart = 0;
  private ctx: ExtensionContext;
  private chain: Promise<unknown> = Promise.resolve(); // beginTurn calls run one at a time
  private bashMark: number; // transcript `!cmd` results up to this timestamp are logged
  private marks: Record<string, any>; // pi session id -> timestamp of the last message of it that pygmy logged; `<id>#boundary` -> split boundary
  pins: number[] = []; // pinned message ids, ascending; rendered after </chat>
  private streaming = false;
  private usage = { cacheRead: 0, cacheWrite: 0, input: 0, calls: 0 }; // main-turn token use, summed over its calls
  private lastViewHash: string | undefined;
  private lastTailStart: number | undefined;
  tailState: FrozenTail | undefined; // the frozen tail; persisted in view.json
  private turnFlags: { viewChanged: boolean; tailStartChanged: boolean } | undefined;
  boundary: Boundary | undefined; // split mode: set for a resumed session with pre-pygmy history
  importing = false; // import-all is rewriting the chat: no logging and no turns meanwhile
  private catching = false; // the last turn fell back to pi's own context because the tree is not built yet
  private drainTimer: ReturnType<typeof setInterval> | undefined;
  /** Bytes of the tool schemas sent with every call (set by the extension from pi.getAllTools); absent: a fixed allowance. */
  toolBytes: (() => number) | undefined;
  /** Pi's compaction reserve for the model (index.ts, from pi.getSettings()); undefined: compaction is off. */
  piReserve: ((model: any) => number | undefined) | undefined;
  private bpt = 3; // bytes per token, tightened by calibrate() from the last main call
  private anchor: AnchorRec | undefined; // the last main call: real input tokens and the bytes counted for it
  private lastMeta: Omit<AnchorRec, "tokens" | "bytes"> | undefined; // what the last context() sent
  private measured = NaN; // bytes per token of the last call before clamping
  private turnSeq = 0;
  private lastSent = 0; // bytes of the last context() result plus system and tools
  private lastBudget: (Budget & { system: number; tools: number; view: number }) | undefined;
  private budgetFallbacks = 0;
  private docs = new DocsMapCache();
  private overflowed = false; // noteOverflow() ran for this turn
  private tooLarge = false; // the last turn used pi's context because the fixed part left less than the floor
  private refused: string | undefined; // "viewEnd:s:nodes" of the last plan refused for size: same inputs, same answer
  private mkLlm: LlmFactory;

  private constructor(key: string, store: Store, tree: Tree, view: View, cv: View, curTurn: number, bashMark: number, limits: Limits, ctx: ExtensionContext, mkLlm: LlmFactory) {
    this.ctx = ctx;
    this.mkLlm = mkLlm;
    this.marks = store.readJson<Record<string, any>>("sessions.json") ?? {};
    const sid = this.sessionId();
    this.boundary = sid ? parseBoundary(this.marks[boundaryKey(sid)]) : undefined;
    this.bashMark = bashMark;
    this.key = key;
    this.store = store;
    this.tree = tree;
    this.view = view;
    this.limits = limits;
    this.curTurn = curTurn;
    this.tree.times = store.times;
    this.pins = cleanPins(store.readJson("pins.json"), tree.count);
    this.compactor = this.makeCompactor(cv);
  }

  private makeCompactor(cv: View): Compactor {
    const { store, tree, limits } = this;
    const c = new Compactor({
      tree,
      store,
      cv,
      concurrency: limits.concurrency,
      llm: this.mkLlm(this.ctx, limits.model, limits.pinProvider),
      prompt: () => PROMPT,
      urgent: () => this.isUrgent(),
      ready: () => {
        try {
          return providerMismatch(this.ctx.model?.provider, limits.model.split("/")[0], limits.pinProvider) ? "provider_mismatch" : undefined;
        } catch {
          return undefined; // stale ctx
        }
      },
      saveCv: () => store.writeJson("compaction-view.json", cv.state()),
      onChange: () => {
        if (this.catching && this.pending() === 0) this.catching = false;
        if (!this.drainTimer) this.status(this.ctx, this.catchText()); // while draining, the 1 s timer owns the status line
      },
    });
    c.streaming = this.streaming;
    return c;
  }

  /** agent_start / agent_end of the main agent: the compactor starts no new job in between (C4). */
  setStreaming(on: boolean): void {
    this.streaming = on;
    this.compactor.setStreaming(on);
    if (!on) this.flushTurnMetric();
  }

  /** Tokens of one main-turn model call (message_end of an assistant message). */
  noteUsage(message: any): void {
    const u = message?.role === "assistant" ? message.usage : undefined;
    if (!u) return;
    const tokens = (Number(u.input) || 0) + (Number(u.cacheRead) || 0) + (Number(u.cacheWrite) || 0);
    // Fallback turns have no turn metric, but their calls are real samples too.
    const a = this.lastMeta && makeAnchor(this.lastSent, tokens);
    if (a) this.anchor = { ...a, ...this.lastMeta! };
    this.measured = measuredRatio(this.lastSent, tokens);
    this.bpt = calibrate(this.lastSent, tokens);
    if (!this.turnFlags) return;
    this.usage.cacheRead += Number(u.cacheRead) || 0;
    this.usage.cacheWrite += Number(u.cacheWrite) || 0;
    this.usage.input += Number(u.input) || 0;
    this.usage.calls++;
  }

  /**
   * The cap of the current turn's bytes. System prompt: ctx.getSystemPrompt(). Tool schemas: toolBytes() (index.ts: pi.getAllTools() filtered by
   * pi.getActiveTools(), JSON of name, description, parameters), else TOOLS_ALLOWANCE. Window and max output: ctx.model.contextWindow and ctx.model.maxTokens,
   * read on every call so a model switch recomputes.
   */
  private budgetFor(fixedViewBytes: number, fz?: { system: number; tools: number; bpt: number }, now?: { mode: "view" | "fallback"; turnId: number; s: number; viewEnd: number; changed?: boolean }): Budget & { system: number; tools: number; view: number } {
    const m0 = this.ctx.model as any;
    const anchor = now ? anchorFor(this.anchor, { ...now, model: m0?.id }) : undefined;
    if (fz) {
      const m = this.ctx.model as any;
      const b = turnBudget({ window: m?.contextWindow, maxTokens: m?.maxTokens, fixedBytes: fz.system + fz.tools + fixedViewBytes, upper: this.limits.turnBytes, bytesPerToken: fz.bpt, anchor, piReserve: this.piReserveNow() });
      return { ...b, system: fz.system, tools: fz.tools, view: fixedViewBytes };
    }
    let system = 0;
    try {
      const sp = this.ctx.getSystemPrompt?.() ?? "";
      system = Buffer.byteLength(sp, "utf8") + (sp.includes(PROMPT) ? 0 : Buffer.byteLength(PROMPT, "utf8")); // pygmy appends its prompt in before_agent_start, which may not show in the measured one yet
    } catch {}
    let tools = TOOLS_ALLOWANCE;
    try {
      tools = this.toolBytes?.() ?? TOOLS_ALLOWANCE;
    } catch {}
    const m = this.ctx.model as any;
    const b = turnBudget({ window: m?.contextWindow, maxTokens: m?.maxTokens, fixedBytes: system + tools + fixedViewBytes, upper: this.limits.turnBytes, bytesPerToken: this.bpt, anchor, piReserve: this.piReserveNow() });
    return { ...b, system, tools, view: fixedViewBytes };
  }

  private piReserveNow(): number | undefined {
    try {
      return this.piReserve?.(this.ctx.model);
    } catch {
      return undefined;
    }
  }

  private flushTurnMetric(): void {
    const f = this.turnFlags;
    const u = this.usage;
    if (f) this.turnFlags = { viewChanged: false, tailStartChanged: false }; // an auto-retry reuses the same view and tail
    this.usage = { cacheRead: 0, cacheWrite: 0, input: 0, calls: 0 };
    if (!f || u.calls === 0) return;
    try {
      this.store.appendMetric({ at: new Date().toISOString(), cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, input: u.input, ...f });
    } catch {}
  }

  /** The <pinned> section for these pins, from the messages alone: it changes only on pin/unpin, never when summaries are built. */
  private pinnedFor(ids: readonly number[]): string {
    const lines: string[] = [];
    for (const id of ids) {
      const m = this.store.readMessage(id);
      if (m) lines.push(pinLine(id, m.kind, m.text));
    }
    return renderPinned(lines);
  }
  private pinnedBytes = (ids: number[]): number => Buffer.byteLength(this.pinnedFor(ids), "utf8");

  pin(id: number): string {
    const r = addPin(this.pins, id, this.tree.count, this.pinnedBytes);
    if ("error" in r) return r.error;
    this.pins = r.pins;
    this.store.writeJson("pins.json", { pins: this.pins });
    return `pinned message ${id}; it shows in <pinned> from the next turn`;
  }

  unpin(id: number): string {
    const r = removePin(this.pins, id);
    if ("error" in r) return r.error;
    this.pins = r.pins;
    this.store.writeJson("pins.json", { pins: this.pins });
    return `unpinned message ${id}; it leaves <pinned> from the next turn`;
  }

  pinList(): string {
    return this.pins.length ? this.pinnedFor(this.pins).replace(/^<pinned>\n|<\/pinned>\n$/g, "").trimEnd() : "no pins";
  }

  /** Newest message of kind "pygmy", for /pygmy pin without an id. */
  lastAgentMessage(): number | undefined {
    for (let i = this.tree.count - 1; i >= 0; i--) if (this.store.kinds[i] === "pygmy") return i;
    return undefined;
  }

  /** "busy:<pid>" when another live process owns the chat. */
  static open(ctx: ExtensionContext, key: string, dir: string, limits: Limits, mkLlm: LlmFactory): Session | string {
    const store = new Store(dir);
    const got = store.acquire();
    if (got !== "ok") return `busy:${got}`;
    try {
      store.checkImportDone();
      const count = store.loadMessages();
      const tree = Tree.restore(count, store.loadTree());
      const got = store.readJsonStrict<{ view: any; curTurn: number; bashMark?: number; tail?: any; vh?: string }>("view.json");
      let saved: { view: any; curTurn: number; bashMark?: number; tail?: any; vh?: string } | undefined;
      if (got.state === "ok" && validViewState(got.value?.view, count) && Number.isInteger(got.value.curTurn)) saved = got.value;
      else if (count > 0 || got.state !== "missing") {
        // Never rebuild silently: the view decides what the model sees.
        const why = got.state === "ok" ? "invalid" : got.state;
        throw new Error(`view.json is ${why} in ${dir} while the log has ${count} messages; pygmy stays off for this session (fix or move the file by hand)`);
      }
      const view = new View(limits.viewHigh, limits.viewLow, saved?.view);
      const cvState = store.readJson<any>("compaction-view.json");
      const cv = new View(32_000, 16_000, cvState);
      const s = new Session(key, store, tree, view, cv, saved?.curTurn ?? 0, saved?.bashMark ?? Date.now(), limits, ctx, mkLlm);
      s.tailState = cleanFrozenTail(saved?.tail, count);
      s.lastTailStart = s.tailState?.s;
      s.tailStart = s.tailState?.s ?? 0;
      if (typeof saved?.vh === "string") s.lastViewHash = saved.vh;
      if (!saved) s.saveView(); // a log never exists without a view file
      return s;
    } catch (e) {
      store.release();
      throw e;
    }
  }

  private status(ctx: ExtensionContext, text?: string): void {
    try {
      ctx.ui.setStatus("pygmy", text);
    } catch {}
  }

  private catchText(): string | undefined {
    return this.catching ? `pygmy: fallback, newest messages that fit sent (catching up ${this.tree.nodes.size}/${totalNodes(this.tree.count)} nodes)` : undefined;
  }

  /** Unbuilt work big enough that the first turn would use pi's own context (counts for the user). */
  backlog(): { leaves: number; merges: number; built: number; total: number } | undefined {
    const leaves = this.tree.pendingLeaves();
    const merges = this.tree.pendingMerges();
    if (leaves + merges <= MAX_UNBUILT_BEFORE_TAIL) return undefined;
    return { leaves, merges, built: this.tree.nodes.size, total: totalNodes(this.tree.count) };
  }

  saveView(): void {
    this.store.writeJson("view.json", { view: this.view.state(), curTurn: this.curTurn, bashMark: this.bashMark, ...(this.tailState && { tail: this.tailState }), ...(this.lastViewHash && { vh: this.lastViewHash }) });
  }

  /** View bytes plus a line for every message not in the view yet (capped scan): what merging has still to bring under high. */
  private unmergedBytes(): number {
    let b = this.view.bytes(this.sizeOf);
    for (let i = this.view.end; i < Math.min(this.tree.count, this.tailStart, this.view.end + 4096); i++) b += this.tree.isBuilt(0, i) ? this.sizeOf(0, i) : this.store.sizes[i]; // unbuilt: raw size, not the placeholder; only what the next jump could move into the view; the frozen tail is not view
    return b;
  }

  /** The compactor may use full concurrency while streaming: catching up, or the view is over high. */
  isUrgent(): boolean {
    return this.catching || this.unmergedBytes() > this.view.high;
  }

  private sizeOf = (l: number, i: number): number => viewLineBytes(this.tree, l, i);
  private canMerge = (l: number, i: number): boolean => this.tree.isBuilt(l, i);

  private sessionId(): string | undefined {
    try {
      return this.ctx.sessionManager.getSessionId();
    } catch {
      return undefined; // stale ctx after a session switch
    }
  }

  /** Marks only move forward; a failed write must not lose the message just logged. */
  private advanceMark(ts: number): void {
    const id = this.sessionId();
    if (!id || !Number.isFinite(ts) || ts <= (this.marks[id] ?? 0)) return;
    this.marks[id] = ts;
    try {
      this.store.writeJson("sessions.json", this.marks);
    } catch {}
  }

  isSplit(): boolean {
    return this.boundary !== undefined;
  }

  /** Enter split mode: the persisted boundary is reused (it must still be on the branch), else the last transcript entry becomes it. Nothing is imported. A string is the reason it cannot be done. */
  enterSplit(): Boundary | string {
    const id = this.sessionId();
    if (!id) return "no session id";
    let branch: any[] = [];
    try {
      branch = this.ctx.sessionManager.getBranch() as any[];
    } catch {}
    const old = parseBoundary(this.marks[boundaryKey(id)]);
    if (old && !branch.some((e) => e?.id === old.id)) return "the point where pygmy started is no longer on this session's branch";
    const b = selectBoundary(branch, old);
    if (!b) return "the session has no usable last entry";
    if (!old) {
      this.marks[boundaryKey(id)] = b;
      try {
        this.store.writeJson("sessions.json", this.marks); // must persist: a boundary that moves would drop messages from the model's view
      } catch (e: any) {
        delete this.marks[boundaryKey(id)];
        return `cannot save the boundary: ${e?.message ?? e}`;
      }
    }
    this.boundary = b;
    return b;
  }

  /** Open the chat and enter split mode; on any failure the lock is released and a message returned. */
  static openSplit(ctx: ExtensionContext, key: string, dir: string, limits: Limits, mkLlm: LlmFactory): Session | string {
    const s = Session.open(ctx, key, dir, limits, mkLlm);
    if (typeof s === "string") return s;
    try {
      const b = s.enterSplit();
      if (typeof b === "string") {
        s.abandon();
        return `split: ${b}`;
      }
    } catch (e: any) {
      s.abandon();
      return `split: ${e?.message ?? e}`;
    }
    return s;
  }

  /** Split mode, and the boundary entry is gone from the branch (/tree, fork): the prefix would no longer be pi's history. */
  boundaryGone(ctx: ExtensionContext = this.ctx): boolean {
    const b = this.boundary;
    if (!b) return false;
    try {
      return !(ctx.sessionManager.getBranch() as any[]).some((e) => e?.id === b.id);
    } catch {
      return false;
    }
  }

  /** What pi's own projection says is the prefix now (undefined: unknown, time rule applies). */
  private projectedPrefix(): any[] | undefined {
    if (!this.boundary) return undefined;
    try {
      const sm = this.ctx.sessionManager;
      return projectedPrefix(sm.buildSessionProjection().entries as any[], (sm.getBranch() as any[]).map((e) => e.id), this.boundary.id);
    } catch {
      return undefined;
    }
  }

  /** session_before_compact in split mode: pi's summarizer gets only prefix messages (it edits the same preparation object that agent-session passes on to compact()). */
  limitCompaction(preparation: { messagesToSummarize: any[] }): void {
    if (!this.boundary) return;
    preparation.messagesToSummarize = limitToPrefix(preparation.messagesToSummarize, this.projectedPrefix(), this.boundary.ts);
  }

  /** Index of the block holding </chat> in the view message: the cache marker takes it from here, not from a text search. */
  viewClose(): number | undefined {
    return this.turn?.closeAt;
  }

  /** Index of the last tail block before </recent>: the second cache mark. */
  viewTail(): number | undefined {
    return this.turn?.tailAt;
  }

  /** First text block of the view message: how the cache marker finds it. */
  viewHead(): string | undefined {
    const c = this.turn?.viewMessage?.content?.[0];
    return c?.type === "text" ? c.text : undefined;
  }

  private logItems(message: any, at?: number): void {
    let first: number | undefined;
    let last = -1;
    for (const item of toLogItems(message)) {
      const msg = this.store.appendMessage(item.kind, item.text, at);
      this.tree.addMessage();
      if (item.toolCallId) this.echoIds.set(item.toolCallId, msg.i);
      first ??= msg.i;
      last = msg.i;
    }
    if (message?.role === "user" && first !== undefined) this.userIds = { ts: message.timestamp, first, last };
  }

  /** Log ids that hold the turn's user message whole, for its zoom pointer when it must be clipped. */
  private userLogIds(m: any): { first: number; last: number } | undefined {
    const u = this.userIds;
    return u && m?.timestamp === u.ts ? { first: u.first, last: u.last } : undefined;
  }

  private logNote(text: string, at: number): void {
    this.store.appendMessage("note", text, at);
    this.tree.addMessage();
  }

  /** Log one finished pi message as pygmy messages; each is queued for summary. */
  log(message: any): void {
    if (this.importing) return;
    this.logItems(message);
    this.advanceMark(Number(message?.timestamp));
    if (message?.role === "custom") this.markCustomEntry(message);
    this.compactor.pump();
  }

  /** pi appends a custom message's entry after message_end, stamped with its own (later) time; the import check reads that stamp, so the mark must reach it. */
  private markCustomEntry(message: any): void {
    const t = setTimeout(() => {
      try {
        const e = [...(this.ctx.sessionManager.getBranch() as any[])].reverse().find((x) => x?.type === "custom_message" && x.customType === message.customType);
        if (e) this.advanceMark(Date.parse(e.timestamp));
      } catch {}
    }, 0);
    t.unref?.();
  }

  /**
   * Log what this pi session said since the last logged message (all of it the first time).
   * `import: false` skips it for good: the mark moves to the end of the transcript.
   */
  importHistory(doImport: boolean, marker?: { text: string; ts: number }): { entries: number; messages: number } {
    const id = this.sessionId();
    let all: any[] = [];
    try {
      all = this.ctx.sessionManager.getBranch() as any[];
    } catch {}
    if (this.boundary) return { entries: 0, messages: 0 }; // split session: earlier history stays pi's; importing it would duplicate the prefix
    const picked = selectImport(all, (id && this.marks[id]) || 0);
    const before = this.tree.count;
    if (id && marker && this.marks[id] === undefined) {
      this.logNote(marker.text, marker.ts);
      this.advanceMark(marker.ts); // an empty session must not get a second marker when re-activated
    }
    const markers = this.tree.count - before;
    if (doImport) for (const p of picked) this.logItems(p.message, p.ts);
    if (picked.length > 0) this.advanceMark(Math.max(...picked.map((p) => p.ts)));
    this.bashMark = Date.now(); // bash results already in the transcript are handled above or skipped on purpose
    this.saveView();
    this.compactor.pump();
    return { entries: doImport ? picked.length : 0, messages: this.tree.count - before - markers };
  }

  /**
   * Rebuild the chat from empty out of the given pi sessions (already in chronological order), keeping the lock.
   * Each session is one contiguous run with its original timestamps; its mark ends at its last message, so a later
   * importHistory logs nothing twice. The summaries are built afterwards in the background.
   */
  async importAll(sources: { id: string; ts: number; marker: () => string; entries: () => Promise<any[]> | any[] }[], progress: (done: number) => void): Promise<{ sessions: number; messages: number }> {
    if (this.boundary) throw new Error("this is a split session: its earlier history stays as pi's context");
    let sessions = 0;
    this.importing = true;
    this.stopDrain();
    this.compactor.stop(); // a stopped compactor writes nothing; a fresh one takes over below
    try {
      this.store.beginReset();
      this.tree = new Tree();
      this.tree.times = this.store.times; // beginReset emptied it
      this.pins = [];
      this.view = new View(this.limits.viewHigh, this.limits.viewLow);
      this.compactor = this.makeCompactor(new View(32_000, 16_000));
      this.echoIds.clear();
      this.marks = {};
      this.turn = undefined;
      this.refused = undefined;
      this.curTurn = 0;
      this.tailStart = 0;
      this.tailState = undefined;
      this.lastTailStart = undefined;
      for (const [n, src] of sources.entries()) {
        progress(n);
        const picked = selectImport(await src.entries(), 0);
        if (picked.length > 0) this.logNote(src.marker(), src.ts);
        for (const p of picked) this.logItems(p.message, p.ts);
        if (picked.length > 0) {
          this.marks[src.id] = Math.max(...picked.map((p) => p.ts));
          sessions++;
        }
      }
      this.bashMark = Date.now();
      this.store.writeJson("sessions.json", this.marks);
      this.saveView();
      this.store.endReset();
    } catch (e) {
      this.compactor.stop(); // the marker stays: the chat on disk is incomplete
      throw e;
    } finally {
      this.importing = false;
    }
    this.compactor.pump();
    this.startDrain();
    return { sessions, messages: this.tree.count };
  }

  private pending(): number {
    return this.tree.pendingLeaves() + this.tree.pendingMerges();
  }

  /** Status "pygmy: summarizing <pending>" once a second until the compactor is done or stuck. */
  private startDrain(): void {
    const tick = () => {
      const n = this.pending();
      if (n === 0 || (this.tree.busyCount() === 0 && this.tree.stuckBefore(this.tree.count))) {
        this.stopDrain();
        this.status(this.ctx, this.catchText());
      } else this.status(this.ctx, `pygmy: summarizing ${n}`);
    };
    this.drainTimer = setInterval(tick, 1000);
    this.drainTimer.unref?.();
    tick();
  }

  private stopDrain(): void {
    clearInterval(this.drainTimer);
    this.drainTimer = undefined;
  }

  /** After a failed import: release the chat without touching its (incomplete) files. */
  abandon(): void {
    this.stopDrain();
    this.compactor.stop();
    this.store.release();
  }

  /**
   * Log `!cmd` results from pi's transcript: they are written there without a message_end, before the
   * next user message. Called at the start of a turn (so they reach the tail) and at close.
   */
  syncBash(): void {
    let entries: any[] = [];
    try {
      entries = this.ctx.sessionManager.getBranch() as any[];
    } catch {
      return;
    }
    // Neither kind reaches message_end; both are in pi's transcript only.
    const fresh = [...freshBash(entries, this.bashMark), ...freshBranchSummaries(entries, this.bashMark)];
    if (fresh.length === 0) return;
    for (const m of fresh) this.log(m);
    this.bashMark = Math.max(this.bashMark, ...fresh.map((m) => m.timestamp as number));
    this.saveView();
  }

  /** Called before each user turn. Fixes the view and tail for every call of the turn. Calls are serialised. False: pi's own context is used this turn. */
  beginTurn(ctx: ExtensionContext): Promise<boolean> {
    const run = this.chain.then(() => this.doBeginTurn(ctx));
    this.chain = run.catch(() => {});
    return run;
  }

  private async doBeginTurn(ctx: ExtensionContext): Promise<boolean> {
    if (this.importing) throw new Error("import-all is running");
    this.overflowed = false;
    this.turnSeq++;
    this.turn = undefined; // never reuse the last turn's view if this one fails
    this.turnFlags = undefined; // a fallback turn records no cache metric
    this.usage = { cacheRead: 0, cacheWrite: 0, input: 0, calls: 0 };
    this.ctx = ctx;
    this.syncBash();
    const total = this.tree.count;
    const prevTurn = this.curTurn;
    this.curTurn = total;
    let tb: number | undefined;
    for (let k = 0; ; k++) {
      const r = await this.buildTurn(ctx, total, prevTurn, tb, k < 2);
      if (typeof r === "boolean") return r;
      tb = r; // the fixed part left too little for a turn: build again with a smaller tail
    }
  }

  private prefixBytes(): number {
    if (!this.boundary) return 0;
    try {
      return (this.projectedPrefix() ?? []).reduce((a, m) => a + messageBytes(m), 0);
    } catch {
      return 0;
    }
  }

  /**
   * One build of the turn's view and tail: core's planTurn decides, this commits it (state, status line, metric) and waits for leaves when asked.
   * A number asks for another build with that tail budget.
   */
  private async buildTurn(ctx: ExtensionContext, total: number, prevTurn: number, forceTb: number | undefined, canShrink: boolean): Promise<boolean | number> {
    const fallback = (): false => {
      this.catching = true;
      this.tooLarge = false;
      this.saveView(); // keeps curTurn
      this.status(ctx, this.catchText());
      this.tree.unpark(); // the compactor keeps working while pi's own context is used
      this.compactor.pump();
      return false;
    };
    const budgetFallback = (): false => {
      if (!this.tooLarge) this.budgetFallbacks++;
      this.tooLarge = true;
      try {
        this.store.appendMetric({ at: new Date().toISOString(), cacheRead: 0, cacheWrite: 0, input: 0, viewChanged: false, tailStartChanged: false, budgetFallback: true });
      } catch {}
      this.saveView();
      this.status(ctx, TOO_LARGE);
      return false;
    };
    const pinned = this.pinnedFor(this.pins);
    const docsBlock = this.docs.read(ctx.cwd);
    const extraFixed = this.prefixBytes(); // pi's own prefix in split mode; the docs map is counted by planTurn
    let last: (Budget & { system: number; tools: number; view: number }) | undefined; // the newest budget asked for: it is the failing one when the plan says "budget"
    for (let waited = false; ; waited = true) {
      const p = planTurn({
        total, prevTurn, forceTb, canShrink, allowWait: !waited,
        tailBytes: this.limits.tailBytes, tailStep: this.limits.tailStep ?? 0,
        view: this.view, tailState: this.tailState, tree: this.tree,
        kinds: this.store.kinds, sizes: this.store.sizes, readMessage: (i) => this.store.readMessage(i),
        pinned, docsBlock, extraFixed,
        refused: this.refused, hasUpstream: true, // pi always has the compactor in process
        nowMs: Date.now(), lastViewHash: this.lastViewHash, lastTailStart: this.lastTailStart,
        budget: (fixed, s, viewEnd, changed) => (last = this.budgetFor(fixed, undefined, { mode: "view", turnId: this.turnSeq, s, viewEnd, changed })),
      });
      if (p.kind === "retry") return p.tb;
      if (p.kind === "fallback") {
        if (p.refused !== undefined) this.refused = p.refused;
        return fallback();
      }
      if (p.kind === "budget") {
        this.lastBudget = last;
        return budgetFallback();
      }
      if (p.kind === "wait") {
        const poll = setInterval(() => this.status(ctx, `pygmy: summarizing ${this.tree.unbuiltBefore(p.s)}`), 500);
        this.status(ctx, `pygmy: summarizing ${this.tree.unbuiltBefore(p.s)}`);
        try {
          await this.compactor.waitLeaves(p.s, WAIT_CAP_MS);
        } finally {
          clearInterval(poll);
          this.status(ctx, undefined);
        }
        continue; // plan again on what the compactor built meanwhile
      }
      this.catching = false;
      this.tooLarge = false;
      this.refused = undefined;
      this.tailStart = p.s;
      this.status(ctx, undefined);
      this.view = p.view;
      if (p.merges > 0) {
        this.compactor.cv.drain(this.sizeOf, this.canMerge); // spec 4: compaction view re-merges with the chat view
        this.compactor.saveCv();
      }
      this.tailState = p.tailState;
      this.saveView();
      const fz = (({ system, tools, bytesPerToken }) => ({ system, tools, bpt: bytesPerToken }))(this.budgetFor(0));
      const viewMessage = { role: "user", content: p.blocks.map((text) => ({ type: "text", text })), timestamp: Date.now() };
      this.turn = { closeAt: p.viewClose, tailAt: p.tailAt, id: this.turnSeq, fz, viewMessage, viewBytes: messageBytes(viewMessage), start: {}, cap: newCapState() };
      this.turnFlags = { viewChanged: p.viewChanged, tailStartChanged: p.tailJumped };
      this.lastViewHash = p.hash;
      this.lastTailStart = p.s;
      this.saveView(); // keeps the hash for a restart
      return true;
    }
  }

  /** True while the current turn sends the pygmy view (false on a fallback turn or before the first turn). */
  usingView(): boolean {
    return this.turn !== undefined;
  }

  /** Replace pi's transcript with the view, the tail and only this turn's messages; in split mode the prefix stays pi's. */
  context(messages: any[]): any[] | undefined {
    const turn = this.turn;
    if (this.boundary && this.boundaryGone()) return undefined;
    if (!turn) return this.fallbackContext(messages);
    // A turn accepted on the view stays on it: past the budget the turn's own content is clipped, never swapped for pi's context.
    if (this.boundary) {
      const { prefix, suffix } = splitContext(messages, this.projectedPrefix(), this.boundary.ts);
      const at = sliceTurn(suffix, turn.start);
      const b = (this.lastBudget = this.budgetFor(turn.viewBytes + prefix.reduce((a, m) => a + messageBytes(m), 0), turn.fz, this.nowOf("view", turn.id)));
      return this.sent([...prefix, turn.viewMessage, ...capTurn(suffix.slice(at), b.bytes, turn.cap, (callId) => this.zoomNode(callId), (m) => this.userLogIds(m))], b);
    }
    const from = sliceTurn(messages, turn.start);
    const b = (this.lastBudget = this.budgetFor(turn.viewBytes, turn.fz, this.nowOf("view", turn.id)));
    return this.sent([turn.viewMessage, ...capTurn(messages.slice(from), b.bytes, turn.cap, (callId) => this.zoomNode(callId), (m) => this.userLogIds(m))], b);
  }

  /**
   * Context for a turn that is not on the view: [split prefix] + the newest of pi's own messages that fit the window
   * (window - reserve - system - tools - prefix), tool calls with their results, the current user message always. Pi's
   * full transcript is never sent: threshold compaction is not cancelled on these turns, but a long transcript would still overflow first.
   * undefined (pi's context unchanged, its overflow compaction decides) when not even prefix + the current user message fit.
   */
  private fallbackContext(messages: any[]): any[] | undefined {
    let prefix: any[] = [];
    let rest = messages;
    if (this.boundary) ({ prefix, suffix: rest } = splitContext(messages, this.projectedPrefix(), this.boundary.ts));
    const prefixBytes = prefix.reduce((a, m) => a + messageBytes(m), 0) + Buffer.byteLength(this.docs.read(this.ctx.cwd), "utf8");
    const fb = this.budgetFor(prefixBytes, undefined, this.nowOf("fallback", this.turnSeq));
    const room = fb.raw;
    const user = rest.findLast((m) => m?.role === "user");
    if (user && room < messageBytes(user)) {
      this.lastMeta = undefined; // unchanged context: no sample pairs with it
      return this.noteOverflow();
    }
    const out = newestFitting(rest, room, messageBytes);
    this.lastMeta = this.nowOf("fallback", this.turnSeq);
    this.lastSent = fb.system + fb.tools + prefixBytes + out.reduce((a, m) => a + messageBytes(m), 0);
    this.lastBudget = fb;
    return out.length === rest.length && prefix.length === 0 ? undefined : [...prefix, ...out];
  }

  private noteOverflow(): undefined {
    if (!this.overflowed) {
      this.overflowed = true;
      this.budgetFallbacks++;
      try {
        this.store.appendMetric({ at: new Date().toISOString(), cacheRead: 0, cacheWrite: 0, input: 0, viewChanged: false, tailStartChanged: false, budgetFallback: true });
      } catch {}
      this.status(this.ctx, "pygmy: even the current message does not fit the window; pi's own context is sent unchanged");
    }
    return undefined;
  }

  private nowOf(mode: "view" | "fallback", turnId: number) {
    return { mode, turnId, s: this.tailStart, viewEnd: this.view.end, model: (this.ctx.model as any)?.id as string | undefined };
  }

  private sent(out: any[], b: { system: number; tools: number }): any[] {
    this.lastMeta = this.nowOf("view", this.turn?.id ?? this.turnSeq);
    this.lastSent = b.system + b.tools + out.reduce((a, m) => a + messageBytes(m), 0);
    return out;
  }

  private zoomNode(callId: string): { id: number; text: string } | undefined {
    const id = this.echoIds.get(callId);
    const node = id === undefined ? undefined : this.tree.get(0, id);
    return id === undefined || !node ? undefined : { id, text: node.text };
  }

  describe(): string {
    const v = this.view.bytes(this.sizeOf) + Buffer.byteLength(this.pinnedFor(this.pins), "utf8"); // the pinned section is sent with the view
    const c = this.compactor.cv.bytes(this.sizeOf);
    const er = this.store.readErrors(3);
    let met: string[] = [];
    try {
      met = formatSummary(summarize(this.store.readMetrics()));
    } catch {}
    return [
      `pygmy chat: ${this.key}`,
      `mode: ${this.boundary ? `split (boundary ${new Date(this.boundary.ts).toISOString()}, entry ${this.boundary.id})` : "normal"}`,
      `messages: ${this.tree.count}  nodes built: ${this.tree.nodes.size}`,
      `pending leaves: ${this.tree.pendingLeaves()}  ready merges: ${this.tree.pendingMerges()}  running: ${this.tree.busyCount()}`,
      `view: ${this.view.lines.length} lines, ${v} bytes, covers 0..${this.view.end - 1}${this.view.draining ? " (draining)" : ""}`,
      `tail: from message ${this.tailStart}${(this.limits.tailStep ?? 0) > 0 ? ` (frozen; jumps past ${Math.round((this.limits.tailBytes + this.limits.tailStep!) / KB)} KB back to ${Math.round(this.limits.tailBytes / KB)} KB; ceiling ${Math.round((this.limits.tailBytes + this.limits.tailStep!) / KB)} KB)` : ""}`,
      `pins: ${this.pins.length}`,
      (() => {
        const d = this.docs.read(this.ctx.cwd);
        return d ? `docs map: ${DOCS_MAP_PATH}, ${(Buffer.byteLength(d, "utf8") / KB).toFixed(1)} KB` : "docs map: none";
      })(),
      this.lastBudget
        ? `turn budget: ${Math.round(this.lastBudget.bytes / KB)} KB (window-based ${Math.round(this.lastBudget.raw / KB)} KB; system ${Math.round(this.lastBudget.system / KB)} KB, tools ${Math.round(this.lastBudget.tools / KB)} KB${this.toolBytes ? "" : " (allowance)"}, view+pinned+tail ${Math.round(this.lastBudget.view / KB)} KB, ${this.lastBudget.reserveSource === "pi" ? `pi compaction reserve ${this.lastBudget.reserve - this.lastBudget.margin} (+${this.lastBudget.margin} margin)` : `output reserve ${this.lastBudget.reserve}`} tokens, ${this.lastBudget.bytesPerToken.toFixed(2)} bytes/token used, measured ${Number.isNaN(this.measured) ? "n/a" : this.measured.toFixed(2)} bytes/token before clamping, anchor ${this.lastBudget.anchored ? "used" : "not used"}${this.limits.turnBytes > 0 ? `, upper bound ${Math.round(this.limits.turnBytes / KB)} KB` : ""}); floor 64 KB; ${this.budgetFallbacks} budget fallbacks`
        : "turn budget: computed at the first turn",
      ...(this.tooLarge ? [TOO_LARGE] : []),
      ...met,
      `compaction view: ${this.compactor.cv.lines.length} lines, ${c} bytes`,
      `compactor errors: ${this.compactor.errors}${this.compactor.lastError ? ` (last: ${this.compactor.lastError})` : ""}${this.compactor.pausedFor() ? `; paused: ${this.compactor.pausedFor()}` : ""}`,
      `errors.jsonl (last 64 KB): ${er.total} entries (leaf ${er.leaf}, merge ${er.merge})${this.catching ? "; the newest messages that fit are sent until the tree is caught up" : ""}`,
      ...er.last.map((r) => `  ${r.at} ${r.job} ${r.l}:${r.i} try ${r.try}: ${r.cls}${r.status ? ` ${r.status}` : ""}${r.type ? ` ${r.type}` : ""}${r.fallback ? " fallback" : ""}${r.parked ? " parked" : ""}${r.paused ? " paused" : ""}`),
    ].join("\n");
  }

  async close(): Promise<void> {
    try {
      this.syncBash();
    } catch {}
    await this.compactor.waitLeaves(this.tree.count, SHUTDOWN_CAP_MS);
    if (this.compactor.errors) console.error(`pygmy: ${this.compactor.errors} compaction errors, last: ${this.compactor.lastError}`);
    this.stopDrain();
    this.compactor.stop();
    this.store.release();
  }

  line(l: number, i: number): string {
    return viewLine(this.tree, l, i);
  }
}

export { KB };
