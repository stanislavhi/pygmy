// Builds tree nodes with up to 4 concurrent nested calls (spec 4).
import type { LlmMessage as Message, LlmReply as AssistantMessage } from "./llm.ts";
import { type Job, type Tree, nameOf, span } from "../tree.ts";
import { type View } from "../view.ts";
import { lineText, renderBlocks, viewLine, viewLineBytes } from "../render.ts";
import { extractIds, unionIds } from "../ids.ts";
import { callMetric } from "../metrics.ts";
import { STREAMING_CONCURRENCY, startMode } from "../policy.ts";
import { LIMIT, UNII_PROMPT, leafTask, mergeTask, tooLong } from "../prompt.ts";
import { AUTO_CLIPPED, autoClip, autoClipMerge, headBytes, leafText } from "../nodes.ts";
import { type ErrInfo, PauseError, RATE_LIMIT_BUDGET_MS, backoffMs, describeError, isQuota, isRateLimit } from "../retry.ts";
import type { Store } from "./store.ts";
import type { Llm } from "./llm.ts";

export const MAX_CONCURRENT = 4;
const MAX_TRIES = 5;
export const sleepAbortable = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(done, ms);
    t.unref?.(); // a sleeping job never delays process exit
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      res();
    }
    signal.addEventListener("abort", done);
  });
/** What the owner shows for an error: class and status only, never provider text. */
const errLabel = (i: ErrInfo): string => `${i.cls}${i.status ? ` (${i.status})` : ""}`;
type Ctx = { job: "leaf" | "merge"; l: number; i: number };
const MAX_REFUSALS = 2; // refusals are near-deterministic: one retry, then the fallback
const MAX_FAILS = 3; // failed tries (error, empty or thinking-only reply) before a leaf gets the auto-clipped fallback
const bytes = (s: string): number => Buffer.byteLength(s, "utf8");
const textOf = (m: AssistantMessage): string =>
  m.content.filter((b) => b.type === "text").map((b: any) => b.text).join("").trim();
const user = (blocks: string[]): Message => ({
  role: "user",
  content: blocks.map((text) => ({ type: "text" as const, text })),
  timestamp: Date.now(),
});

export class Compactor {
  tree: Tree;
  store: Store;
  cv: View; // compaction view (16-32 KB), persisted by the owner via saveCv
  llm: Llm;
  saveCv: () => void;
  onChange: () => void;
  errors = 0;
  lastError = "";
  concurrency: number;
  private sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private rnd: () => number;
  private coolUntil = 0; // shared by all jobs: after a 429 every call waits
  private rlStreak = 0;
  private now: () => number;
  private ready: (() => PauseError["cls"] | undefined) | undefined;
  private urgent: (() => boolean) | undefined; // the owner needs full speed even while the main agent streams
  private paused: "quota" | undefined; // sticky for this process: more calls would fail the same way
  private pauseLogged = new Set<string>();
  private logged = new WeakSet<object>(); // errors already written to errors.jsonl by compress
  private waiters = new Set<() => void>();
  private stopped = false;
  /** The main agent is streaming (agent_start..agent_end): no new job starts, unless a turn waits on leaves. */
  streaming = false;
  private waiting = 0;
  private prompt: () => string;
  private label: (kind: string) => string;
  private ctl = new AbortController();

  constructor(a: { tree: Tree; store: Store; cv: View; llm: Llm; saveCv: () => void; onChange: () => void; concurrency?: number; sleep?: (ms: number, signal: AbortSignal) => Promise<void>; rnd?: () => number; now?: () => number; ready?: () => PauseError["cls"] | undefined; urgent?: () => boolean; prompt?: () => string; label?: (kind: string) => string }) {
    this.concurrency = Math.max(1, a.concurrency ?? MAX_CONCURRENT);
    this.prompt = a.prompt ?? (() => UNII_PROMPT);
    this.label = a.label ?? ((k) => k);
    this.sleep = a.sleep ?? sleepAbortable;
    this.rnd = a.rnd ?? Math.random;
    this.now = a.now ?? Date.now;
    this.ready = a.ready;
    this.urgent = a.urgent;
    this.tree = a.tree;
    this.store = a.store;
    this.cv = a.cv;
    this.llm = a.llm;
    this.saveCv = a.saveCv;
    this.onChange = a.onChange;
  }

  stop(): void {
    this.stopped = true;
    this.ctl.abort();
  }

  private sizeOf = (l: number, i: number): number => viewLineBytes(this.tree, l, i);
  private canMerge = (l: number, i: number): boolean => this.tree.isBuilt(l, i);

  /** Why no call can start now (provider switch, quota), or undefined. */
  pausedFor(): string | undefined {
    return this.paused ?? this.ready?.();
  }

  private pauseOnce(cls: ErrInfo["cls"], info: Partial<ErrInfo> = {}): void {
    const key = this.paused ?? cls;
    if (this.pauseLogged.has(key)) return;
    this.pauseLogged.add(key);
    this.logError("leaf", 0, 0, 0, { cls, ...info }, { paused: true });
  }

  /** Throws PauseError while no call may start. A provider pause logs once and ends when the provider matches again. */
  private checkRunnable(): void {
    const why = this.paused ? "quota" : this.ready?.();
    if (!why) {
      this.pauseLogged.delete("provider_mismatch");
      return;
    }
    this.pauseOnce(this.paused ? "other" : (why as ErrInfo["cls"]), this.paused ? { type: "quota" } : {});
    throw new PauseError(this.paused ? "other" : (why as ErrInfo["cls"]), `compactor paused: ${why}`);
  }

  /** Start every job the queues allow. */
  pump(): void {
    if (this.stopped) return;
    if (this.pausedFor()) {
      this.pauseOnce(this.paused ? "other" : "provider_mismatch", this.paused ? { type: "quota" } : {});
      return;
    }
    this.pauseLogged.delete("provider_mismatch");
    const live = startMode({ streaming: this.streaming, waiting: this.waiting > 0, urgent: this.streaming && !!this.urgent?.() }) === "live";
    const room = (live ? Math.min(this.concurrency, STREAMING_CONCURRENCY) : this.concurrency) - this.tree.busyCount();
    if (room <= 0) return;
    for (const job of live ? this.tree.nextLiveLeaves(room) : this.tree.nextJobs(room)) {
      this.tree.start(job);
      void this.run(job);
    }
  }

  /** Idle gate: called with true at agent_start, false at agent_end (which resumes work at once). */
  setStreaming(on: boolean): void {
    this.streaming = on;
    if (!on) this.pump();
  }

  private async run(job: Job): Promise<void> {
    try {
      const [l, i, out] = job.kind === "leaf" ? [0, job.i, await this.leaf(job.i)] : [job.l, job.i, await this.merge(job.l, job.i)];
      this.tree.finish(job);
      this.build(l, i, out.text, out.ids);
    } catch (e: any) {
      this.tree.fail(job);
      if (!this.stopped && !(e instanceof PauseError)) {
        const info = describeError(e);
        if (!(typeof e === "object" && e && this.logged.has(e))) this.logError(job.kind, job.kind === "leaf" ? 0 : job.l, job.i, 0, info);
        this.errors++;
        this.lastError = errLabel(info);
      }
    }
    this.wake();
    this.pump();
  }

  private metric(at: Ctx, ms: number, stopReason?: string, usage?: any): void {
    try {
      this.store.appendMetric?.(callMetric({ job: at.job, l: at.l, i: at.i, ms, stopReason, usage }));
    } catch {} // diagnostics must never break the build
  }

  private logError(job: "leaf" | "merge", l: number, i: number, tryNo: number, info: ErrInfo, flags: { fallback?: true; parked?: true; paused?: true; stop?: string; out?: number } = {}): void {
    try {
      this.store.appendError?.({ at: new Date().toISOString(), job, l, i, try: tryNo, ...info, ...flags });
    } catch {} // diagnostics must never break the build
  }

  private build(l: number, i: number, text: string, ids: string[]): void {
    if (this.stopped) return; // after stop()/release nothing is written
    const rec = { l, i, text, size: bytes(text), ...(ids.length && { ids }) };
    if (!this.tree.isBuilt(l, i)) this.store.appendNode(rec); // a node is logged once
    this.tree.markBuilt(l, i, { text, size: rec.size, ids });
    while (this.tree.isBuilt(0, this.cv.end)) this.cv.append(this.cv.end, this.sizeOf, this.canMerge);
    if (this.stopped) return;
    this.saveCv();
  }

  private wake(): void {
    for (const w of [...this.waiters]) w();
    this.onChange();
  }

  /** Resolve once no leaf before `s` is unbuilt, or after capMs. */
  async waitLeaves(s: number, capMs: number): Promise<boolean> {
    this.tree.unpark();
    this.tree.wanted = s; // the leaves this wait needs go before ready merges
    this.waiting++;
    try {
      return await this.waitLoop(s, capMs);
    } finally {
      this.waiting--;
      this.tree.wanted = undefined;
    }
  }

  private async waitLoop(s: number, capMs: number): Promise<boolean> {
    this.pump();
    const deadline = Date.now() + capMs;
    while (this.tree.unbuiltBefore(s) > 0 && !this.stopped) {
      if (this.tree.busyCount() === 0 && this.pausedFor()) return false; // paused: waiting is useless
      if (this.tree.stuckBefore(s)) return false; // nothing runs and all that remains is parked
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await new Promise<void>((res) => {
        const done = () => {
          clearTimeout(t);
          this.waiters.delete(done);
          res();
        };
        const t = setTimeout(done, Math.min(left, 2000));
        this.waiters.add(done);
      });
    }
    return this.tree.unbuiltBefore(s) === 0;
  }

  /** Context for a call: compaction-view lines wholly before message `end`, in 4-line blocks. */
  private viewBlocks(end: number): string[] {
    return renderBlocks(this.cv.before(end).map(([l, i]) => viewLine(this.tree, l, i))).blocks;
  }

  private async leaf(i: number): Promise<{ text: string; ids: string[] }> {
    const m = this.store.readMessage(i);
    if (!m) throw new Error(`message ${i} missing`);
    const ids = extractIds(m.text);
    const kind = this.label(m.kind);
    const short = leafText(kind, m.text);
    if (bytes(short) <= LIMIT) return { text: short, ids }; // a short message stays word for word, with its kind
    const text = await this.compress({ job: "leaf", l: 0, i }, [...this.viewBlocks(i), leafTask(i, kind, m.text)], autoClip(kind, m.text));
    return { text, ids };
  }

  private async merge(l: number, i: number): Promise<{ text: string; ids: string[] }> {
    const a = this.tree.get(l - 1, 2 * i)!;
    const b = this.tree.get(l - 1, 2 * i + 1)!;
    const ids = unionIds(a.ids ?? [], b.ids ?? []);
    if (a.size + 1 + b.size <= LIMIT) return { text: `${a.text}\n${b.text}`, ids };
    const { id } = nameOf(l, i);
    const na = nameOf(l - 1, 2 * i);
    const nb = nameOf(l - 1, 2 * i + 1);
    const lineA = lineText(na.id, na.n, a.text); // plain: dates and ids are render-time, never part of what the model writes
    const lineB = lineText(nb.id, nb.n, b.text);
    const end = id + span(l);
    const text = await this.compress(
      { job: "merge", l, i },
      [...this.viewBlocks(end), mergeTask(`${na.id}+${na.n}`, `${nb.id}+${nb.n}`, lineA, lineB, id, end - 1)],
      autoClipMerge(a.text, b.text),
    );
    return { text, ids };
  }

  /**
   * Up to 5 tries in one conversation; keeps the shortest line. A failed try (error, empty or thinking-only
   * reply) counts toward MAX_FAILS; a rate-limit error (429/overloaded) backs off and counts for nothing, but a job
   * parks after RATE_LIMIT_BUDGET_MS of waiting; then `fallback` is the node, or the error is thrown when there is none.
   * A pause (provider switch, quota) throws PauseError: no fail, no fallback.
   */
  private async compress(at: Ctx, blocks: string[], fallback?: string): Promise<string> {
    const messages: Message[] = [user(blocks)];
    let best: { text: string; size: number } | undefined;
    let fails = 0;
    let refusals = 0;
    let tries = 0;
    let lastErr: unknown;
    let lastInfo: ErrInfo = { cls: "other" };
    let rlSpent = 0;
    while (tries < MAX_TRIES && fails < MAX_FAILS && refusals < MAX_REFUSALS) {
      let reply: AssistantMessage;
      let text: string;
      this.checkRunnable();
      const wait = this.coolUntil - this.now();
      if (wait > 0) {
        const ms = wait + Math.floor(this.rnd() * Math.min(wait, 5000)); // jitter: sleepers must not wake together
        if (rlSpent + ms > RATE_LIMIT_BUDGET_MS) {
          const err = new Error("rate-limit wait budget spent");
          this.logged.add(err);
          this.logError(at.job, at.l, at.i, tries + fails, { cls: "rate_limit" }, { parked: true });
          throw err;
        }
        rlSpent += ms;
        await this.sleep(ms, this.ctl.signal);
        if (this.stopped) throw new Error("compactor stopped");
        this.checkRunnable();
      }
      const t0 = Date.now();
      try {
        reply = await this.llm(this.prompt(), messages, this.ctl.signal, { job: at.job });
        this.metric(at, Date.now() - t0, reply.stopReason, reply.usage);
        text = textOf(reply);
      } catch (e) {
        if (this.stopped) throw e;
        if (!(e instanceof PauseError)) this.metric(at, Date.now() - t0, "error");
        if (e instanceof PauseError) {
          this.pauseOnce(e.cls);
          throw e;
        }
        const info = describeError(e);
        if (isQuota(e)) {
          this.paused = "quota";
          this.pauseOnce("other", { type: "quota", ...(info.status && { status: info.status }) });
          throw new PauseError("other", "compactor paused: quota");
        }
        if (isRateLimit(e)) {
          const now = this.now();
          if (now >= this.coolUntil) this.coolUntil = now + backoffMs(this.rlStreak++, this.rnd); // concurrent failures of one window grow the streak once
          this.logError(at.job, at.l, at.i, tries + fails + 1, info);
          continue;
        }
        lastErr = e;
        lastInfo = info;
        fails++;
        if (info.cls === "refused") refusals++;
        this.logError(at.job, at.l, at.i, tries + fails, info);
        continue;
      }
      this.rlStreak = 0;
      if (!text) {
        lastErr = new Error("empty compaction reply");
        lastInfo = { cls: "empty_reply" };
        fails++;
        this.logError(at.job, at.l, at.i, tries + fails, lastInfo, { stop: reply.stopReason, out: reply.usage?.output });
        continue;
      }
      tries++;
      const size = bytes(text);
      if (!best || size < best.size) best = { text, size };
      if (size <= LIMIT) break;
      messages.push(reply, user([tooLong(size, text)]));
    }
    if (best) return best.size <= LIMIT ? best.text : headBytes(best.text, LIMIT - bytes(AUTO_CLIPPED)) + AUTO_CLIPPED; // the model kept going over: never store a longer line
    if (fallback !== undefined && !this.stopped) {
      this.logError(at.job, at.l, at.i, tries + fails, lastInfo, { fallback: true });
      return fallback;
    }
    const err = lastErr instanceof Error ? lastErr : new Error("compaction failed");
    this.logged.add(err);
    throw err;
  }
}
