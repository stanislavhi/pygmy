// pygmy for pi: never-ending chat memory, on by default in interactive sessions, forward only (a resumed session with earlier history runs in split mode: that history stays pi's context); --pygmy forces it with import (not for split sessions); PYGMY_PI_AUTO=0 disables auto-on.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { decideActivation } from "../../../packages/core/src/activation.ts";
import { boundaryKey, parseBoundary } from "../../../packages/core/src/split.ts";
import { messageBytes } from "../../../packages/core/src/turn.ts";
import { piCompactionReserve, tailStepBytes } from "../../../packages/core/src/budget.ts";
import { markView } from "../../../packages/core/src/io/cache.ts";
import { pickCompactorModel } from "./model.ts";
import { discover, dryRunLines, listWorktrees, orderSessions, readBranch, sessionMarker, type Skip } from "./history.ts";
import { selectImport } from "../../../packages/core/src/io/logger.ts";
import { chatDir as chatDirIn, repoKey } from "../../../packages/core/src/io/repo.ts";
import { makeLlm } from "./llm.ts";
import { type Limits, PROMPT, Session, cancelThreshold } from "./session.ts";
import { liveLockPid, otherLiveChats } from "../../../packages/core/src/io/store.ts";
import { READ_ONLY_PIN, registerTools } from "./tools.ts";
import { SideSession } from "./readonly.ts";
import { ChatReader } from "../../../packages/core/src/io/reader.ts";

const kb = (v: unknown, dflt: number): number => {
  const n = Number(v);
  return (Number.isFinite(n) && n > 0 ? n : dflt) * 1024;
};

/** The chat store, resolved when used so a test can move HOME. */
const chatsRoot = (): string => join(homedir(), ".pi", "agent", "pygmy");
const chatDir = (key: string): string => chatDirIn(chatsRoot(), key);

export default function (pi: ExtensionAPI) {
  pi.registerFlag("pygmy", { type: "boolean", default: false, description: "Force the pygmy never-ending chat memory on, importing this session (it is on automatically in interactive sessions, forward only; PYGMY_PI_AUTO=0 disables that; a split session is never imported)" });
  pi.registerFlag("pygmy-model", { type: "string", default: "", description: "pygmy compactor model (provider/id); default: claude-haiku-5-5 on the session's own provider" });
  pi.registerFlag("pygmy-prefix-kb", { type: "string", default: "256", description: "pygmy: a resumed session whose earlier history is bigger than this KB is compacted once by pi before pygmy starts forward-only" });
  pi.registerFlag("pygmy-tail-kb", { type: "string", default: "256", description: "pygmy verbatim tail size in KB (with the step, the tail moves between this and this + --pygmy-tail-step-kb)" });
  pi.registerFlag("pygmy-tail-step-kb", { type: "string", default: "64", description: "pygmy: the verbatim tail is frozen between jumps and may grow this many KB past --pygmy-tail-kb before it jumps (cache stability); 0 recomputes it every turn" });
  pi.registerFlag("pygmy-turn-kb", { type: "string", default: "0", description: "pygmy: in-turn context cap, KB; 0 = dynamic (context window minus output reserve minus system, tools, view, pinned and tail), capped at 768 KB; a positive value overrides that cap" });
  pi.registerFlag("pygmy-view-low-kb", { type: "string", default: "64", description: "pygmy view size after a merge batch, KB" });
  pi.registerFlag("pygmy-view-high-kb", { type: "string", default: "128", description: "pygmy view size that starts a merge batch, KB" });

  pi.registerFlag("pygmy-read", { type: "boolean", default: false, description: "pygmy: start this session read-only: a snapshot of the chat in the system prompt, zoom/date/chats read it, nothing is written (also the default when another process holds the chat)" });
  pi.registerFlag("pygmy-concurrency", { type: "string", default: "4", description: "pygmy: concurrent summarization calls (default 4; lower it when several repos run pygmy on one account)" });

  let session: Session | undefined;
  let side: SideSession | undefined;
  let toolsRegistered = false;
  const ensureTools = () => {
    if (toolsRegistered) return;
    toolsRegistered = true;
    registerTools(pi, () => session, new ChatReader(chatsRoot()), () => side?.slug); // pi accepts registerTool after startup (see dynamic-tools.ts), so tools appear on first activation
  };

  /** Read-only side session on this repo's chat: never takes the lock, never writes. */
  const openSide = (ctx: ExtensionContext, forced: boolean): string => {
    const key = repoKey(ctx.cwd);
    side = new SideSession(new ChatReader(chatsRoot()), key, chatDir(key), forced);
    ensureTools();
    const pid = side.owner();
    return `pygmy: read-only${pid !== undefined ? ` (chat held by pid ${pid})` : ""}: snapshot of ${side.snapshot.count} messages in the prompt; zoom, date and chats read the chat; nothing is written. /pygmy for details`;
  };
  const on = () => pi.getFlag("pygmy") === true;

  const backlogText = (s: Session): string | undefined => {
    const b = s.backlog();
    return b && `pygmy: backlog of ${b.leaves} unbuilt leaves and ${b.merges} ready merges (${b.built}/${b.total} nodes built); until it is caught up the newest messages that fit are sent, then pygmy takes over at a turn start.`;
  };

  /** Other pygmy chats of this machine with a live process share the account's rate limit. */
  const sharedNote = (s: Session): string => {
    const o = otherLiveChats(dirname(s.store.dir), s.store.dir);
    return o.length ? `\nNote: ${o.length} other pygmy chat(s) are live on this machine (${o.map((x) => `${x.slug} pid ${x.pid}`).join(", ")}); their summarization shares this account's rate limit (see --pygmy-concurrency).` : "";
  };

  /** Open the chat for this pi session. Returns a message for the user and whether pygmy is now on. */
  const activate = (ctx: ExtensionContext, opts: { importHistory?: boolean; split?: boolean }): { on: boolean; text: string; backlog?: string } => {
    const picked = pickCompactorModel(String(pi.getFlag("pygmy-model") ?? ""), ctx.model?.provider, (p, id) => !!ctx.modelRegistry.find(p, id));
    if ("error" in picked) return { on: false, text: `pygmy: off for this session: ${picked.error}` };
    const limits: Limits = {
      tailBytes: kb(pi.getFlag("pygmy-tail-kb"), 256),
      tailStep: tailStepBytes(pi.getFlag("pygmy-tail-step-kb")),
      turnBytes: kb(pi.getFlag("pygmy-turn-kb"), 768),
      viewHigh: kb(pi.getFlag("pygmy-view-high-kb"), 128),
      viewLow: kb(pi.getFlag("pygmy-view-low-kb"), 64),
      model: picked.spec,
      pinProvider: !picked.explicit,
      concurrency: Math.min(64, Math.max(1, Math.floor(Number(pi.getFlag("pygmy-concurrency"))) || 4)),
    };
    const key = repoKey(ctx.cwd);
    try {
      const s = opts.split ? Session.openSplit(ctx, key, chatDir(key), limits, makeLlm) : Session.open(ctx, key, chatDir(key), limits, makeLlm);
      if (typeof s === "string" && s.startsWith("split: ")) return { on: false, text: `pygmy: off (cannot resume forward-only: ${s.slice(7)}; /compact then /pygmy on)` };
      if (typeof s === "string") return { on: false, text: `pygmy: chat for ${key} is open in another process (${s}); pygmy is off for this session` };
      session = s;
      // Tool schemas as sent to the model: the active tools' name, description and parameters (ExtensionAPI getActiveTools / getAllTools).
      s.piReserve = (m) => piCompactionReserve(pi.getSettings().compaction, m);
      s.toolBytes = () => {
        const on = new Set(pi.getActiveTools());
        return pi.getAllTools().filter((t) => on.has(t.name)).reduce((a, t) => a + Buffer.byteLength(JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters })), 0);
      };
      for (const n of s.store.notices) ctx.ui.notify(n, "warning");
      let text = `pygmy: on, chat ${key}`;
      if (s.boundary) {
        text = `pygmy: on (split session; earlier history stays as pi's context), chat ${key}`; // never imported: the prefix would duplicate it
      } else if (opts.importHistory !== undefined) {
        const h = ctx.sessionManager.getHeader();
        const ts = h ? Date.parse(h.timestamp) : NaN;
        const at = Number.isFinite(ts) ? ts : Date.now();
        const r = s.importHistory(opts.importHistory, { text: sessionMarker(h?.cwd ?? ctx.cwd, at, key, listWorktrees(key)), ts: at });
        if (opts.importHistory) {
          text += `\nImported ${r.messages} messages from ${r.entries} transcript entries of this session.`;
          if (r.messages > 20) text += ` Summarization runs in the background on ${limits.model}.`;
          text += ` The next turn may show "(not summarized yet)" lines while the compactor catches up.`;
        } else {
          text += `\nNot imported: the model no longer sees this session's earlier messages (its context is replaced by the pygmy view).`;
        }
      }
      s.compactor.pump();
      ensureTools();
      return { on: true, text, backlog: backlogText(s) };
    } catch (e: any) {
      const broken = session;
      session = undefined;
      broken?.abandon(); // release the chat lock: a half-activated session must not stay open
      return { on: false, text: `pygmy: disabled: ${e?.message ?? e}` };
    }
  };

  const deactivate = async (): Promise<void> => {
    side = undefined;
    const s = session;
    session = undefined;
    await s?.close();
  };

  /** Whether this session has messages that the pygmy log does not hold, and whether it already has a split boundary (read only: opens nothing, creates nothing). */
  const historyState = (ctx: ExtensionContext, key: string): { unlogged: boolean; boundary: boolean } => {
    let marks: Record<string, any> = {};
    try {
      marks = JSON.parse(readFileSync(join(chatDir(key), "sessions.json"), "utf8")) ?? {};
    } catch {} // no chat yet: nothing is logged
    const id = ctx.sessionManager.getSessionId();
    const boundary = parseBoundary(marks[boundaryKey(id)]) !== undefined;
    const mark = typeof marks[id] === "number" ? marks[id] : 0;
    return { unlogged: selectImport(ctx.sessionManager.getBranch() as any[], mark).length > 0, boundary };
  };

  pi.on("session_start", (_e, ctx) => {
    if (session || side) return;
    if (pi.getFlag("pygmy-read") === true) {
      try {
        ctx.ui.notify(openSide(ctx, true), "info");
      } catch (e: any) {
        ctx.ui.notify(`pygmy: off (${e?.message ?? e})`, "warning");
      }
      return;
    }
    if (on()) {
      const r = activate(ctx, { importHistory: true }); // a resumed session (-c) must not lose its transcript; marks make this a no-op for fresh or already-logged sessions
      if (!r.on && r.text.includes("another process")) return void ctx.ui.notify(`${r.text}\n${openSide(ctx, false)}`, "warning");
      if (!r.on) ctx.ui.notify(r.text, "error");
      else if (r.backlog) ctx.ui.notify(r.backlog, "info");
      return;
    }
    try {
      const key = repoKey(ctx.cwd);
      const h = ctx.mode === "tui" ? historyState(ctx, key) : { unlogged: false, boundary: false };
      const d = decideActivation({
        depth: process.env.PI_SUBAGENT_DEPTH,
        interactive: ctx.mode === "tui", // hasUI is also true in rpc mode, which must stay plain pi
        auto: process.env.PYGMY_PI_AUTO,
        unloggedHistory: h.unlogged,
        hasBoundary: h.boundary,
        lockPid: liveLockPid(chatDir(key)),
      });
      if (!d.on && d.reason === "locked") return void ctx.ui.notify(openSide(ctx, false), "info");
      if (!d.on) return void (d.notice && ctx.ui.notify(d.notice, "info"));
      const split = d.mode === "split";
      const start = () => {
        // forward only: nothing past is ever imported automatically; split mode does not even log a marker or move the mark
        const r = activate(ctx, split ? { split: true } : { importHistory: false });
        if (!r.on) ctx.ui.notify(r.text, "warning");
        else if (split && d.notice) ctx.ui.notify(d.notice, "info");
        if (r.on && r.backlog) ctx.ui.notify(r.backlog, "info");
      };
      const budget = kb(pi.getFlag("pygmy-prefix-kb"), 256);
      if (split && !h.boundary && ctx.sessionManager.buildSessionProjection().messages.reduce((n: number, m: any) => n + messageBytes(m), 0) > budget) {
        // The prefix is frozen once the boundary is set, so it is bounded first: pi compacts once (ExtensionContext.compact), the boundary is set after it.
        ctx.ui.notify("pygmy: this session is large; pi compacts it once before pygmy starts forward-only", "info");
        ctx.compact({
          onComplete: () => {
            try {
              if (!session) start();
            } catch {} // the session was replaced meanwhile
          },
          onError: (e) => ctx.ui.notify(`pygmy: off (session too large to resume forward-only; /compact then /pygmy on): ${e?.message ?? e}`, "warning"),
        });
        return;
      }
      start();
    } catch (e: any) {
      ctx.ui.notify(`pygmy: off (${e?.message ?? e})`, "warning");
    }
  });

  pi.on("session_shutdown", deactivate);

  pi.on("before_agent_start", async (event, ctx: ExtensionContext) => {
    if (side) {
      // The snapshot is frozen for the session, so the system prompt stays byte-stable and cached; pi's own messages and compaction are untouched.
      const add = `${PROMPT}\n\n${side.snapshot.text}`;
      const o = event.systemPromptOptions;
      if (!o.appendSystemPrompt.includes(add)) o.appendSystemPrompt = o.appendSystemPrompt ? `${add}\n\n${o.appendSystemPrompt}` : add;
      return;
    }
    if (!session) return;
    if (session.boundaryGone(ctx)) {
      await deactivate();
      return void ctx.ui.notify("pygmy: off (the branch of this session no longer contains the point where pygmy started, e.g. after /tree or a fork)", "warning");
    }
    let active: boolean;
    try {
      active = await session.beginTurn(ctx);
    } catch (e: any) {
      ctx.ui.notify(`pygmy: turn setup failed, the newest messages that fit are sent: ${e?.message ?? e}`, "error");
      return;
    }
    if (!active) return; // fallback turn: pi's messages are sent, so the pygmy prompt would describe a view that is not sent
    // Mechanism: the Pygmy prompt is prepended to systemPromptOptions.appendSystemPrompt (the "addendum" section), which pi renders before project_context and skills, so the user's instructions come after it; no systemPrompt override, so other handlers' section edits stay. Stable text keeps the cache prefix.
    const o = event.systemPromptOptions;
    if (!o.appendSystemPrompt.includes(PROMPT)) o.appendSystemPrompt = o.appendSystemPrompt ? `${PROMPT}\n\n${o.appendSystemPrompt}` : PROMPT;
  });

  pi.on("context", (event) => {
    const messages = session?.context(event.messages as any[]);
    return messages ? { messages: messages as any } : undefined;
  });

  pi.on("message_end", (event) => {
    session?.log(event.message);
    session?.noteUsage(event.message);
  });

  // C4: summarization starts no new job while the main agent streams; agent_end resumes it at once.
  pi.on("agent_start", () => session?.setStreaming(true));
  pi.on("agent_end", () => session?.setStreaming(false));

  pi.on("before_provider_request", (event) => {
    if (!session) return;
    const out = markView(event.payload, session.isSplit(), session.viewHead(), session.viewClose(), session.viewTail());
    // Debug only: appends the byte size of each request (never content) to the file named by the env var.
    const dbg = process.env.PYGMY_DEBUG_PAYLOAD_FILE;
    if (dbg) {
      try {
        appendFileSync(dbg, JSON.stringify({ bytes: Buffer.byteLength(JSON.stringify(out ?? event.payload)), messages: (out ?? event.payload)?.messages?.length }) + "\n");
      } catch {}
    }
    return out;
  });

  // Only threshold compaction, and only while this turn sends the pygmy view (a fallback turn sends pi's own transcript, which must stay bounded); overflow recovery must run or the call cannot be retried.
  pi.on("session_before_compact", (event) => {
    if (cancelThreshold(session, event.reason)) return { cancel: true };
    session?.limitCompaction(event.preparation); // split mode: the summarizer reads only pre-boundary messages, not the raw post-boundary transcript
  });

  const USAGE = "usage: /pygmy [status] | pin [id] | unpin <id> | pins | on [--no-import] | off | import-all [--reset] (pygmy is on automatically in interactive sessions, forward only; PYGMY_PI_AUTO=0 disables that; split sessions are never imported)";

  /** Every past pi session of this repo, oldest first, with this one in its place by start time. */
  const gather = async (ctx: ExtensionContext, key: string) => {
    const sm = ctx.sessionManager;
    const { chosen, skipped, worktrees } = await discover(join(homedir(), ".pi", "agent", "sessions"), key, sm.getSessionId());
    const sources = chosen.map((c) => ({ id: c.id, ts: c.ts, file: c.file, cwd: c.cwd, marker: () => sessionMarker(c.cwd, c.ts, key, worktrees), entries: () => readBranch(c.file) }));
    // This session comes from memory: its file may not be flushed yet.
    const h = sm.getHeader();
    const ts = h ? Date.parse(h.timestamp) : Date.now();
    const at = Number.isFinite(ts) ? ts : Date.now();
    const cwd = h?.cwd ?? ctx.cwd;
    sources.push({ id: sm.getSessionId(), ts: at, file: sm.getSessionFile() ?? "", cwd, marker: () => sessionMarker(cwd, at, key, worktrees), entries: async () => sm.getBranch() as any[] });
    return { sources: orderSessions(sources), skipped, worktrees };
  };

  const skipText = (skipped: Skip[]): string => {
    const n = (r: Skip["reason"]) => skipped.filter((s) => s.reason === r).length;
    const parts = [
      [n("unresolved"), "deleted working dir not matched to a worktree of this repo"],
      [n("no-header"), "no readable header"],
    ].filter(([c]) => c) as [number, string][];
    const other = n("other-repo");
    return (parts.length ? `skipped ${parts.map(([c, w]) => `${c} (${w})`).join(", ")}` : "skipped none unresolved") + `; ${other} belong to other repos. Subagent child sessions live in ~/.pi/agent/subagents/sessions and are not scanned.`;
  };

  const importAll = async (ctx: ExtensionContext, reset: boolean): Promise<void> => {
    const s = session;
    if (!s) return void ctx.ui.notify("pygmy is off: /pygmy on [--no-import] first", "warning");
    if (s.isSplit()) return void ctx.ui.notify("pygmy: import-all is not available in a split session (earlier history stays as pi's context)", "warning");
    if (s.importing) return void ctx.ui.notify("pygmy: import-all is already running", "warning");
    const { sources, skipped, worktrees } = await gather(ctx, s.key);
    if (!reset) {
      let messages = 0;
      const rows: { ts: number; cwd?: string; messages: number }[] = [];
      for (const src of sources) {
        const n = selectImport(await src.entries(), 0).length;
        messages += n;
        rows.push({ ts: src.ts, cwd: src.cwd, messages: n });
      }
      return void ctx.ui.notify(
        `pygmy import-all would rebuild chat ${s.key} from empty (log, tree and view are deleted) out of ${sources.length} sessions with ${messages} messages, oldest first; ${skipText(skipped)}\n${dryRunLines(rows, skipped, s.key, worktrees)}\nRun /pygmy import-all --reset to do it.`,
        "info",
      );
    }
    const total = sources.length;
    try {
      const r = await s.importAll(sources, (i) => ctx.ui.setStatus("pygmy", `pygmy: importing ${i + 1}/${total} sessions`));
      ctx.ui.setStatus("pygmy", undefined);
      ctx.ui.notify(`pygmy: imported ${r.sessions} sessions, ${r.messages} messages logged (of ${total} found); ${skipText(skipped)}\nSummarization runs in the background; until it is caught up pi's own context is used.`, "info");
    } catch (e: any) {
      ctx.ui.setStatus("pygmy", undefined);
      session = undefined;
      s.abandon();
      ctx.ui.notify(`pygmy: import-all failed and the chat is incomplete; pygmy is off and will refuse to open it. ${e?.message ?? e}`, "error");
    }
  };

  pi.registerCommand("pygmy", {
    description: "pygmy chat memory (auto-on for new sessions; PYGMY_PI_AUTO=0 disables): /pygmy [status] | on [--no-import] | off | import-all [--reset]",
    handler: async (args, ctx) => {
      const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
      const status = () => (session ? session.describe() + sharedNote(session) : side ? side.describe() : "pygmy is off (/pygmy on; auto-on is disabled by PYGMY_PI_AUTO=0)");
      if (sub === "status") return void ctx.ui.notify(status(), "info");
      if (side && (sub === "pins" || sub === "pin" || sub === "unpin" || sub === "import-all")) return void ctx.ui.notify(READ_ONLY_PIN.replace("pin and unpin are", `${sub} is`), "warning");
      if (sub === "pins" || sub === "pin" || sub === "unpin") {
        const s = session;
        if (!s) return void ctx.ui.notify("pygmy is off: /pygmy on [--no-import] first", "warning");
        if (rest.length > 1 || (sub === "pins" && rest.length) || (sub === "unpin" && rest.length !== 1)) return void ctx.ui.notify(USAGE, "warning");
        if (sub === "pins") return void ctx.ui.notify(s.pinList(), "info");
        const id = rest.length ? Number(rest[0]) : s.lastAgentMessage();
        if (id === undefined || !Number.isInteger(id)) return void ctx.ui.notify(rest.length ? `pygmy: bad message id "${rest[0]}"` : "pygmy: no pygmy message to pin yet", "warning");
        return void ctx.ui.notify(sub === "pin" ? s.pin(id) : s.unpin(id), "info");
      }
      if (sub === "import-all") {
        if (rest.some((a) => a !== "--reset") || rest.length > 1) return void ctx.ui.notify(USAGE, "warning");
        if (!session) return void ctx.ui.notify("pygmy is off: /pygmy on [--no-import] first", "warning");
        if (!ctx.isIdle()) {
          ctx.ui.notify("pygmy: waiting for the agent to finish its turn...", "info");
          await ctx.waitForIdle();
        }
        return importAll(ctx, rest.length === 1);
      }
      if (sub !== "on" && sub !== "off") return void ctx.ui.notify(USAGE, "warning");
      if (rest.some((a) => a !== "--no-import") || (sub === "off" && rest.length)) return void ctx.ui.notify(USAGE, "warning");
      if (!ctx.isIdle()) {
        ctx.ui.notify("pygmy: waiting for the agent to finish its turn...", "info");
        await ctx.waitForIdle(); // switching mid-turn would change the context between two calls of one turn
      }
      if (sub === "off" && side) {
        side = undefined;
        return void ctx.ui.notify("pygmy: off (the read-only side session ended; the snapshot is no longer sent)", "info");
      }
      if (sub === "on" && side) {
        const pid = side.owner();
        if (pid !== undefined) return void ctx.ui.notify(`pygmy: the chat is still held by pid ${pid}; this session stays read-only`, "warning");
        side = undefined; // the owner is gone: this session takes the chat
      }
      if (sub === "off") {
        if (!session) return void ctx.ui.notify("pygmy is already off", "info");
        await deactivate();
        return void ctx.ui.notify("pygmy: off. pi's own context is used from the next call; /pygmy on imports what is said meanwhile.", "info");
      }
      if (session) return void ctx.ui.notify("pygmy is already on\n" + status(), "info");
      const r = activate(ctx, { importHistory: !rest.includes("--no-import") });
      ctx.ui.notify(r.text + (r.on && session ? sharedNote(session) : "") + (r.backlog ? `\n${r.backlog}` : ""), r.on ? "info" : "error");
    },
  });
}
