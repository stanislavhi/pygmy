// A chat written by one implementation is opened by the other: same view, tail, pins, zoom output, and re-importing the same history adds nothing.
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { ADAPTER, PI, PI_SKIP, tmpdir, until } from "./rig.ts";
import { pairs } from "./drive.ts";

const limits = { tailBytes: 3000, tailStep: 1500, turnBytes: 0, viewHigh: 2500, viewLow: 1200, model: "p/m", pinProvider: true, concurrency: 4 };
const T = Date.parse("2026-01-01T00:00:05.000Z");
const entry = (id: string, ts: string, message: any) => ({ type: "message", id, timestamp: ts, message });
const mk = () => async (_s: string, messages: any[]) => ({ role: "assistant", content: [{ type: "text", text: "S" + createHash("sha1").update(JSON.stringify(messages.at(-1).content.at(-1))).digest("hex").slice(0, 8) }], stopReason: "stop" });
const idle = (s: any) => s.tree.pendingLeaves() + s.tree.pendingMerges() === 0 && s.tree.busyCount() === 0;

interface Impl {
  name: string;
  Session: any;
  zoom: (s: any, id: number, n: number, page?: number, depth?: number) => string;
}
async function load(): Promise<{ ref: Impl; mine: Impl }> {
  const piS = await import(join(PI, "boundary", "session.ts"));
  const piT = await import(join(PI, "boundary", "tools.ts"));
  const myS = await import(join(ADAPTER, "session.ts"));
  const myT = await import(join(ADAPTER, "tools.ts"));
  return { ref: { name: "pi-unii", Session: piS.Session, zoom: piT.zoom }, mine: { name: "adapter", Session: myS.Session, zoom: myT.zoom } };
}

// Old history of the split session "sid2": the boundary will be its entry e2.
const OLD = [
  { role: "user", content: "OLD-question", timestamp: T - 20 },
  { role: "assistant", content: [{ type: "text", text: "OLD-answer" }], timestamp: T - 10 },
];
const oldBranch = [entry("e1", "2026-01-01T00:00:00.000Z", OLD[0]), entry("e2", "2026-01-01T00:00:05.000Z", OLD[1])];
const mkCtx = (cwd: string, sid: string, branch: any[]): any => ({
  cwd,
  model: { provider: "p", contextWindow: 1_000_000, maxTokens: 8000 },
  sessionManager: { getSessionId: () => sid, getBranch: () => branch, buildSessionProjection: () => ({ entries: branch.map((e) => ({ sourceEntry: e, messages: [e.message] })), messages: [] }) },
  ui: { setStatus() {} },
  getSystemPrompt: () => "",
});

/** The writer creates a chat: turns with merges, pins, and a split boundary for a second pi session. */
async function create(w: Impl, dir: string, cwd: string) {
  const branch: any[] = [];
  const ctx = mkCtx(cwd, "sid", branch);
  const s = w.Session.open(ctx, "k", dir, limits, mk) as any;
  const all = pairs(0, 30);
  let done = 0;
  for (const [a, b] of [[0, 6], [6, 16], [16, 40], [40, 56], [56, 60]]) {
    for (const m of all.slice(a, b - 1)) (s.log(m), branch.push(entry(`m${done++}`, new Date(m.timestamp).toISOString(), m)));
    await until(() => idle(s));
    assert.equal(await s.beginTurn(ctx), true, `${w.name}: turn on the view`);
    const m = all[b - 1];
    s.log(m);
    branch.push(entry(`m${done++}`, new Date(m.timestamp).toISOString(), m));
  }
  await until(() => idle(s));
  assert.match(s.pin(3), /pinned/);
  assert.match(s.pin(21), /pinned/);
  assert.match(s.pin(8), /pinned/);
  s.unpin(8);
  assert.ok(s.view.lines.length > 1 && s.view.end > 0, `${w.name}: the view holds merged lines`);
  assert.ok(s.tailState && s.tailState.s > 0, `${w.name}: the tail jumped`);
  await s.close();
  // the second pi session of the same chat starts in split mode: its boundary lands in sessions.json
  const ctx2 = mkCtx(cwd, "sid2", oldBranch);
  const s2 = w.Session.openSplit(ctx2, "k", dir, limits, mk);
  assert.equal(typeof s2, "object", String(s2));
  await s2.close();
  return { branch };
}

const snapshot = (impl: Impl, s: any) => ({
  view: s.view.state(),
  tail: s.tailState,
  tailStart: s.tailStart,
  pins: s.pins,
  pinList: s.pinList(),
  count: s.tree.count,
  nodes: s.tree.nodes.size,
  boundary: s.boundary,
  last: s.lastUniiMessage(),
  zoom: [[0, 1], [0, 8], [0, 16], [16, 16], [32, 1], [40, 4]].map(([id, n]) => { try { return impl.zoom(s, id, n, 1, 2); } catch (e: any) { return `error: ${e.message}`; } }),
  line: [[0, 4], [4, 4], [8, 8]].map(([id, n]) => { try { return s.line(Math.log2(n), id / n); } catch (e: any) { return `error: ${e.message}`; } }),
  msgs: Array.from({ length: s.tree.count }, (_, i) => s.store.readMessage(i)),
  cv: s.compactor.cv.state(),
});

async function crossOpen(writer: Impl, reader: Impl, other: Impl) {
  const cwd = tmpdir("pygmy-repo-");
  const dir = tmpdir("pygmy-chat-");
  const { branch } = await create(writer, dir, cwd);
  const dirR = tmpdir("pygmy-chat-");
  const dirW = tmpdir("pygmy-chat-");
  fs.cpSync(dir, dirR, { recursive: true });
  fs.cpSync(dir, dirW, { recursive: true });
  const ctx = mkCtx(cwd, "sid", branch);
  const a = reader.Session.open(ctx, "k", dirR, limits, mk) as any; // opened by the other implementation
  const b = writer.Session.open(ctx, "k", dirW, limits, mk) as any; // reopened by the writer: the reference
  try {
    assert.equal(typeof a, "object", String(a));
    assert.deepEqual(snapshot(reader, a), snapshot(writer, b), `${writer.name} -> ${reader.name}: view, tail, pins, zoom, lines and messages`);
    assert.ok(a.pins.length === 2 && a.view.end > 0 && a.tailStart > 0);
    // the same next turn on both
    const next = pairs(30, 31);
    for (const s of [a, b]) for (const m of next) s.log(m);
    await Promise.all([until(() => idle(a)), until(() => idle(b))]);
    for (const s of [a, b]) assert.equal(await s.beginTurn(ctx), true);
    const blocks = (s: any) => s.turn.viewMessage.content.map((x: any) => x.text.replace(/now: .*/, "now: X"));
    assert.deepEqual(blocks(a), blocks(b), "the next turn renders the same");
    assert.deepEqual(snapshot(reader, a).view, snapshot(writer, b).view);
    // re-appending the history the chat already holds: nothing is logged twice
    const marksBefore = fs.readFileSync(join(dirR, "sessions.json"), "utf8");
    const count = a.tree.count;
    const before = a.importHistory(true, { text: "session start: again", ts: Date.parse("2026-01-01T00:00:00.000Z") });
    assert.deepEqual(before, { entries: 0, messages: 0 }, "the log holds this session's history up to the mark");
    assert.equal(a.tree.count, count);
    assert.equal(fs.readFileSync(join(dirR, "sessions.json"), "utf8"), marksBefore, "marks unchanged");
    // the one new message is taken once, a second import takes nothing
    const late = { role: "user", content: "late message", timestamp: 9_000_000 };
    const withLate = [...branch, entry("late", new Date(late.timestamp).toISOString(), late)];
    const ctxLate = mkCtx(cwd, "sid", withLate);
    a.ctx = ctxLate;
    assert.deepEqual(a.importHistory(true), { entries: 1, messages: 1 });
    assert.deepEqual(a.importHistory(true), { entries: 0, messages: 0 });
    assert.equal(a.tree.count, count + 1);
    assert.equal(a.store.readMessage(count).text, "late message");
    // the split session of the same chat is still split, with the boundary the writer saved
    await a.close();
    await b.close();
    const sp = reader.Session.open(mkCtx(cwd, "sid2", oldBranch), "k", dirR, limits, mk) as any;
    assert.deepEqual(sp.boundary, { id: "e2", ts: T }, "split boundary of sessions.json");
    assert.equal(sp.isSplit(), true);
    assert.match(sp.describe(), /mode: split \(boundary 2026-01-01T00:00:05\.000Z, entry e2\)/);
    assert.deepEqual(sp.importHistory(true), { entries: 0, messages: 0 }, "a split session imports nothing");
    await sp.close();
  } finally {
    for (const s of [a, b]) if (s?.store?.held) await s.close();
    for (const d of [cwd, dir, dirR, dirW]) fs.rmSync(d, { recursive: true, force: true });
  }
}

test("store compatibility: a chat written by pi-unii opens in the adapter (view, tail, pins, zoom, split boundary, idempotent re-append)", { skip: PI_SKIP }, async () => {
  const { ref, mine } = await load();
  await crossOpen(ref, mine, ref);
});

test("store compatibility: a chat written by the adapter opens in pi-unii (the way back for a rollback)", { skip: PI_SKIP }, async () => {
  const { ref, mine } = await load();
  await crossOpen(mine, ref, mine);
});
