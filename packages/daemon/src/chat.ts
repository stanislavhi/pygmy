import * as fs from "node:fs";
import { join } from "node:path";
import {
  Compactor, DOCS_MAP_PATH, DocsMapCache, MAX_DEPTH, PauseError, Tree, View,
  addPin, capLines, cleanFrozenTail, cleanPins, formatSummary, fromName,
  pinLine, planTurn, promptFor, windowFor, mayRaiseWindow, removePin, renderPinned, summarize, turnBudget, validViewState,
  viewLine, viewLineBytes, zoomTargets, anchorFor, calibrate, makeAnchor, type AnchorRec, type BudgetInfo, type FrozenTail, type Kind, type Settings,
} from "./core.ts";
import { DaemonStore } from "./store.ts";
import type { Llm } from "./llm.ts";

const KB = 1024;
const PAGE_CHARS = 20000;
export const KINDS: readonly Kind[] = ["user", "pygmy", "tool", "echo", "work", "note"];

export class UserError extends Error {}

export interface Limits {
  tailBytes: number;
  tailStep: number;
  viewHigh: number;
  viewLow: number;
  concurrency: number;
  turnBytes: number; // 0: the client's own bound
  window?: number; // tokens, from the profile: it lowers the client's window, and raises it only when windowRaise
  windowRaise: boolean;
  ignored: string[]; // repo-file settings that were dropped or clamped
  agentName: string;
  historySearch: string;
}
export const DEFAULT_LIMITS: Limits = { tailBytes: 256 * KB, tailStep: 64 * KB, viewHigh: 128 * KB, viewLow: 64 * KB, concurrency: 4, turnBytes: 0, agentName: "Pygmy", historySearch: "", windowRaise: false, ignored: [] };

export const limitsOf = (s: Settings): Limits => ({
  tailBytes: s.tailKb * KB,
  tailStep: s.tailStepKb * KB,
  viewHigh: s.viewHighKb * KB,
  viewLow: s.viewLowKb * KB,
  concurrency: s.concurrency,
  turnBytes: s.turnKb * KB,
  agentName: s.agentName,
  historySearch: s.historySearch,
  ...(s.windowTokens !== undefined && { window: s.windowTokens }),
  windowRaise: mayRaiseWindow(s),
  ignored: [...s.ignored],
});

export interface LogItem {
  kind: Kind;
  text: string;
  key?: string;
}
export interface ContextReq {
  window?: number;
  maxOutput?: number;
  fixedBytes: number;
  turnBytes: number;
  agent?: string;
  turn?: string; // the client's key of this turn: asking again returns the same plan
  session?: string; // which conversation of the client asks: turn state is kept per (agent, session)
  deadline?: number; // epoch ms: the client has stopped waiting after it
}
interface Sess {
  key: string;
  turn: number | undefined; // start of this session's current turn: the previous one bounds the next tail
  flags: { viewChanged: boolean; tailStartChanged: boolean } | undefined; // set by a built view; a fallback turn has no cache metric
  use: { cacheRead: number; cacheWrite: number; input: number; calls: number };
  timer: NodeJS.Timeout | undefined;
  meta: Omit<AnchorRec, "tokens" | "bytes"> | undefined;
  done: { key: string; result: ContextResult } | undefined; // the plan of the last turn key
}
export type ContextResult =
  | { fits: true; blocks: string[]; viewClose: number; tailAt: number; tailStart: number; viewEnd: number; count: number; viewChanged: boolean; tailJumped: boolean; budget: BudgetInfo; window?: number; ignored?: string[]; prompt: string }
  | { fits: false; reason: "leaves" | "size" | "budget" | "deadline"; count: number; budget?: BudgetInfo; window?: number };

export interface ChatOptions {
  /** Read at every context request: a changed profile applies to the next turn. Throws when the settings are invalid. */
  limits: () => Limits;
  initial: Limits; // used until the first context request: appends do not depend on valid settings
  upstream?: { llm: Llm; model: string };
  /** The repo the chat was opened for: the compactor's prompt names the docs map of it before any context request. */
  repo?: string;
  now?: () => number;
  /** Test seam: stands in for planTurn, to see what the daemon's budget callback does with its arguments. */
  planTurn?: typeof planTurn;
  waitCapMs?: number;
  /** Test seam: awaited before each stored item, to make the single-writer queue observable. */
  beforeWrite?: () => Promise<void>;
}
export interface Usage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  sentBytes: number;
}

const STREAM_TTL_MS = 10 * 60_000; // a crashed client must not throttle the compactor forever

const noUpstream: Llm = async () => {
  throw new PauseError("other", "no upstream configured");
};

export class ChatHandle {
  key: string;
  dir: string;
  tree: Tree;
  view: View;
  compactor: Compactor;
  pins: number[];
  tailState: FrozenTail | undefined;
  tailStart = 0;
  limits: Limits;
  #store: DaemonStore;
  #opts: ChatOptions;
  #queue: Promise<unknown> = Promise.resolve();
  #curTurn: number;
  #lastViewHash: string | undefined;
  #lastTailStart: number | undefined;
  #refused: string | undefined;
  #catching = false;
  #lastBudget: BudgetInfo | undefined;
  #budgetFallbacks = 0;
  #docs = new DocsMapCache();
  #lastRepo: string | undefined;
  #closed = false;
  #bpt = 3; // bytes per token, tightened by calibrate() from the last call
  #anchor: AnchorRec | undefined;
  // per (agent, session): two conversations of one repo must not share turn bounds, flags or the open-turn gate
  #sessions = new Map<string, Sess>();
  #cs: Sess; // the session whose context is being built

  private constructor(key: string, dir: string, store: DaemonStore, tree: Tree, view: View, cv: View, curTurn: number, opts: ChatOptions) {
    this.key = key;
    this.dir = dir;
    this.#store = store;
    this.tree = tree;
    this.view = view;
    this.limits = opts.initial;
    this.#opts = opts;
    this.#curTurn = curTurn;
    this.#cs = this.#sess();
    tree.times = store.times;
    this.pins = cleanPins(store.readJson("pins.json"), tree.count);
    // The compactor sees only this facade: node, error and metric records of derived data. Messages, view and pins stay behind the queue.
    const facade = {
      readMessage: (i: number) => store.readMessage(i),
      appendNode: (r: any) => store.appendNode(r),
      appendError: (r: any) => store.appendError(r),
      appendMetric: (r: any) => store.appendMetric(r),
    };
    this.compactor = new Compactor({
      tree,
      store: facade as any,
      cv,
      concurrency: this.limits.concurrency,
      prompt: () => this.#prompt(this.#lastRepo ?? opts.repo),
      label: (k: string) => this.#label(k),
      llm: (opts.upstream?.llm ?? noUpstream) as any,
      saveCv: () => store.writeJson("compaction-view.json", cv.state()),
      onChange: () => {},
    });
  }

  static open(key: string, dir: string, opts: ChatOptions): ChatHandle {
    const store = new DaemonStore(dir);
    const got = store.acquire();
    if (got !== "ok") throw new Error(`chat ${key} is open in another process (pid ${got})`);
    try {
      store.checkImportDone();
      const count = store.loadMessages();
      const tree = Tree.restore(count, store.loadTree());
      const got = store.readJsonStrict<{ view: any; curTurn: number; tail?: any; vh?: string }>("view.json");
      let saved: { view: any; curTurn: number; tail?: any; vh?: string } | undefined;
      if (got.state === "ok" && validViewState(got.value?.view, count) && Number.isInteger(got.value.curTurn)) saved = got.value;
      else if (count > 0 || got.state !== "missing") {
        const why = got.state === "ok" ? "invalid" : got.state;
        throw new Error(`view.json is ${why} in ${dir} while the log has ${count} messages; the chat stays closed (fix or move the file by hand)`);
      }
      const view = new View(opts.initial.viewHigh, opts.initial.viewLow, saved?.view);
      const cv = new View(32_000, 16_000, store.readJson<any>("compaction-view.json"));
      const h = new ChatHandle(key, dir, store, tree, view, cv, saved?.curTurn ?? 0, opts);
      h.tailState = cleanFrozenTail(saved?.tail, count);
      h.#lastTailStart = h.tailState?.s;
      h.tailStart = h.tailState?.s ?? 0;
      if (typeof saved?.vh === "string") h.#lastViewHash = saved.vh;
      if (!saved) h.#saveView();
      return h;
    } catch (e) {
      store.release();
      throw e;
    }
  }

  get notices(): string[] {
    return this.#store.notices;
  }
  get count(): number {
    return this.tree.count;
  }

  /** Every mutation of the chat runs here, one at a time, in the order requests arrived. */
  #run<T>(fn: () => T | Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("chat is closed"));
    const p = this.#queue.then(fn);
    this.#queue = p.then(() => {}, () => {});
    return p;
  }

  readMessage(i: number) {
    return this.#store.readMessage(i);
  }

  append(agent: string, items: LogItem[]): Promise<number[]> {
    return this.#run(async () => {
      const ids: number[] = [];
      for (const it of items) {
        await this.#opts.beforeWrite?.();
        const had = it.key !== undefined ? this.#store.keys.get(it.key) : undefined;
        if (had !== undefined) {
          ids.push(had);
          continue;
        }
        const msg = this.#store.appendMessage(it.kind, it.text, undefined, { agent, key: it.key });
        this.tree.addMessage();
        ids.push(msg.i as number);
      }
      if (this.#opts.upstream) this.compactor.pump();
      return ids;
    });
  }

  /** The client's turn starts: the compactor starts at most one live leaf at a time until every open turn has ended. */
  begin(agent?: string, session?: string): Promise<void> {
    return this.#run(() => {
      const S = this.#sess(agent, session);
      this.#flushTurn(S);
      this.compactor.streaming = true;
      clearTimeout(S.timer);
      S.timer = setTimeout(() => void this.end(agent, session).catch(() => {}), STREAM_TTL_MS);
      S.timer.unref();
    });
  }

  end(agent?: string, session?: string): Promise<void> {
    return this.#run(() => {
      const S = this.#sess(agent, session);
      clearTimeout(S.timer);
      S.timer = undefined;
      this.compactor.streaming = [...this.#sessions.values()].some((x) => x.timer);
      this.#flushTurn(S);
      if (this.#opts.upstream) this.compactor.pump();
    });
  }

  /** Tokens of one model call of the client: calibration, anchor and the turn's cache metric (as Session.noteUsage in the pi adapter). */
  usage(u: Usage, agent?: string, session?: string): Promise<void> {
    return this.#run(() => {
      const S = this.#sess(agent, session);
      const tokens = u.input + u.cacheRead + u.cacheWrite;
      const a = S.meta && makeAnchor(u.sentBytes, tokens);
      if (a) this.#anchor = { ...a, ...S.meta! };
      this.#bpt = calibrate(u.sentBytes, tokens);
      if (!S.flags) return;
      S.use.cacheRead += u.cacheRead;
      S.use.cacheWrite += u.cacheWrite;
      S.use.input += u.input;
      S.use.calls++;
      S.timer?.refresh();
    });
  }

  #flushTurn(S: Sess): void {
    const f = S.flags;
    const u = S.use;
    S.use = { cacheRead: 0, cacheWrite: 0, input: 0, calls: 0 };
    if (!f || u.calls === 0) return;
    S.flags = { viewChanged: false, tailStartChanged: false }; // a retry of the same turn reuses the view and tail
    try {
      this.#store.appendMetric({ at: new Date().toISOString(), cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, input: u.input, ...f });
    } catch {}
  }

  #pinnedFor(ids: readonly number[]): string {
    const lines: string[] = [];
    for (const id of ids) {
      const m = this.#store.readMessage(id);
      if (m) lines.push(pinLine(id, this.#label(m.kind), m.text));
    }
    return renderPinned(lines);
  }
  #pinnedBytes = (ids: number[]): number => Buffer.byteLength(this.#pinnedFor(ids), "utf8");

  pin(id: number): Promise<string> {
    return this.#run(() => {
      const r = addPin(this.pins, id, this.tree.count, this.#pinnedBytes);
      if ("error" in r) return r.error;
      this.pins = r.pins;
      this.#store.writeJson("pins.json", { pins: this.pins });
      return `pinned message ${id}; it shows in <pinned> from the next turn`;
    });
  }

  unpin(id: number): Promise<string> {
    return this.#run(() => {
      const r = removePin(this.pins, id);
      if ("error" in r) return r.error;
      this.pins = r.pins;
      this.#store.writeJson("pins.json", { pins: this.pins });
      return `unpinned message ${id}; it leaves <pinned> from the next turn`;
    });
  }

  pinList(): string {
    return this.pins.length ? this.#pinnedFor(this.pins).replace(/^<pinned>\n|<\/pinned>\n$/g, "").trimEnd() : "no pins";
  }

  zoom(id: number, n: number, page = 1, depth = 1): string {
    const node = fromName(id, n);
    if (!node) throw new UserError(`zoom(${id}, ${n}): n must be a power of 2 and id a multiple of n`);
    if (id + n > this.tree.count) throw new UserError(`zoom(${id}, ${n}): beyond the chat (${this.tree.count} messages)`);
    const [l, i] = node;
    if (l === 0) {
      const m = this.#store.readMessage(id);
      if (!m) throw new UserError(`message ${id} not found`);
      const pages = Math.max(1, Math.ceil(m.text.length / PAGE_CHARS));
      if (page < 1 || page > pages) throw new UserError(`page ${page} out of range 1..${pages}`);
      const body = m.text.slice((page - 1) * PAGE_CHARS, page * PAGE_CHARS);
      return `message ${id} (${this.#label(m.kind)})${pages > 1 ? `, page ${page} of ${pages}; zoom(${id}, 1, page ${page + 1}) for the next` : ""}:\n${body}`;
    }
    if (!Number.isInteger(depth) || depth < 1 || depth > MAX_DEPTH) throw new UserError(`depth must be an integer 1..${MAX_DEPTH}`);
    return capLines(zoomTargets(l, i, depth).map(([ll, ii]) => viewLine(this.tree, ll, ii)));
  }

  date(id: number): string {
    const m = this.#store.readMessage(id);
    if (!m) throw new UserError(`message ${id} not found`);
    return `${m.date} (local: ${new Date(m.date).toString()})`;
  }

  #sizeOf = (l: number, i: number): number => viewLineBytes(this.tree, l, i);
  #canMerge = (l: number, i: number): boolean => this.tree.isBuilt(l, i);

  #sess(agent = "", session = ""): Sess {
    const k = `${agent}\0${session}`;
    let x = this.#sessions.get(k);
    if (!x) {
      x = { key: k, turn: undefined, flags: undefined, use: { cacheRead: 0, cacheWrite: 0, input: 0, calls: 0 }, timer: undefined, meta: undefined, done: undefined };
      this.#sessions.set(k, x);
      for (const [kk, v] of this.#sessions) if (this.#sessions.size > 64 && !v.timer && v !== x) this.#sessions.delete(kk);
    }
    return x;
  }

  #saveView(): void {
    this.#store.writeJson("view.json", { view: this.view.state(), curTurn: this.#curTurn, ...(this.tailState && { tail: this.tailState }), ...(this.#lastViewHash && { vh: this.#lastViewHash }) });
  }

  #budget = (fixed: number, req: ContextReq, s: number, viewEnd: number, changed: boolean): BudgetInfo => {
    const anchor = anchorFor(this.#anchor, { mode: "view", turnId: this.#cs.turn ?? this.#curTurn, s, viewEnd, changed });
    const upper = this.limits.turnBytes > 0 && req.turnBytes > 0 ? Math.min(this.limits.turnBytes, req.turnBytes) : this.limits.turnBytes || req.turnBytes;
    const b = turnBudget({ window: this.#window(req.window), maxTokens: req.maxOutput, fixedBytes: req.fixedBytes + fixed, upper, bytesPerToken: this.#bpt, anchor });
    return { bytes: b.bytes, raw: b.raw, fits: b.fits, reserve: b.reserve, bytesPerToken: b.bytesPerToken, fixedBytes: req.fixedBytes, viewBytes: fixed };
  };

  /** View, pinned and tail blocks for one request. Waiting for leaves happens between two queued builds, so appends are never held up by it. */
  async context(repo: string, req: ContextReq): Promise<ContextResult> {
    let prev: number | undefined;
    let mine: number | undefined;
    const late = () => req.deadline !== undefined && Date.now() > req.deadline;
    const gone = (): ContextResult => ({ fits: false, reason: "deadline", count: this.tree.count });
    const S = this.#sess(req.agent, req.session);
    if (req.turn !== undefined && S.done?.key === req.turn) return S.done.result; // a late answer: the turn was built already, state stays
    const before = { turn: S.turn, flags: S.flags, global: this.#curTurn };
    for (let pass = 0; ; pass++) {
      const r = await this.#run(() => {
        if (late()) {
          // nobody is waiting: leave the turn state as it was before this request touched it
          if (prev !== undefined) {
            (S.turn = before.turn), (S.flags = before.flags);
            if (this.#curTurn === mine) this.#curTurn = before.global; // not over another session's newer turn
          }
          return gone();
        }
        this.#apply(this.#opts.limits());
        this.#lastRepo = repo;
        this.#cs = S;
        if (prev === undefined) {
          S.flags = undefined;
          prev = S.turn ?? this.#curTurn;
          S.turn = mine = this.#curTurn = this.tree.count;
        }
        let tb: number | undefined;
        for (let k = 0; ; k++) {
          const r = this.#build(repo, req, this.tree.count, prev, tb, k < 2, pass === 0);
          if (typeof r !== "number") return r;
          tb = r; // the fixed part left too little for a turn: build again with a smaller tail
        }
      });
      if (!("wait" in r)) {
        const out = { ...r, ...(this.limits.window !== undefined && { window: this.#window(req.window) }), ...(this.limits.ignored.length > 0 && { ignored: this.limits.ignored }) };
        if (req.turn !== undefined && out.fits) S.done = { key: req.turn, result: out };
        return out;
      }
      await this.compactor.waitLeaves(r.wait, Math.min(this.#opts.waitCapMs ?? 60_000, req.deadline === undefined ? Infinity : Math.max(0, req.deadline - Date.now())));
    }
  }

  #window = (model: number | undefined): number | undefined => windowFor(model, this.limits.window, this.limits.windowRaise);
  #label = (kind: string): string => (kind === "pygmy" ? this.limits.agentName.toLowerCase() : kind);

  #prompt(repo: string | undefined): string {
    return promptFor({ agentName: this.limits.agentName, docs: !!repo && !!this.#docs.read(repo), historySearch: this.limits.historySearch });
  }

  #apply(l: Limits): void {
    this.limits = l;
    this.view.high = l.viewHigh;
    this.view.low = l.viewLow;
    this.compactor.concurrency = l.concurrency;
  }

  #build(repo: string, req: ContextReq, total: number, prevTurn: number, forceTb: number | undefined, canShrink: boolean, allowWait: boolean): ContextResult | { wait: number } | number {
    const pinned = this.#pinnedFor(this.pins);
    const p = (this.#opts.planTurn ?? planTurn)({
      total, prevTurn, forceTb, canShrink, allowWait,
      tailBytes: this.limits.tailBytes, tailStep: this.limits.tailStep,
      view: this.view, tailState: this.tailState, tree: this.tree,
      kinds: this.#store.kinds, sizes: this.#store.sizes, readMessage: (i) => this.#store.readMessage(i),
      label: this.#label, pinned, docsBlock: this.#docs.read(repo), extraFixed: Buffer.byteLength(this.#prompt(repo), "utf8"),
      refused: this.#refused, hasUpstream: !!this.#opts.upstream,
      nowMs: (this.#opts.now ?? Date.now)(),
      lastViewHash: this.#lastViewHash, lastTailStart: this.#lastTailStart,
      budget: (fixed, s, viewEnd, changed) => this.#budget(fixed, req, s, viewEnd, changed),
    });
    const fallback = (reason: "leaves" | "size"): ContextResult => {
      this.#catching = true;
      this.#saveView();
      this.tree.unpark();
      if (this.#opts.upstream) this.compactor.pump();
      return { fits: false, reason, count: total };
    };
    switch (p.kind) {
      case "retry":
        return p.tb;
      case "wait":
        return { wait: p.s };
      case "fallback":
        if (p.refused !== undefined) this.#refused = p.refused;
        return fallback(p.reason);
      case "budget":
        this.#lastBudget = p.budget;
        this.#budgetFallbacks++;
        this.#saveView();
        return { fits: false, reason: "budget", count: total, budget: this.#lastBudget };
    }
    this.#catching = false;
    this.#refused = undefined;
    this.tailStart = p.s;
    this.view = p.view;
    if (p.merges > 0) {
      this.compactor.cv.drain(this.#sizeOf, this.#canMerge); // the compaction view re-merges with the chat view
      this.compactor.saveCv();
    }
    this.tailState = p.tailState;
    this.#lastViewHash = p.hash;
    this.#lastTailStart = p.s;
    this.#saveView();
    this.#cs.flags = { viewChanged: p.viewChanged, tailStartChanged: p.tailJumped };
    this.#cs.meta = { mode: "view", turnId: this.#cs.turn ?? this.#curTurn, s: p.s, viewEnd: this.view.end };
    this.#lastBudget = p.budget;
    return { fits: true, blocks: p.blocks, viewClose: p.viewClose, tailAt: p.tailAt, tailStart: p.s, viewEnd: this.view.end, count: total, viewChanged: p.viewChanged, tailJumped: p.tailJumped, budget: p.budget, prompt: this.#prompt(repo) };
  }

  status(): string {
    const v = this.view.bytes(this.#sizeOf) + Buffer.byteLength(this.#pinnedFor(this.pins), "utf8");
    const c = this.compactor.cv.bytes(this.#sizeOf);
    const er = this.#store.readErrors(3);
    let met: string[] = [];
    try {
      met = formatSummary(summarize(this.#store.readMetrics()));
    } catch {}
    const b = this.#lastBudget;
    const { tailBytes, tailStep } = this.limits;
    const docs = this.#lastRepo ? this.#docs.read(this.#lastRepo) : "";
    return [
      `pygmy chat: ${this.key}`,
      `messages: ${this.tree.count}  nodes built: ${this.tree.nodes.size}`,
      `pending leaves: ${this.tree.pendingLeaves()}  ready merges: ${this.tree.pendingMerges()}  running: ${this.tree.busyCount()}`,
      `view: ${this.view.lines.length} lines, ${v} bytes, covers 0..${this.view.end - 1}${this.view.draining ? " (draining)" : ""}`,
      `tail: from message ${this.tailStart}${tailStep > 0 ? ` (frozen; jumps past ${Math.round((tailBytes + tailStep) / KB)} KB back to ${Math.round(tailBytes / KB)} KB)` : ""}`,
      `pins: ${this.pins.length}`,
      docs ? `docs map: ${DOCS_MAP_PATH}, ${(Buffer.byteLength(docs, "utf8") / KB).toFixed(1)} KB` : "docs map: none",
      b ? `turn budget: ${Math.round(b.bytes / KB)} KB (window-based ${Math.round(b.raw / KB)} KB; client-fixed ${Math.round(b.fixedBytes / KB)} KB, view+pinned+tail+docs ${Math.round(b.viewBytes / KB)} KB, ${b.bytesPerToken.toFixed(2)} bytes/token); floor 64 KB; ${this.#budgetFallbacks} budget fallbacks` : "turn budget: computed at the first context request",
      ...met,
      `compaction view: ${this.compactor.cv.lines.length} lines, ${c} bytes`,
      this.#opts.upstream ? `compactor: upstream configured, model ${this.#opts.upstream.model}` : "compactor: no upstream configured",
      `compactor errors: ${this.compactor.errors}${this.compactor.lastError ? ` (last: ${this.compactor.lastError})` : ""}${this.compactor.pausedFor() ? `; paused: ${this.compactor.pausedFor()}` : ""}`,
      `errors.jsonl (last 64 KB): ${er.total} entries (leaf ${er.leaf}, merge ${er.merge})${this.#catching ? "; the client sends its own newest messages until the tree is caught up" : ""}`,
      ...er.last.map((r) => `  ${r.at} ${r.job} ${r.l}:${r.i} try ${r.try}: ${r.cls}${r.status ? ` ${r.status}` : ""}${r.type ? ` ${r.type}` : ""}${r.fallback ? " fallback" : ""}${r.parked ? " parked" : ""}${r.paused ? " paused" : ""}`),
    ].join("\n");
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    await this.#queue;
    this.#closed = true;
    for (const x of this.#sessions.values()) clearTimeout(x.timer);
    this.compactor.stop();
    this.#store.release();
  }
}
