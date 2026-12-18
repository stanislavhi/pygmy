import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { boundaryKey, newestFitting, partitionContext, selectBoundary } from "../../../packages/core/src/split.ts";
import { selectImport } from "../../../packages/core/src/io/logger.ts";
import { markView } from "../../../packages/core/src/io/cache.ts";
import { Session, cancelThreshold, type Limits } from "../src/session.ts";

const entries = [
  { type: "message", id: "a1", timestamp: "2026-01-01T00:00:00.000Z" },
  { type: "model_change", id: "b2", timestamp: "2026-01-01T00:00:05.000Z" },
];
const T = Date.parse("2026-01-01T00:00:05.000Z");

test("selectBoundary: last entry; existing reused, never moved; empty -> none", () => {
  assert.deepEqual(selectBoundary(entries, undefined), { id: "b2", ts: T });
  assert.deepEqual(selectBoundary([...entries, { id: "c3", timestamp: "2027-01-01T00:00:00Z" }], { id: "b2", ts: T }), { id: "b2", ts: T });
  assert.equal(selectBoundary([], undefined), undefined);
  assert.equal(selectBoundary([{ id: "x", timestamp: "junk" }], undefined), undefined);
});

test("partitionContext: ts <= boundary is prefix; summary always prefix; first later message starts the suffix", () => {
  const m = (role: string, timestamp: number) => ({ role, timestamp });
  const msgs = [m("compactionSummary", T + 99), m("user", T - 2), m("assistant", T), m("user", T + 1), m("assistant", T + 2), m("compactionSummary", 0)];
  const { prefix, suffix } = partitionContext(msgs, T);
  assert.equal(prefix.length, 3);
  assert.equal(suffix.length, 3);
  assert.deepEqual(partitionContext([], T), { prefix: [], suffix: [] });
  assert.equal(partitionContext([m("user", T + 1)], T).prefix.length, 0);
  assert.equal(partitionContext([{ role: "user" } as any], T).prefix.length, 1);
});

const cc = { type: "ephemeral" };
const payload = () => ({
  model: "claude",
  tools: [{ name: "t", cache_control: cc }],
  system: [{ type: "text", text: "s1", cache_control: cc }, { type: "text", text: "s2", cache_control: cc }],
  messages: [
    { role: "user", content: [{ type: "text", text: "old" }] },
    { role: "assistant", content: [{ type: "text", text: "reply" }, { type: "thinking", thinking: "x" }] },
    { role: "user", content: [{ type: "text", text: "<chat>" }, { type: "text", text: "l1" }, { type: "text", text: "l2" }, { type: "text", text: "</chat>" }, { type: "text", text: "tail" }] },
    { role: "user", content: [{ type: "text", text: "now", cache_control: cc }] },
  ],
});
const count = (p: any) => [...(p.tools ?? []), ...p.system, ...p.messages.flatMap((m: any) => m.content)].filter((b: any) => b.cache_control).length;

test("markView split: one mark ends the prefix (skipping thinking), one on the view, at most 4, idempotent", () => {
  const p = markView(payload(), true);
  assert.equal(count(p), 4);
  assert.ok(p.messages[1].content[0].cache_control, "prefix end = last non-thinking block");
  assert.ok(!p.messages[1].content[1].cache_control);
  assert.ok(p.messages[2].content[2].cache_control, "last whole view block");
  assert.ok(p.messages[3].content[0].cache_control);
  assert.ok(!p.tools[0].cache_control && !p.system[0].cache_control, "earliest marks dropped");
  assert.deepEqual(markView(structuredClone(p), true), p);
});

test("markView split: view in the middle is ignored in normal mode; no view/no cache untouched", () => {
  const p = payload();
  const copy = structuredClone(p);
  assert.deepEqual(markView(p), copy);
  const nocache: any = payload();
  for (const b of [...nocache.tools, ...nocache.system, ...nocache.messages[3].content]) delete b.cache_control;
  const c = structuredClone(nocache);
  assert.deepEqual(markView(nocache, true), c);
});

test("markView split: empty prefix: no prefix mark, view marked", () => {
  const p: any = payload();
  p.messages.splice(0, 2);
  const out = markView(p, true);
  assert.equal(count(out), 4);
  assert.ok(out.messages[0].content[2].cache_control);
});

const limits: Limits = { tailBytes: 3000, turnBytes: 100_000, viewHigh: 1500, viewLow: 800, model: "p/m", pinProvider: true, concurrency: 8 };
const mk = () => async () => ({ role: "assistant", content: [{ type: "text", text: "sum" }], stopReason: "stop" }) as any;
const tmp = () => fs.mkdtempSync(join(os.tmpdir(), "pygmy-split-"));
const msgEntry = (id: string, ts: string, message: any) => ({ type: "message", id, timestamp: ts, message });
const fakeCtx = (branch: () => any[], projection?: () => any[]): any => ({
  cwd: "/x",
  model: { provider: "p" },
  sessionManager: { getSessionId: () => "sid", getBranch: branch, buildSessionProjection: () => ({ entries: projection?.() ?? [], messages: [] }) },
  ui: { setStatus() {} },
});
const open = (dir: string, branch: any[], projection?: any[]) => {
  const ctx = fakeCtx(() => branch, projection && (() => projection));
  return { s: Session.open(ctx, "k", dir, limits, mk as any) as Session, ctx };
};
const text = (m: any) => (typeof m.content === "string" ? m.content : m.content.map((b: any) => b.text ?? "").join("\n"));

// A resumed session: two old messages, the boundary at e2, then the new run.
const OLD = [
  { role: "user", content: "OLD-question", timestamp: T - 20 },
  { role: "assistant", content: [{ type: "text", text: "OLD-answer" }], timestamp: T - 10 },
];
const oldBranch = [msgEntry("e1", "2026-01-01T00:00:00.000Z", OLD[0]), msgEntry("e2", "2026-01-01T00:00:05.000Z", OLD[1])];
const proj = (entries: any[]) => entries.map((e) => ({ sourceEntry: e, messages: e.message ? [e.message] : [] }));

test("Session split: boundary persisted and reused; threshold compaction is cancelled when the view is used", async () => {
  const dir = tmp();
  const a = open(dir, oldBranch);
  assert.equal(a.s.isSplit(), false);
  assert.deepEqual(a.s.enterSplit(), { id: "e2", ts: T });
  assert.deepEqual(JSON.parse(fs.readFileSync(join(dir, "sessions.json"), "utf8"))[boundaryKey("sid")], { id: "e2", ts: T });
  assert.equal(await a.s.beginTurn(a.ctx), true);
  assert.equal(cancelThreshold(a.s, "threshold"), true, "split cancels threshold compaction like normal mode");
  assert.equal(cancelThreshold(a.s, "overflow"), false);
  await a.s.close();
  const b = open(dir, [...oldBranch, msgEntry("z9", "2030-01-01T00:00:00Z", {})]);
  assert.equal(b.s.isSplit(), true, "boundary loaded on resume");
  assert.deepEqual(b.s.enterSplit(), { id: "e2", ts: T }, "never moved");
  assert.match(b.s.describe(), /mode: split \(boundary 2026-01-01T00:00:05\.000Z/);
  await b.s.close();
});

test("Session split context: prefix as pi built it, then view with post-boundary <recent> only, then the current turn (event order)", async () => {
  const dir = tmp();
  const { s, ctx } = open(dir, oldBranch, proj(oldBranch));
  s.enterSplit();
  // turn 1: before_agent_start, then the user message_end, then replies
  await s.beginTurn(ctx);
  const u1 = { role: "user", content: "TURN1-user", timestamp: T + 10 };
  const a1 = { role: "assistant", content: [{ type: "text", text: "TURN1-answer" }], timestamp: T + 20 };
  s.log(u1);
  s.log(a1);
  // turn 2
  await s.beginTurn(ctx);
  const u2 = { role: "user", content: "TURN2-user", timestamp: T + 30 };
  s.log(u2);
  const out = s.context([...OLD, u1, a1, u2])!;
  assert.equal(out[0], OLD[0], "prefix messages are pi's own objects");
  assert.equal(out[1], OLD[1]);
  const view = text(out[2]);
  assert.match(view, /<recent>[\s\S]*TURN1-user[\s\S]*TURN1-answer[\s\S]*<\/recent>/);
  assert.doesNotMatch(view, /OLD-/, "nothing from before the boundary is in the pygmy view");
  assert.equal(out[3], u2);
  assert.equal(out.length, 4, "turn 1 is in the view, not repeated raw");
  assert.equal(s.viewHead(), (out[2] as any).content[0].text);
  await s.close();
});

test("partition by entry position survives a backwards clock; falls back to time when the list was edited", async () => {
  const dir = tmp();
  const { s, ctx } = open(dir, oldBranch, proj(oldBranch));
  s.enterSplit();
  await s.beginTurn(ctx);
  const early = { role: "user", content: "NEW-with-old-clock", timestamp: T - 1_000_000 };
  s.log(early);
  const out = s.context([...OLD, early])!;
  assert.equal(out.length, 4, "prefix 2 + view + the new message, which is not mistaken for prefix");
  assert.equal(out[3], early);
  assert.equal(partitionContext([...OLD, early], T).prefix.length, 3, "the time rule alone would be fooled");
  // another handler removed a prefix message: positions no longer match, time rule applies
  const out2 = s.context([OLD[1], { ...early, timestamp: T + 5 }])!;
  assert.equal(out2[0], OLD[1]);
  await s.close();
});

test("split backlog fallback: prefix + newest suffix messages that fit the tail budget, tool pairs whole", async () => {
  const dir = tmp();
  const { s, ctx } = open(dir, oldBranch, proj(oldBranch));
  s.enterSplit();
  for (let i = 0; i < 300; i++) s.log({ role: "user", content: `m${i} ` + "x".repeat(700), timestamp: T + i });
  let n = 0;
  (ctx as any).model = { provider: "p", contextWindow: 12_000, maxTokens: 2_000 }; // 30 KB of bytes, ~21 KB of them system and tools
  assert.equal(await s.beginTurn(ctx), false, "backlog: fallback");
  const suffix: any[] = [];
  for (let i = 0; i < 40; i++) suffix.push({ role: "user", content: "u" + i + "y".repeat(400), timestamp: T + 1000 + n++ });
  suffix.push({ role: "assistant", content: [{ type: "toolCall", id: "c", name: "ls", arguments: {} }], timestamp: T + 2000 });
  suffix.push({ role: "toolResult", toolCallId: "c", content: [{ type: "text", text: "r".repeat(400) }], timestamp: T + 2001 });
  suffix.push({ role: "user", content: "latest", timestamp: T + 2002 });
  const out = s.context([...OLD, ...suffix])!;
  assert.equal(out[0], OLD[0]);
  assert.equal(out[1], OLD[1]);
  assert.ok(out.length < 2 + suffix.length, "not pi's full suffix");
  assert.equal(out[out.length - 1], suffix[suffix.length - 1]);
  assert.notEqual(out[2]?.role, "toolResult");
  const outBytes = out.slice(2).reduce((a: number, m: any) => a + Buffer.byteLength(text(m)), 0);
  assert.ok(outBytes <= 10_000 - 2_000 * 3 / 3 + 1000, `${outBytes}`); // window room, not the tail size
  await s.close();
});

test("newestFitting: never starts on a tool result, never drops the current turn's user message", () => {
  const m = (role: string) => ({ role });
  const size = () => 10;
  const roles = (l: any[]) => l.map((x) => x.role);
  assert.deepEqual(roles(newestFitting([m("user"), m("assistant"), m("toolResult"), m("user"), m("assistant"), m("toolResult")], 25, size)), ["user", "assistant", "toolResult"]);
  assert.deepEqual(roles(newestFitting([m("user"), m("assistant"), m("toolResult"), m("assistant")], 20, size)), ["user", "assistant", "toolResult", "assistant"]);
  assert.deepEqual(roles(newestFitting([m("user"), m("assistant"), m("user"), m("assistant")], 20, size)), ["user", "assistant"]);
  assert.deepEqual(newestFitting([], 20, size), []);
});

test("import on a split session: no-op, boundary kept; import-all refused", async () => {
  const dir = tmp();
  const a = open(dir, oldBranch, proj(oldBranch));
  a.s.enterSplit();
  assert.deepEqual(a.s.importHistory(true), { entries: 0, messages: 0 });
  assert.equal(a.s.tree.count, 0, "nothing imported");
  assert.equal(a.s.isSplit(), true);
  assert.deepEqual(a.s.importHistory(false), { entries: 0, messages: 0 });
  await assert.rejects(a.s.importAll([], () => {}), /split session/);
  assert.equal(a.s.isSplit(), true);
  assert.ok(JSON.parse(fs.readFileSync(join(dir, "sessions.json"), "utf8"))[boundaryKey("sid")]);
  await a.s.close();
});

test("openSplit: no usable boundary or a boundary gone from the branch -> message, lock released", async () => {
  const dir = tmp();
  const empty = Session.openSplit(fakeCtx(() => []), "k", dir, limits, mk as any);
  assert.match(String(empty), /^split: /);
  const ok = Session.openSplit(fakeCtx(() => oldBranch), "k", dir, limits, mk as any);
  assert.equal(typeof ok, "object", "the failed attempt released the lock");
  await (ok as Session).close();
  const moved = Session.openSplit(fakeCtx(() => [msgEntry("other", "2026-01-01T00:00:00.000Z", {})]), "k", dir, limits, mk as any);
  assert.match(String(moved), /no longer on this session's branch/);
  const again = Session.open(fakeCtx(() => oldBranch), "k", dir, limits, mk as any);
  assert.equal(typeof again, "object", "lock released after the refusal");
  await (again as Session).close();
});

test("boundaryGone: /tree moved the branch off the boundary entry; context then leaves pi's own", async () => {
  const dir = tmp();
  let branch = oldBranch;
  const ctx = fakeCtx(() => branch);
  const s = Session.open(ctx, "k", dir, limits, mk as any) as Session;
  s.enterSplit();
  assert.equal(s.boundaryGone(ctx), false);
  branch = [oldBranch[0]];
  assert.equal(s.boundaryGone(ctx), true);
  assert.equal(s.context([{ role: "user", content: "x", timestamp: 1 }]), undefined);
  await s.close();
});

test("branch summary after the boundary is logged as a note, once", async () => {
  const dir = tmp();
  const bs = { type: "branch_summary", id: "b1", timestamp: new Date(Date.now() + 5000).toISOString(), summary: "BRANCH-SUMMARY-TEXT" };
  const branch = [...oldBranch, bs];
  const { s, ctx } = open(dir, oldBranch);
  s.enterSplit();
  (ctx.sessionManager as any).getBranch = () => branch;
  await s.beginTurn(ctx);
  await s.beginTurn(ctx);
  assert.equal(s.tree.count, 1);
  const m = s.store.readMessage(0)!;
  assert.equal(m.kind, "note");
  assert.match(m.text, /BRANCH-SUMMARY-TEXT/);
  await s.close();
});

test("deferred custom_message: its entry stamp is what the mark reaches, so the session is not 'unlogged'", async () => {
  const dir = tmp();
  const custom = { role: "custom", customType: "note", content: "hello", timestamp: T + 100 };
  const entry = { type: "custom_message", id: "c1", customType: "note", content: "hello", timestamp: new Date(T + 90_000).toISOString() };
  const branch = [...oldBranch, entry];
  const { s } = open(dir, branch);
  s.log(custom);
  await new Promise((r) => setTimeout(r, 20));
  const marks = JSON.parse(fs.readFileSync(join(dir, "sessions.json"), "utf8"));
  assert.equal(marks.sid, T + 90_000);
  assert.equal(selectImport([...oldBranch.map((e) => ({ ...e })), entry], marks.sid).length, 0);
  await s.close();
});

test("limitCompaction: only prefix messages reach the summarizer; summaries stay", async () => {
  const dir = tmp();
  const { s } = open(dir, oldBranch, proj(oldBranch));
  s.enterSplit();
  const post = { role: "user", content: "post", timestamp: T - 5_000_000 }; // even with a backwards clock
  const prep: any = { messagesToSummarize: [{ role: "compactionSummary", timestamp: 1 }, OLD[0], OLD[1], post] };
  s.limitCompaction(prep);
  assert.deepEqual(prep.messagesToSummarize.map((m: any) => m.timestamp), [1, T - 20, T - 10]);
  await s.close();
  const n = open(tmp(), []);
  const p2: any = { messagesToSummarize: [post] };
  n.s.limitCompaction(p2);
  assert.deepEqual(p2.messagesToSummarize, [post], "normal mode untouched");
  await n.s.close();
});

test("markView with the view's exact head: a user text starting with <chat> is not taken for the view", () => {
  const p: any = payload();
  p.messages.splice(0, 0, { role: "user", content: [{ type: "text", text: "<chat>fake" }, { type: "text", text: "</chat>" }, { type: "text", text: "z" }] });
  const head = "<chat>";
  const out = markView(p, true, head);
  assert.ok(out.messages[3].content[2].cache_control, "real view (index 3) marked");
  assert.ok(!out.messages[0].content[0].cache_control);
});

test("markView split: tools + OAuth system x2 + prefix end + view + last = 6 marks, trimmed to 4 keeping the prefix end and the view", () => {
  const p: any = payload();
  assert.equal(count(p), 4, "pi: tools, 2 system, last message");
  p.messages[0].content[0].text = "old";
  const out = markView(p, true);
  assert.equal(count(out), 4);
  assert.ok(out.messages[1].content[0].cache_control && out.messages[2].content[2].cache_control);
  assert.ok(out.system[1].cache_control, "the later system mark survives");
});

test("Session normal: no boundary, describe says normal", async () => {
  const dir = tmp();
  const a = open(dir, []);
  assert.match(a.s.describe(), /mode: normal/);
  await a.s.close();
  assert.equal(fs.existsSync(join(dir, "sessions.json")), false);
});
