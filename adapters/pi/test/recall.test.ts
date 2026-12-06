// Recall and load: multi-level zoom, ids, date ranges, pins, thinking levels, idle gating, metrics. No model calls.
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { MAX_IDS, SCAN_CHARS, cleanIds, extractIds, hiddenIds, idsSuffix, looksSecret, unionIds } from "../../../packages/core/src/ids.ts";
import { dateRange, nowLine } from "../../../packages/core/src/dates.ts";
import { TRUNCATED, capLines, zoomTargets } from "../../../packages/core/src/zoom.ts";
import { MAX_PINS, MAX_PIN_BYTES, addPin, cleanPins, pinLine, removePin, renderPinned } from "../../../packages/core/src/pins.ts";
import { startMode, pickThinking, thinkingFor } from "../../../packages/core/src/policy.ts";
import { callMetric, percentile, summarize } from "../../../packages/core/src/metrics.ts";
import { UNII_PROMPT } from "../../../packages/core/src/prompt.ts";
import { Tree } from "../../../packages/core/src/tree.ts";
import { View } from "../../../packages/core/src/view.ts";
import { viewLine, viewLineBytes } from "../../../packages/core/src/render.ts";
import { planView } from "../../../packages/core/src/backlog.ts";
import { DOCS_MAP_CAP, renderDocsMap } from "../../../packages/core/src/docs.ts";
import { DocsMapCache } from "../../../packages/core/src/io/docs.ts";
import { cleanFrozenTail, frozenTailBytes, renderTail } from "../../../packages/core/src/tail.ts";
import { markView } from "../../../packages/core/src/io/cache.ts";
import { TAIL_CLIP, TAIL_WRAP, clipTail, fitTail, tailMinSize } from "../../../packages/core/src/tail.ts";
import { Compactor } from "../../../packages/core/src/io/compactor.ts";
import { Session, type Limits } from "../src/session.ts";
import { Store } from "../../../packages/core/src/io/store.ts";

test("extractIds: jira keys, paths, snake_case, dotted names; paths are not split further", () => {
  const ids = extractIds("see PROJ-123 and src/core/tree.ts, table fin_ledger_daily, dag a.b.c; 3.14 and plain words stay out");
  assert.deepEqual(ids, ["PROJ-123", "src/core/tree.ts", "fin_ledger_daily", "a.b.c"]);
  assert.deepEqual(extractIds("edit ~/.pi/agent/x_y.json now"), ["~/.pi/agent/x_y.json"]);
  assert.deepEqual(extractIds("nothing here, v1.2.3 or a_b? no"), ["a_b"]);
});

test("extractIds caps at 12, keeping the most recent; unionIds keeps the newer child first and dedupes", () => {
  const text = Array.from({ length: 20 }, (_, i) => `KK-${i + 1}`).join(" ");
  const ids = extractIds(text);
  assert.equal(ids.length, MAX_IDS);
  assert.equal(ids[ids.length - 1], "KK-20");
  assert.equal(ids[0], "KK-9");
  assert.deepEqual(unionIds(["A-1", "B-2"], ["B-2", "C-3"]), ["A-1", "B-2", "C-3"]);
  const u = unionIds(ids, ["Z-1", "Z-2"]);
  assert.equal(u.length, MAX_IDS);
  assert.deepEqual(u.slice(-2), ["Z-1", "Z-2"]);
  assert.deepEqual(extractIds("AA-1 BB-2 AA-1 CC-3", 2), ["AA-1", "CC-3"]);
});

test("cleanIds: missing or malformed is empty; hiddenIds drops ids the text already holds", () => {
  assert.deepEqual(cleanIds(undefined), []);
  assert.deepEqual(cleanIds("x"), []);
  assert.deepEqual(cleanIds(["a-1", 3, ""]), ["a-1"]);
  assert.deepEqual(hiddenIds(["A-1", "B-2"], "mentions A-1"), ["B-2"]);
});

test("dateRange: single day, same month, across months, unknown", () => {
  const d = (m: number, day: number) => new Date(2025, m, day, 12).getTime();
  assert.equal(dateRange(d(9, 3), d(9, 3)), "[Oct 3]");
  assert.equal(dateRange(d(9, 3), d(9, 8)), "[Oct 3-8]");
  assert.equal(dateRange(d(8, 28), d(9, 2)), "[Sep 28-Oct 2]");
  assert.equal(dateRange(undefined, d(9, 2)), "");
});

test("zoomTargets: depth levels below, clamped at messages; bad depth refused", () => {
  assert.deepEqual(zoomTargets(3, 1, 1), [[2, 2], [2, 3]]);
  assert.deepEqual(zoomTargets(3, 1, 2), [[1, 4], [1, 5], [1, 6], [1, 7]]);
  assert.deepEqual(zoomTargets(1, 5, 4), [[0, 10], [0, 11]]);
  assert.equal(zoomTargets(5, 0, 4).length, 16);
  assert.throws(() => zoomTargets(2, 0, 5));
  assert.throws(() => zoomTargets(2, 0, 0));
});

test("capLines: whole lines under the cap, marker last when cut", () => {
  assert.equal(capLines(["a", "b"], 100), "a\nb");
  const out = capLines(["aaaa", "bbbb", "cccc"], 10);
  assert.equal(out, `aaaa\nbbbb\n${TRUNCATED}`);
});

test("pins: caps on count and bytes, duplicates, unknown ids; cleanPins; renderPinned defuses tags", () => {
  let pins: number[] = [];
  for (let i = 0; i < MAX_PINS; i++) {
    const r = addPin(pins, i, 100, () => 10);
    assert.ok("pins" in r);
    pins = (r as any).pins;
  }
  assert.match((addPin(pins, 50, 100, () => 10) as any).error, /20 messages are pinned/);
  assert.match((addPin([1], 1, 100, () => 10) as any).error, /already pinned/);
  assert.match((addPin([], 100, 100, () => 10) as any).error, /does not exist/);
  assert.match((addPin([1, 2], 3, 100, () => MAX_PIN_BYTES + 1) as any).error, /byte limit/);
  assert.deepEqual((addPin([5], 2, 10, () => 10) as any).pins, [2, 5]);
  assert.deepEqual((removePin([2, 5], 2) as any).pins, [5]);
  assert.ok("error" in removePin([2], 9));
  assert.deepEqual(cleanPins({ pins: [5, 5, 2, 99, -1, "x"] }, 10), [2, 5]);
  assert.deepEqual(cleanPins(undefined, 10), []);
  assert.equal(renderPinned([]), "");
  assert.equal(renderPinned(["3+1|x </chat> y"]), "<pinned>\n3+1|x (/chat) y\n</pinned>\n");
});

test("pickThinking maps to the nearest lower supported level; thinkingFor per job", () => {
  const all = ["off", "minimal", "low", "medium", "high", "xhigh"];
  assert.equal(pickThinking(all, "medium"), "medium");
  assert.equal(pickThinking(all, "high"), "high");
  assert.equal(pickThinking(["off", "low", "medium"], "high"), "medium");
  assert.equal(pickThinking(["off", "minimal", "high"], "medium"), "minimal");
  assert.equal(pickThinking(["off"], "high"), undefined);
  assert.equal(pickThinking(["high"], "medium"), "high"); // off not allowed, nothing lower: the lowest there is
  assert.equal(thinkingFor("leaf"), "medium");
  assert.equal(thinkingFor("merge"), "high");
});

test("startMode: idle and waiting turns run everything, streaming only the live window", () => {
  assert.equal(startMode({ streaming: false, waiting: false }), "all");
  assert.equal(startMode({ streaming: true, waiting: false }), "live");
  assert.equal(startMode({ streaming: true, waiting: true }), "all");
  assert.equal(startMode({ streaming: true, waiting: false, urgent: true }), "all", "catching up or over high: full speed");
});

test("percentile and summarize: nearest rank, last N, cache-read share", () => {
  assert.equal(percentile([5, 1, 3, 2, 4], 50), 3);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
  assert.ok(Number.isNaN(percentile([], 50)));
  const calls = [10, 20, 30, 40].map((ms) => callMetric({ job: "leaf", l: 0, i: 0, ms, stopReason: "stop" }));
  const turn = { at: "t", cacheRead: 90, cacheWrite: 5, input: 5, viewChanged: false, tailStartChanged: true };
  const s = summarize([...calls, callMetric({ job: "merge", l: 1, i: 0, ms: 7 }), turn], 3);
  assert.deepEqual(s.leaf, { n: 3, p50: 30, p95: 40 });
  assert.equal(s.merge.n, 1);
  assert.equal(s.cacheShare, 0.9);
  assert.equal(callMetric({ job: "leaf", l: 0, i: 1, ms: 1, stopReason: "bad stop!", usage: { input: 1, cacheRead: 2 } }).stopReason, "unknown");
});

test("view lines: ids and date prefix are rendered and counted in bytes; one-message lines have no date", () => {
  const tree = new Tree();
  const day = (d: number) => new Date(2025, 9, d, 12).getTime();
  for (let i = 0; i < 2; i++) tree.addMessage();
  tree.times = [day(3), day(8)];
  tree.markBuilt(0, 0, { text: "user: see PROJ-1", size: 16, ids: ["PROJ-1"] });
  tree.markBuilt(0, 1, { text: "unii: ok", size: 8, ids: ["src/a.ts"] });
  tree.markBuilt(1, 0, { text: "merged é", size: Buffer.byteLength("merged é"), ids: ["PROJ-1", "src/a.ts"] });
  assert.equal(viewLine(tree, 0, 0), "0+1|user: see PROJ-1"); // id already in the text: not repeated
  assert.equal(viewLine(tree, 0, 1), "1+1|unii: ok {src/a.ts}");
  assert.equal(viewLine(tree, 1, 0), "0+2|[Oct 3-8] merged é {PROJ-1, src/a.ts}");
  for (const [l, i] of [[0, 0], [0, 1], [1, 0]]) assert.equal(viewLineBytes(tree, l, i), Buffer.byteLength(viewLine(tree, l, i)) + 1);
  tree.times = [day(3), day(3)];
  assert.match(viewLine(tree, 1, 0), /^0\+2\|\[Oct 3\] merged/);
  tree.times = [];
  assert.match(viewLine(tree, 1, 0), /^0\+2\|merged/);
});

test("Tree.restore: nodes without ids (old chats) load with none", () => {
  const t = Tree.restore(2, [{ l: 0, i: 0, text: "a", size: 1 }, { l: 0, i: 1, text: "b", size: 1, ids: ["X-1", 5 as any] }]);
  assert.deepEqual(t.get(0, 0)!.ids, []);
  assert.deepEqual(t.get(0, 1)!.ids, ["X-1"]);
});

test("UNII_PROMPT: documents depth, pins, dates, ids and priority; no dynamic content", () => {
  for (const s of ["zoom(id, n, depth=1)", "pin(id)", "<pinned>", "[Oct 3-8]", "decisions and rejections (with the reason)", "The view is the history of this chat", "mina/, its map is shown above the chat", "When they disagree, the newer one wins", "the decision from\n  the view (with its id).", "Lines in the view are summaries, not evidence"])
    assert.ok(UNII_PROMPT.includes(s), s);
  assert.ok(!UNII_PROMPT.includes("Never grep"));
});

test("UNII_PROMPT: merges keep corrections; view facts about the world are re-read before acting", () => {
  assert.ok(UNII_PROMPT.includes('"X, later Y"'), "merge correction rule");
  assert.ok(UNII_PROMPT.includes("re-read it from the source"), "world-state rule");
  assert.equal(UNII_PROMPT.split("Lines in the view are summaries").length, 2, "one merged rule, not two");
});

const mkStore = (msgs: { kind: string; text: string }[]) => {
  const metrics: any[] = [];
  const written: any[] = [];
  return {
    metrics,
    written,
    readMessage: (i: number) => ({ i, kind: msgs[i].kind, text: msgs[i].text, size: Buffer.byteLength(msgs[i].text), date: "" }),
    appendNode: (r: any) => void written.push(r),
    appendMetric: (r: any) => void metrics.push(r),
  };
};
const until = async (f: () => boolean, ms = 3000) => {
  for (const t0 = Date.now(); !f() && Date.now() - t0 < ms; ) await new Promise((r) => setTimeout(r, 5));
};

test("compactor: ids kept on leaves and merges; llm gets the job; one metric per call; no text in metrics", async () => {
  const msgs = [
    { kind: "user", text: "fix PROJ-9 in src/a/b.ts " + "x".repeat(600) },
    { kind: "user", text: "then table fin_x_y " + "y".repeat(600) },
  ];
  const store = mkStore(msgs);
  const tree = new Tree();
  msgs.forEach(() => tree.addMessage());
  const jobs: string[] = [];
  const llm: any = async (_s: string, _m: any, _sig: any, o: any) => (jobs.push(o.job), { role: "assistant", content: [{ type: "text", text: "sum" }], stopReason: "stop", usage: { input: 3, output: 4, cacheRead: 5, cacheWrite: 6 } });
  const c = new Compactor({ tree, store: store as any, cv: new View(32000, 16000), llm, saveCv: () => {}, onChange: () => {} });
  c.pump();
  await until(() => tree.isBuilt(1, 0));
  assert.deepEqual(tree.get(0, 0)!.ids, ["PROJ-9", "src/a/b.ts"]);
  assert.deepEqual(tree.get(1, 0)!.ids, ["PROJ-9", "src/a/b.ts", "fin_x_y"]);
  assert.ok(store.written.some((r) => r.l === 1 && r.ids?.includes("fin_x_y")));
  assert.deepEqual(jobs, ["leaf", "leaf"]); // the merge fits in 512 bytes: joined without a call
  assert.equal(store.metrics.length, 2);
  assert.deepEqual(Object.keys(store.metrics[0]).sort(), ["at", "cacheRead", "cacheWrite", "i", "input", "job", "l", "ms", "output", "stopReason"]);
});

test("compactor idle gate: streaming runs one live leaf at a time, no merges; a waiting turn runs all; agent_end resumes", async () => {
  const msgs = Array.from({ length: 80 }, (_, i) => ({ kind: "user", text: `m${i} ` + "z".repeat(700) }));
  const store = mkStore(msgs);
  const tree = new Tree();
  msgs.forEach(() => tree.addMessage());
  let active = 0;
  let maxActive = 0;
  const order: number[] = [];
  const llm: any = async (_s: string, m: any) => {
    maxActive = Math.max(maxActive, ++active);
    order.push(Number(/compress message (\d+)/.exec(m[0].content[0].text)?.[1] ?? /message (\d+)/.exec(m[0].content.at(-1).text)?.[1]));
    await new Promise((r) => setTimeout(r, 1));
    active--;
    return { role: "assistant", content: [{ type: "text", text: "s" }], stopReason: "stop" };
  };
  const c = new Compactor({ tree, store: store as any, cv: new View(32000, 16000), llm, saveCv: () => {}, onChange: () => {}, concurrency: 4 });
  c.setStreaming(true);
  c.pump();
  await until(() => tree.pendingLeaves() === 16, 5000);
  assert.equal(tree.pendingLeaves(), 16, "the 64 live leaves are built, older ones wait");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(tree.pendingLeaves(), 16);
  assert.equal(maxActive, 1);
  assert.equal(order[0], 79, "newest first");
  assert.ok([...tree.nodes.keys()].every((k) => k.startsWith("0:")), "no merge while streaming");
  assert.equal(await c.waitLeaves(16, 5000), true, "a turn waiting on leaves runs the old ones too");
  c.setStreaming(false);
  await until(() => tree.pendingMerges() === 0 && tree.busyCount() === 0);
  assert.ok(tree.isBuilt(1, 0) && maxActive > 1, "idle: merges and full concurrency");
});

test("session pins: persisted 0600, rendered after </chat> in the view message, caps refused, reload keeps them", async () => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "unii-pin-"));
  const limits: Limits = { tailBytes: 3000, turnBytes: 100_000, viewHigh: 20_000, viewLow: 10_000, model: "p/m", pinProvider: true, concurrency: 2 };
  const ctx: any = { cwd: "/x", model: { provider: "p" }, sessionManager: { getSessionId: () => "sid", getBranch: () => [] }, ui: { setStatus() {} } };
  const mkLlm = () => async () => ({ role: "assistant", content: [{ type: "text", text: "sum" }], stopReason: "stop" }) as any;
  const s = Session.open(ctx, "k", dir, limits, mkLlm as any) as Session;
  try {
    for (let i = 0; i < 6; i++) s.log({ role: i % 2 ? "assistant" : "user", content: i % 2 ? [{ type: "text", text: `reply ${i} PROJ-${i}` }] : `hello ${i}`, timestamp: 1_000 + i });
    assert.equal(s.lastUniiMessage(), 5);
    assert.match(s.pin(1), /pinned message 1/);
    assert.match(s.pin(1), /already/);
    assert.match(s.pin(99), /does not exist/);
    assert.equal(fs.statSync(join(dir, "pins.json")).mode & 0o777, 0o600);
    assert.equal(await s.beginTurn(ctx), true);
    const content = (s.context([{ role: "user", content: "hi", timestamp: 9 }])![0] as any).content;
    assert.ok(content[0].text.startsWith("<chat>"), "the view still starts with <chat>");
    const at = content.findIndex((b: any) => b.text.startsWith("<pinned>"));
    assert.equal(content[at].text, "<pinned>\n1 unii: reply 1 PROJ-1\n</pinned>\n");
    assert.ok(content[at - 1].text.includes("</chat>"), "pinned follows </chat>");
    assert.ok(content[at + 1].text.startsWith("<recent>"));
    assert.equal(s.viewHead(), content[0].text);
    assert.match(s.unpin(1), /unpinned/);
    assert.match(s.describe(), /pins: 0/);
    s.pin(2);
  } finally {
    await s.close();
  }
  const again = Session.open(ctx, "k", dir, limits, mkLlm as any) as Session;
  try {
    assert.deepEqual(again.pins, [2]);
    assert.equal(again.tree.times.length, 6, "message times are loaded for date prefixes");
  } finally {
    await again.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("store metrics: appended, read back, rotated at 1 MB, mode 0600", () => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "unii-met-"));
  try {
    const st = new Store(dir);
    st.acquire();
    const rec = callMetric({ job: "leaf", l: 0, i: 1, ms: 12, stopReason: "stop" });
    st.appendMetric(rec);
    assert.deepEqual(st.readMetrics(), [rec]);
    assert.equal(fs.statSync(join(dir, "metrics.jsonl")).mode & 0o777, 0o600);
    for (let k = 0; k < 12000; k++) st.appendMetric(rec);
    assert.ok(fs.existsSync(join(dir, "metrics.1.jsonl")));
    assert.ok(fs.statSync(join(dir, "metrics.jsonl")).size <= 1_000_000);
    st.release();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pinLine: from the message alone, head-clipped to 512 bytes, newlines flattened", () => {
  assert.equal(pinLine(4, "user", "a\nb"), "4 user: a b");
  const long = pinLine(4, "user", "é".repeat(400));
  assert.ok(long.startsWith("4 user: é") && long.endsWith(" … (zoom 4 1)"));
  assert.equal(long, pinLine(4, "user", "é".repeat(400)));
  assert.ok(Buffer.byteLength(long) <= 512 + 30);
});

test("planView counts the pinned bytes against high", () => {
  const t = new Tree();
  for (let i = 0; i < 4; i++) {
    t.addMessage();
    t.markBuilt(0, i, { text: "x".repeat(100), size: 100 });
  }
  const size = (l: number, i: number) => viewLineBytes(t, l, i);
  const base = new View(10_000, 5000).bytes(size);
  assert.equal(base, 0);
  const total = [0, 1, 2, 3].reduce((n, i) => n + size(0, i), 0);
  const mk = () => new View(total + 50, total);
  const args = { s: 4, sizeOf: size, canMerge: (l: number, i: number) => t.isBuilt(l, i), unbuiltBefore: 0 };
  assert.equal(planView({ ...args, view: mk() }).ok, true);
  assert.equal(planView({ ...args, view: mk(), extra: 50 }).ok, true);
  const r = planView({ ...args, view: mk(), extra: 51 });
  assert.equal(r.ok, false);
  assert.equal((r as any).bytes, total + 51);
});

test("markView with a pinned section: marks go on the last whole chat block and the last tail block, not on pinned or the closing block", () => {
  const cc = { type: "ephemeral" };
  const blocks = ["<chat>\na\nb\nc\nd\n", "e\n</chat>", "<pinned>\n1 user: x\n</pinned>\n", "<recent>\n1 user: a\n", "2 user: b\n", "</recent>"].map((text) => ({ type: "text", text }));
  const payload: any = { model: "m", system: [{ type: "text", text: "s", cache_control: cc }], messages: [{ role: "user", content: blocks }] };
  markView(payload, false, blocks[0].text, 1, 4);
  assert.deepEqual(blocks.map((b: any) => !!b.cache_control), [true, false, false, false, true, false]);
});

const markCount = (p: any): number => [...(p.tools ?? []), ...p.system, ...p.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))].filter((b: any) => b.cache_control).length;

test("C1 blocks: without a jump every block up to the previous last tail block is identical; marks <= 4 (OAuth system marks + tools) in normal and split mode", async () => {
  const { s, ctx, dir } = sessionRig(Promise.resolve(), { tailBytes: 3000, tailStep: 6000, viewHigh: 100_000, viewLow: 50_000 });
  try {
    for (let i = 0; i < 40; i++) s.log({ role: "user", content: `m${i} ` + "x".repeat(200), timestamp: 1_000 + i });
    assert.equal(await s.beginTurn(ctx), true);
    assert.ok(s.viewClose()! >= 1);
    const c1 = viewContent(s).map((b: any) => b.text);
    const tailAt1 = s.viewTail()!;
    s.log({ role: "user", content: "new one " + "y".repeat(200), timestamp: 2_000 });
    s.log({ role: "user", content: "new two", timestamp: 2_001 });
    assert.equal(await s.beginTurn(ctx), true);
    const c2 = viewContent(s).map((b: any) => b.text);
    assert.deepEqual(c2.slice(0, tailAt1 + 1), c1.slice(0, tailAt1 + 1), "all blocks through the previous last tail block are byte-identical");
    assert.match(c1.at(-1), /^<\/recent>\nnow: \d{4}-\d\d-\d\d \d\d:\d\d \S+ \(\d\d:\d\d UTC\)$/);
    assert.match(c2.at(-1), /^<\/recent>\nnow: /);
    assert.equal(s.viewTail(), tailAt1 + 1, "one block was added");
    assert.match(c2[s.viewTail()!], /new one/);
    const cc = { type: "ephemeral" };
    const mk = (split: boolean) => {
      const view = { role: "user", content: c2.map((text) => ({ type: "text", text })) };
      view.content.at(-1)!.cache_control = cc; // pi marks the last block of the last message
      const messages: any[] = split ? [{ role: "user", content: "old" }, { role: "assistant", content: [{ type: "text", text: "old reply" }] }, view] : [view];
      return { model: "m", tools: [{ name: "t", cache_control: cc }], system: [{ type: "text", text: "a", cache_control: cc }, { type: "text", text: "b", cache_control: cc }], messages };
    };
    for (const split of [false, true]) {
      const p = mk(split);
      markView(p, split, c2[0], s.viewClose(), s.viewTail());
      assert.ok(markCount(p) <= 4, `marks ${markCount(p)}`);
      const content = p.messages.at(-1).content;
      assert.ok(content[s.viewClose()! - 1].cache_control, "last whole chat block");
      assert.ok(content[s.viewTail()!].cache_control, "new last tail block");
      if (split) assert.ok(p.messages[1].content[0].cache_control, "prefix end");
      markView(p, split, c2[0], s.viewClose(), s.viewTail());
      assert.ok(markCount(p) <= 4, "idempotent");
    }
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("split mode: the prefix bytes count in the budget; a turn that started on the view stays on it", async () => {
  const { s, ctx, dir } = sessionRig(Promise.resolve(), { tailBytes: 3000, turnBytes: 0 });
  try {
    for (let i = 0; i < 6; i++) s.log({ role: "user", content: `m${i} ` + "x".repeat(300), timestamp: 1_000 + i });
    const prefix = [{ role: "user", content: "p".repeat(150_000), timestamp: 1 }, { role: "assistant", content: [{ type: "text", text: "q" }], timestamp: 2 }];
    const a = s as any;
    a.boundary = { ts: 500, id: "b" };
    a.boundaryGone = () => false;
    a.projectedPrefix = () => prefix;
    ctx.getSystemPrompt = () => "";
    ctx.model = { provider: "p", contextWindow: 100_000, maxTokens: 8_000 }; // 276 KB of room
    assert.equal(await s.beginTurn(ctx), true, "150 KB prefix + small view: 64 KB are left");
    const msgs = [...prefix, { role: "user", content: "hi", timestamp: 9 }];
    assert.ok(s.context(msgs));
    prefix[0].content = "p".repeat(260_000);
    assert.equal(await s.beginTurn(ctx), false, "the prefix alone takes the room");
    assert.match(s.describe(), /1 budget fallbacks/);
    // A model switch in mid-turn: the turn was built for a big window, then the window shrinks.
    prefix[0].content = "p".repeat(100);
    ctx.model = { provider: "p", contextWindow: 1_000_000, maxTokens: 8_000 };
    assert.equal(await s.beginTurn(ctx), true);
    ctx.model = { provider: "p", contextWindow: 20_000, maxTokens: 8_000 };
    const mid = s.context([...prefix, { role: "user", content: "hi", timestamp: 9 }, { role: "assistant", content: [{ type: "text", text: "a".repeat(200_000) }], timestamp: 10 }])!;
    assert.equal((mid[prefix.length] as any).content[0].text, s.viewHead(), "still the view: never swapped for pi's context mid-turn");
    assert.ok(mid.length > prefix.length + 1, "the in-turn content is clipped to the floor, not dropped");
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("budget shrink: a tail too big for a 100k window jumps to a smaller tail and refreezes; too small a window falls back without catching up or urgency", async () => {
  const status: (string | undefined)[] = [];
  const { s, ctx, dir } = sessionRig(Promise.resolve(), { tailBytes: 300 * 1024, tailStep: 64 * 1024, turnBytes: 0, viewHigh: 200_000, viewLow: 100_000 });
  try {
    ctx.ui.setStatus = (_k: string, t?: string) => status.push(t);
    ctx.getSystemPrompt = () => "";
    for (let i = 0; i < 60; i++) s.log({ role: "user", content: `m${i} ` + "x".repeat(10_000), timestamp: 1_000 + i });
    ctx.model = { provider: "p", contextWindow: 100_000, maxTokens: 8_000 }; // 276 KB - 16 KB tools = 260 KB: base tail + floor does not fit
    assert.equal(await s.beginTurn(ctx), true, "shrunk, not refused");
    const t1 = Buffer.byteLength(tailOf(s));
    assert.ok(t1 < 260 * 1024 - 64 * 1024 + 1024 && t1 >= 32 * 1024, `tail ${t1}`);
    assert.ok(s.tailState!.tb && s.tailState!.tb < 300 * 1024, "the smaller budget is frozen with the tail");
    assert.match(s.describe(), /turn budget: \d+ KB/);
    const s1 = s.tailStart;
    s.log({ role: "user", content: "more", timestamp: 9_000 });
    assert.equal(await s.beginTurn(ctx), true);
    assert.equal(s.tailStart, s1, "refrozen: no jump on the next turn");
    for (let i = 0; i < 5; i++) s.log({ role: "user", content: `app${i} ` + "x".repeat(10_000), timestamp: 9_100 + i });
    assert.equal(await s.beginTurn(ctx), true);
    assert.equal(s.tailStart, s1, "a whole step of appended messages still fits: no re-jump");
    ctx.model = { provider: "p", contextWindow: 20_000, maxTokens: 8_000 };
    status.length = 0;
    s.setStreaming(true);
    assert.equal(await s.beginTurn(ctx), false, "even the minimum tail does not fit");
    assert.equal((s as any).catching, false, "not catching up");
    assert.equal(s.isUrgent(), false, "not urgent");
    assert.deepEqual(status.filter(Boolean), ["unii: fallback, newest messages that fit sent (view, tail and turn too large for the window)"]);
    assert.match(s.describe(), /unii: fallback, newest messages that fit sent/);
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("urgent counts unmerged bytes only up to the tail start: a frozen tail alone is not urgent", async () => {
  const { s, ctx, dir } = sessionRig(Promise.resolve(), { tailBytes: 5_000, tailStep: 5_000, viewHigh: 20_000, viewLow: 10_000 });
  try {
    for (let i = 0; i < 30; i++) s.log({ role: "user", content: `m${i} ` + "x".repeat(400), timestamp: 1_000 + i });
    assert.equal(await s.beginTurn(ctx), true);
    for (let i = 30; i < 40; i++) s.log({ role: "user", content: `m${i} ` + "x".repeat(400), timestamp: 1_000 + i }); // appended: in the frozen tail, not in the view
    assert.equal(await s.beginTurn(ctx), true);
    assert.ok(s.view.bytes(s.sizeOf) <= 20_000 && s.tailStart === s.view.end);
    assert.equal(s.isUrgent(), false);
    s.view.high = 10; // the view itself is over high
    assert.equal(s.isUrgent(), true);
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a restart keeps the view hash, and tail step flag parsing", async () => {
  const { tailStepBytes, turnBudget } = await import("../../../packages/core/src/budget.ts");
  assert.equal(tailStepBytes("0"), 0);
  assert.equal(tailStepBytes(""), 64 * 1024);
  assert.equal(tailStepBytes("abc"), 64 * 1024);
  assert.equal(tailStepBytes("-3"), 64 * 1024);
  assert.equal(tailStepBytes(undefined), 64 * 1024);
  assert.equal(tailStepBytes("32"), 32 * 1024);
  const w = turnBudget({ window: 30_000, maxTokens: 64_000, fixedBytes: 0 });
  assert.equal(w.fits, false, "a window at or under the reserve is known and leaves nothing");
  assert.equal(turnBudget({ window: 32_000, maxTokens: 64_000, fixedBytes: 0 }).fits, false);
  const { s, ctx, dir, reopen } = sessionRig();
  let t2: Session | undefined;
  try {
    s.log({ role: "user", content: "hello", timestamp: 1_000 });
    assert.equal(await s.beginTurn(ctx), true);
    const h = (s as any).lastViewHash;
    assert.ok(h);
    await s.close();
    t2 = reopen();
    assert.equal((t2 as any).lastViewHash, h);
  } finally {
    await (t2 ?? s).close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("extractIds judges the whole token run around a candidate, keeps kebab paths", () => {
  const key = "sk-ant-api03-Ab12Cd34Ef56Gh78Ij90_Kl12Mn34Op56Qr78St90Uv12Wx34-AAAA";
  assert.ok(looksSecret(key));
  assert.deepEqual(extractIds(`token ${key} used`), [], "no fragment of it becomes an id");
  assert.deepEqual(extractIds(`x sk-proj-Ab12Cd34Ef56Gh78Ij90_Kl12Mn34_Op56 y`), []);
  assert.ok(looksSecret("AIza" + "A1b2C3d4E5".repeat(3) + "A1b2C"));
  assert.deepEqual(extractIds("key AIza" + "A1b2C3d4E5".repeat(3) + "A1b2C_foo_bar here"), []);
  assert.ok(!looksSecret("src/sk-hotel-availability-service/x.ts"));
  assert.deepEqual(extractIds("see src/sk-hotel-availability-service/x.ts now"), ["src/sk-hotel-availability-service/x.ts"]);
  assert.ok(looksSecret("sk-" + "a1".repeat(12)));
  assert.ok(looksSecret("sk-ant-abc") && looksSecret("sk-proj-abc"));
});
test("extractIds: pathological a/ run finishes fast; only the first 64 KB is scanned", () => {
  const t0 = Date.now();
  assert.deepEqual(extractIds("a/".repeat(5e4)), []);
  assert.ok(Date.now() - t0 < 500, `took ${Date.now() - t0} ms`);
  assert.deepEqual(extractIds("x ".repeat(SCAN_CHARS) + " late_name_here"), []);
  assert.deepEqual(extractIds("see src/a.ts"), ["src/a.ts"]);
});

test("extractIds drops real token shapes and keeps lookalike words", () => {
  const hex = "a1b2c3d4".repeat(8);
  const bad = [`ghp_${"aB3".repeat(12)}`, "github_pat_11ABC_xyz", "sk_live_abc", "sk_test_abc", "rk_live_abc", "sk-proj-abc", "sk-ant-abc", `sk-${"a1".repeat(12)}`, "xoxb-123-456", "AKIAIOSFODNN7EXAMPLE", "glpat-abcdef", `api_key_${hex}`, "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0"];
  for (const b of bad) assert.ok(looksSecret(b), b);
  assert.deepEqual(extractIds(`key api_key_${hex} and ghp_${"aB3".repeat(12)}`), []);
  const keep = ["sk_hotel_id", "lodging.sk_booking.fact", "src/sk_util/main.ts", "ASIA_PACIFIC_bookings", "ASIAPAC-123", "rk_rank_table", "xoxo_model", "LodgingBookingFact2024Q1", "getHotelAvailability2Response", "EGFIN-1234"];
  for (const k of keep) assert.ok(!looksSecret(k), k);
  for (const k of keep.filter((x) => /[_.\/]|-\d/.test(x))) assert.deepEqual(extractIds(`see ${k} now`), [k], k);
  assert.deepEqual(cleanIds(["EGFIN-1", "ghp_" + "x1".repeat(20)]), ["EGFIN-1"], "old stored ids are filtered on load");
});

test("idsSuffix caps at 160 bytes dropping the oldest ids, and the byte count follows", () => {
  const ids = Array.from({ length: 12 }, (_, i) => `very_long_table_name_${i}`);
  const s = idsSuffix(ids);
  assert.ok(Buffer.byteLength(s) <= 160);
  assert.ok(s.endsWith("very_long_table_name_11}") && !s.includes("name_0,"));
  assert.equal(idsSuffix([]), "");
  const tree = new Tree();
  tree.addMessage();
  tree.markBuilt(0, 0, { text: "t", size: 1, ids });
  assert.equal(viewLineBytes(tree, 0, 0), Buffer.byteLength(viewLine(tree, 0, 0)) + 1);
});

test("compactor hard-clips a reply that stays over the limit, with the auto-clipped marker", async () => {
  const msgs = [{ kind: "user", text: "q".repeat(900) }];
  const store = mkStore(msgs);
  const tree = new Tree();
  tree.addMessage();
  const llm: any = async () => ({ role: "assistant", content: [{ type: "text", text: "w".repeat(700) }], stopReason: "stop" });
  const c = new Compactor({ tree, store: store as any, cv: new View(32000, 16000), llm, saveCv: () => {}, onChange: () => {} });
  c.pump();
  await until(() => tree.isBuilt(0, 0));
  const n = tree.get(0, 0)!;
  assert.equal(n.size, 512);
  assert.ok(n.text.endsWith(" (auto-clipped)"));
});

test("metrics: usage accumulates per agent window; a retry window records again; fallback turns record nothing", async () => {
  const { s, ctx, dir } = sessionRig();
  try {
    for (let i = 0; i < 4; i++) s.log({ role: "user", content: `hi ${i}`, timestamp: 1_000 + i });
    s.noteUsage({ role: "assistant", usage: { input: 1, cacheRead: 9 } }); // no turn yet: ignored
    s.setStreaming(false);
    assert.equal(s.store.readMetrics().length, 0);
    assert.equal(await s.beginTurn(ctx), true);
    s.setStreaming(true);
    s.noteUsage({ role: "assistant", usage: { input: 1, cacheRead: 80, cacheWrite: 10 } });
    s.noteUsage({ role: "assistant", usage: { input: 2, cacheRead: 100, cacheWrite: 0 } });
    s.noteUsage({ role: "user" });
    s.setStreaming(false);
    s.setStreaming(true); // auto-retry: a second window, no beginTurn
    s.noteUsage({ role: "assistant", usage: { input: 5, cacheRead: 50, cacheWrite: 1 } });
    s.setStreaming(false);
    const m = s.store.readMetrics() as any[];
    assert.equal(m.length, 2);
    assert.deepEqual([m[0].input, m[0].cacheRead, m[0].cacheWrite, m[0].viewChanged], [3, 180, 10, true]);
    assert.deepEqual([m[1].input, m[1].cacheRead, m[1].viewChanged, m[1].tailStartChanged], [5, 50, false, false]);
    assert.equal(Object.keys(m[0]).sort().join(), "at,cacheRead,cacheWrite,input,tailStartChanged,viewChanged");
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("view is byte-identical across two turns when nothing changed, and turn 2 reports no change", async () => {
  const { s, ctx, dir } = sessionRig();
  try {
    for (let i = 0; i < 6; i++) s.log({ role: "user", content: `hello ${i} PROJ-${i}`, timestamp: 1_000 + i });
    s.pin(2);
    const grab = async () => {
      assert.equal(await s.beginTurn(ctx), true);
      return JSON.stringify((s.context([{ role: "user", content: "hi", timestamp: 9 }])![0] as any).content);
    };
    const a = await grab();
    s.setStreaming(true);
    s.noteUsage({ role: "assistant", usage: { input: 1 } });
    s.setStreaming(false);
    const b = await grab();
    assert.equal(a, b);
    s.setStreaming(true);
    s.noteUsage({ role: "assistant", usage: { input: 1 } });
    s.setStreaming(false);
    const m = s.store.readMetrics() as any[];
    assert.deepEqual([m[0].viewChanged, m[1].viewChanged, m[1].tailStartChanged], [true, false, false]);
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a pinned section does not change when the pinned leaf gets built; status view size counts it", async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const { s, ctx, dir } = sessionRig(gate);
  try {
    s.log({ role: "user", content: "keep this " + "k".repeat(900), timestamp: 1_000 });
    for (let i = 1; i < 4; i++) s.log({ role: "user", content: `short ${i}`, timestamp: 1_000 + i });
    s.pin(0);
    const section = () => (s.context([{ role: "user", content: "hi", timestamp: 9 }])![0] as any).content.find((b: any) => b.text.startsWith("<pinned>"))?.text;
    s.tree.unpark();
    open(); // the leaf gets built after the pin was rendered once
    const before = s.pinList();
    for (let t0 = Date.now(); !s.tree.isBuilt(0, 0) && Date.now() - t0 < 3000; ) await new Promise((r) => setTimeout(r, 5));
    assert.ok(s.tree.isBuilt(0, 0));
    assert.equal(s.pinList(), before);
    assert.equal(await s.beginTurn(ctx), true);
    assert.ok(section().includes("0 user: keep this kkk"));
    const bytes = Number(/view: \d+ lines, (\d+) bytes/.exec(s.describe())![1]);
    assert.ok(bytes >= Buffer.byteLength(section()));
  } finally {
    open();
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("session: a long streaming turn leaves the next turn with the live window built", async () => {
  const { s, ctx, dir } = sessionRig(Promise.resolve(), { tailBytes: 3000, turnBytes: 100_000, viewHigh: 1_000_000, viewLow: 500_000 });
  try {
    s.setStreaming(true);
    for (let i = 0; i < 100; i++) s.log({ role: "user", content: `m${i} ` + "x".repeat(700), timestamp: 1_000 + i });
    for (let t0 = Date.now(); s.tree.unbuiltBefore(100) > 36 && Date.now() - t0 < 5000; ) await new Promise((r) => setTimeout(r, 5));
    for (let i = 36; i < 100; i++) assert.ok(s.tree.isBuilt(0, i), `live leaf ${i}`);
    assert.equal(s.tree.pendingMerges() > 0 && s.tree.busyCount() === 0, s.tree.pendingMerges() > 0, "merges wait for idle");
    assert.ok(![...s.tree.nodes.keys()].some((k) => !k.startsWith("0:")), "no merge built while streaming");
    s.setStreaming(false);
    assert.equal(await s.beginTurn(ctx), true, "the old leaves are built while the turn waits or at idle");
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function sessionRig(gate: Promise<void> = Promise.resolve(), over: Partial<Limits> = {}) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "unii-rig-"));
  const limits: Limits = { tailBytes: 3000, turnBytes: 100_000, viewHigh: 20_000, viewLow: 10_000, model: "p/m", pinProvider: true, concurrency: 4, ...over };
  const ctx: any = { cwd: "/x", model: { provider: "p" }, sessionManager: { getSessionId: () => "sid", getBranch: () => [] }, ui: { setStatus() {} } };
  const mkLlm = () => async () => (await gate, { role: "assistant", content: [{ type: "text", text: "sum" }], stopReason: "stop" }) as any;
  const reopen = () => Session.open(ctx, "k", dir, limits, mkLlm as any) as Session;
  return { s: reopen(), ctx, dir, reopen };
}

test("fitTail clips by kind: echo/tool/work, then unii, user last; oldest first within a pass", () => {
  const big = (id: number, kind: string) => ({ id, kind, text: `${kind}${id} ` + "w ".repeat(3000) });
  const items = [big(0, "user"), big(1, "echo"), big(2, "unii"), big(3, "tool"), big(4, "work"), big(5, "echo")];
  const clipped = (out: ReturnType<typeof fitTail>) => out.filter((x, k) => x.text !== items[k].text).map((x) => x.id);
  const total = items.reduce((n, x) => n + Buffer.byteLength(x.text), 0);
  const per = (n: number) => fitTail(items, total - n * 3500 + TAIL_WRAP);
  assert.deepEqual(clipped(per(1)), [1]);
  assert.deepEqual(clipped(per(2)), [1, 3]);
  assert.deepEqual(clipped(per(4)), [1, 3, 4, 5]);
  assert.deepEqual(clipped(per(5)), [1, 2, 3, 4, 5], "unii only when the machine kinds are not enough");
  assert.ok(clipped(per(6)).includes(0), "user last");
  assert.ok(!clipped(per(5)).includes(0));
});

test("clipTail: marker format, bound, line-boundary cuts, UTF-8 safety; tailMinSize bounds the rendered size", () => {
  const lines = Array.from({ length: 400 }, (_, i) => `row ${i} ${"v".repeat(20)}`).join("\n");
  const out = clipTail(7, lines, TAIL_CLIP);
  assert.match(out, /\n\(clipped: \d+ lines?, \d+(\.\d)? KB cut; zoom 7 1 \(pages\) for full\)\n/);
  const [head, tail] = out.split(/\n\(clipped:[^\n]*\)\n/);
  assert.ok(head.split("\n").every((l) => /^row \d+ v{20}$/.test(l)), "head ends on a whole line");
  assert.ok(tail.split("\n").every((l) => /^row \d+ v{20}$/.test(l)), "tail starts on a whole line");
  assert.ok(Buffer.byteLength(out) <= TAIL_CLIP + 90);
  // a 12.3 KB cut prints one decimal, a 20+ KB cut an integer
  assert.match(clipTail(1, "a".repeat(2000 + 12_600), TAIL_CLIP), /1 line, 12 KB cut|1 line, 12\.\d KB cut/);
  assert.match(clipTail(1, "a".repeat(2000 + 40_000), TAIL_CLIP), /, 39 KB cut|, 40 KB cut/);
  assert.match(clipTail(1, "a".repeat(2000 + 3000), TAIL_CLIP), /, 2\.9 KB cut/);
  // no line break near the cut: a byte cut that never splits a character
  const e = clipTail(9, "é".repeat(5000), TAIL_CLIP);
  assert.ok(!e.includes("\uFFFD") && Buffer.byteLength(e) <= TAIL_CLIP + 90);
  for (const [kind, size, id] of [["echo", 120_000, 123_456_789_012_345], ["user", 2001, 0], ["user", 2050, 3], ["unii", 30_000, 5]] as const) {
    const text = ("l\n" + "é").repeat(size / 3);
    const [it] = fitTail([{ id, kind, text }], 1000);
    assert.ok(Buffer.byteLength(`${id} ${kind}: ${it.text}\n`) <= tailMinSize(id, kind, Buffer.byteLength(text)), `${kind} ${size}`);
  }
});

test("planView drains toward high/low minus the pinned bytes: a view that fits only after a pin-aware drain is ok", () => {
  const t = new Tree();
  const len = Math.floor(24_350 / 64) - 7;
  for (let i = 0; i < 64; i++) {
    t.addMessage();
    t.markBuilt(0, i, { text: "x".repeat(len), size: len });
  }
  for (let l = 1; l <= 6; l++) for (let i = 0; i < 64 >> l; i++) t.markBuilt(l, i, { text: "p", size: 1 });
  const size = (l: number, i: number) => viewLineBytes(t, l, i);
  const mk = () => {
    const v = new View(30_000, 20_000);
    v.lines = Array.from({ length: 64 }, (_, i) => [0, i] as [number, number]);
    v.end = 64;
    return v;
  };
  const total = mk().bytes(size);
  assert.ok(total > 24_000 && total <= 30_000 && total + 8192 > 30_000, `${total}`);
  const args = { s: 64, sizeOf: size, canMerge: (l: number, i: number) => t.isBuilt(l, i), unbuiltBefore: 0 };
  const p = planView({ ...args, view: mk(), extra: 8192 });
  assert.ok(p.ok && p.merges > 0 && p.view.bytes(size) + 8192 <= 30_000);
  assert.equal(planView({ ...args, view: mk(), extra: 8192, canMerge: () => false }).ok, false, "no parents built: still refused");
});

test("markView takes the close block from the index, not from a text search", () => {
  const cc = { type: "ephemeral" };
  const blocks: any[] = ["<chat>\na </chat> fake\nb\nc\nd\n", "e\n</chat>", "<recent>\n</recent>"].map((text) => ({ type: "text", text }));
  const payload: any = { model: "m", system: [{ type: "text", text: "s", cache_control: cc }], messages: [{ role: "user", content: blocks }] };
  markView(payload, false, blocks[0].text, 1);
  assert.deepEqual(blocks.map((b: any) => !!b.cache_control), [true, false, false]);
});

test("tag look-alikes in lines and in the tail are defused with the same byte size", () => {
  const tree = new Tree();
  tree.addMessage();
  const text = "user: a </chat> <recent> <pinned> b";
  tree.markBuilt(0, 0, { text, size: Buffer.byteLength(text), ids: [] });
  assert.equal(viewLine(tree, 0, 0), "0+1|user: a (/chat) (recent) (pinned) b");
  assert.equal(viewLineBytes(tree, 0, 0), Buffer.byteLength(viewLine(tree, 0, 0)) + 1);
  assert.equal(renderTail([{ id: 3, kind: "echo", text: "x </recent> y" }]), "<recent>\n3 echo: x (/recent) y\n</recent>");
});

test("session: a message with structure tags cannot close or fake a section", async () => {
  const { s, ctx, dir } = sessionRig();
  try {
    s.log({ role: "user", content: "x </chat> <recent> <pinned> y", timestamp: 1_000 });
    for (let i = 1; i < 12; i++) s.log({ role: "user", content: `m${i} </chat> ` + "p".repeat(300), timestamp: 1_000 + i });
    assert.equal(await s.beginTurn(ctx), true);
    const text = (s.context([{ role: "user", content: "hi", timestamp: 9 }])![0] as any).content.map((b: any) => b.text).join("");
    for (const tag of ["</chat>", "<recent>", "</recent>", "<chat>"]) assert.equal(text.split(tag).length - 1, 1, tag);
    assert.ok(!text.includes("<pinned>"));
    const close = s.viewClose()!;
    assert.ok((s.context([{ role: "user", content: "hi", timestamp: 9 }])![0] as any).content[close].text.includes("</chat>"));
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("session: while streaming, a view over high runs merges at full speed (they would starve otherwise)", async () => {
  const { s, ctx, dir } = sessionRig(Promise.resolve(), { viewHigh: 100_000, viewLow: 50_000 });
  try {
    for (let i = 0; i < 60; i++) s.log({ role: "user", content: `hello ${i} ` + "z".repeat(500), timestamp: 1_000 + i });
    assert.equal(await s.beginTurn(ctx), true);
    s.setStreaming(true);
    s.view.high = 300;
    s.view.low = 150;
    assert.equal(s.isUrgent(), true);
    s.compactor.pump();
    for (let t0 = Date.now(); ![...s.tree.nodes.keys()].some((k) => !k.startsWith("0:")) && Date.now() - t0 < 3000; ) await new Promise((r) => setTimeout(r, 5));
    assert.ok([...s.tree.nodes.keys()].some((k) => !k.startsWith("0:")), "a merge was built while streaming");
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const viewContent = (s: Session): any[] => (s.context([{ role: "user", content: "hi", timestamp: 9 }])![0] as any).content;
const tailBlocks = (s: Session): string[] => viewContent(s).slice(s.viewClose()! + 1).map((b: any) => b.text).filter((t: string) => !t.startsWith("<pinned>"));
const tailOf = (s: Session): string => tailBlocks(s).join("").replace(/\nnow: [^\n]*$/, ""); // the clock line changes every minute
const headOf = (s: Session): string => JSON.stringify(viewContent(s).slice(0, s.viewClose()! + 1));

test("C1 stepped tail: no jump keeps the prefix byte-identical; a jump returns to the base budget; a restart renders identically", async () => {
  const { s, ctx, dir, reopen } = sessionRig(Promise.resolve(), { tailBytes: 3000, tailStep: 3000, viewHigh: 100_000, viewLow: 50_000 });
  const log = (n: number, from: number, size = 400) => {
    for (let i = from; i < from + n; i++) s.log({ role: "user", content: `m${i} ` + "x".repeat(size), timestamp: 1_000 + i });
  };
  let t2: Session | undefined;
  try {
    log(19, 0);
    s.log({ role: "user", content: "BIG " + "b".repeat(5000), timestamp: 2_000 });
    assert.equal(await s.beginTurn(ctx), true);
    const s1 = s.tailStart;
    const tail1 = tailOf(s);
    const head1 = headOf(s);
    assert.ok(s.tailState!.clips.length > 0 && /clipped:/.test(tail1), "the big message is clipped at the jump");
    assert.ok(s1 > 0 && Buffer.byteLength(tail1) <= 3000);

    log(3, 100);
    assert.equal(await s.beginTurn(ctx), true);
    assert.equal(s.tailStart, s1, "no jump");
    assert.equal(headOf(s), head1, "view blocks unchanged");
    const tail2 = tailOf(s);
    assert.ok(tail2.startsWith(tail1.slice(0, -"</recent>".length)), "only appended bytes differ");
    assert.ok(Buffer.byteLength(tail2) > Buffer.byteLength(tail1));

    log(9, 200);
    assert.equal(await s.beginTurn(ctx), true);
    assert.ok(s.tailStart > s1, "jump: frozen tail plus appended passed tailBytes + step");
    const tail3 = tailOf(s);
    assert.ok(Buffer.byteLength(tail3) <= 3000, "the new tail fits the base budget");
    const head3 = headOf(s);
    const metrics = (): any[] => (s.setStreaming(true), s.noteUsage({ role: "assistant", usage: { input: 1 } }), s.setStreaming(false), s.store.readMetrics());
    assert.equal(metrics().at(-1).tailStartChanged, true);

    await s.close();
    t2 = reopen();
    assert.equal(await t2.beginTurn(ctx), true);
    assert.equal(t2.tailStart, s.tailStart);
    assert.equal(tailOf(t2), tail3);
    assert.equal(headOf(t2), head3);
    assert.equal(t2.view.end, t2.tailStart, "view covers exactly [0, s)");
  } finally {
    await (t2 ?? s).close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("C1 tail state: bytes of the frozen tail, and bad saved state is dropped", () => {
  const st = { s: 2, clips: [[3, 100]] as [number, number][], bounds: [2], end: 5 };
  const kinds = () => "user";
  const size = () => 50;
  const base = frozenTailBytes({ s: 2, clips: [] }, 5, kinds, size);
  assert.equal(frozenTailBytes(st, 5, kinds, size), base - (1 + 4 + 4 + 50) + 100); // message 3: clipped line bytes instead of overhead + size
  assert.deepEqual(cleanFrozenTail(st, 5), st);
  assert.equal(cleanFrozenTail({ s: 9, clips: [] }, 5), undefined);
  assert.equal(cleanFrozenTail("x", 5), undefined);
  assert.deepEqual(cleanFrozenTail({ s: 2, clips: [[1, 5], [9, 5], [3, 0], "z"] }, 5)!.clips, []);
});

test("turnBudget: window minus reserve times bytes/token minus fixed bytes; floor; upper bound; model switch", async () => {
  const { turnBudget, calibrate, outputReserve, FLOOR } = await import("../../../packages/core/src/budget.ts");
  const a = turnBudget({ window: 200_000, maxTokens: 64_000, fixedBytes: 100_000 });
  assert.equal(a.reserve, 32_000, "reserve is min(maxTokens, 32000)");
  assert.equal(a.bytes, (200_000 - 32_000) * 3 - 100_000);
  assert.ok(a.fits);
  assert.equal(outputReserve(8_000), 8_000);
  assert.equal(outputReserve(undefined), 32_000);
  const big = turnBudget({ window: 1_000_000, maxTokens: 64_000, fixedBytes: 100_000 });
  assert.ok(big.bytes > a.bytes, "a different window recomputes");
  assert.equal(turnBudget({ window: 1_000_000, maxTokens: 64_000, fixedBytes: 100_000, upper: 50_000 * 1024 }).bytes, big.bytes, "upper above raw changes nothing");
  assert.equal(turnBudget({ window: 1_000_000, maxTokens: 64_000, fixedBytes: 100_000, upper: 300_000 }).bytes, 300_000);
  const tight = turnBudget({ window: 200_000, maxTokens: 64_000, fixedBytes: 480_000 });
  assert.equal(tight.bytes, FLOOR);
  assert.equal(tight.fits, false);
  assert.equal(turnBudget({ window: 200_000, fixedBytes: 0, upper: 1000 }).bytes, FLOOR, "the floor wins over a small upper bound");
  assert.ok(turnBudget({ fixedBytes: 1e9 }).fits, "unknown window: fixed default");
  assert.equal(calibrate(100_000, 20_000), 3, "5 bytes/token is never looser than the default");
  assert.equal(calibrate(60_000, 20_000), 3);
  assert.equal(calibrate(55_000, 20_000), 2.75);
  assert.equal(calibrate(10_000, 20_000), 1.5, "never below 1.5");
  assert.equal(calibrate(5, 10), 3, "tiny samples are ignored");
});

test("session: the turn cap follows the model window, a switch recomputes, and a fixed part over the window falls back", async () => {
  const { s, ctx, dir } = sessionRig(Promise.resolve(), { turnBytes: 0, tailBytes: 3000 });
  try {
    ctx.getSystemPrompt = () => "s".repeat(10_000);
    for (let i = 0; i < 6; i++) s.log({ role: "user", content: `m${i} ` + "x".repeat(300), timestamp: 1_000 + i });
    ctx.model = { provider: "p", contextWindow: 100_000, maxTokens: 8_000 };
    assert.equal(await s.beginTurn(ctx), true);
    const turnMsgs = (n: number) => [{ role: "user", content: "hi", timestamp: 9 }, { role: "assistant", content: [{ type: "text", text: "a".repeat(n) }], timestamp: 10 }];
    s.context(turnMsgs(10));
    const first = /turn budget: (\d+) KB/.exec(s.describe())![1];
    ctx.model = { provider: "p", contextWindow: 1_000_000, maxTokens: 64_000 };
    s.context(turnMsgs(10));
    const second = /turn budget: (\d+) KB/.exec(s.describe())![1];
    assert.ok(Number(second) > Number(first), `${first} -> ${second}`);
    assert.match(s.describe(), /system 1\d KB, tools 16 KB \(allowance\)/);
    ctx.model = { provider: "p", contextWindow: 20_000, maxTokens: 8_000 }; // 36 KB of room: below the 64 KB floor
    assert.equal(await s.beginTurn(ctx), false, "falls back to pi's own context");
    assert.match(s.describe(), /1 budget fallbacks/);
    assert.ok(s.store.readMetrics().some((m: any) => m.budgetFallback));
    ctx.model = { provider: "p", contextWindow: 100_000, maxTokens: 8_000 };
    assert.equal(await s.beginTurn(ctx), true, "back on the view once it fits");
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("calibration dropping mid-turn does not switch the turn to pi's context; it applies from the next turn", async () => {
  const { s, ctx, dir } = sessionRig(Promise.resolve(), { turnBytes: 0 });
  try {
    ctx.getSystemPrompt = () => "";
    ctx.model = { provider: "p", contextWindow: 100_000, maxTokens: 8_000 };
    for (let i = 0; i < 6; i++) s.log({ role: "user", content: `m${i} ` + "x".repeat(300), timestamp: 1_000 + i });
    assert.equal(await s.beginTurn(ctx), true);
    const msgs = [{ role: "user", content: "hi", timestamp: 9 }];
    s.context(msgs);
    assert.match(s.describe(), /3\.00 bytes\/token used, measured n\/a bytes\/token before clamping, anchor not used/);
    s.noteUsage({ role: "assistant", usage: { input: 20_000, cacheRead: 0, cacheWrite: 0 } }); // far fewer bytes than tokens
    const out = s.context(msgs);
    assert.ok(out && (out[0] as any).content[0].text === s.viewHead(), "same turn: still the view");
    assert.match(s.describe(), /3\.00 bytes\/token used, measured \d\.\d+ bytes\/token before clamping, anchor used/, "same turn: the frozen ratio, the real token count as anchor");
    assert.equal(await s.beginTurn(ctx), true);
    s.context(msgs);
    assert.match(s.describe(), /1\.50 bytes\/token used/, "next turn: tightened to the floor");
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fallback turn in normal mode: a huge transcript is cut to what fits the window; overflow of the current message is sent unchanged and recorded", async () => {
  const { s, ctx, dir } = sessionRig(Promise.resolve(), { turnBytes: 0 });
  try {
    ctx.getSystemPrompt = () => "";
    ctx.model = { provider: "p", contextWindow: 20_000, maxTokens: 2_000 }; // 54 KB - 5 KB prompt - 16 KB tools
    for (let i = 0; i < 6; i++) s.log({ role: "user", content: `m${i} ` + "x".repeat(300), timestamp: 1_000 + i });
    assert.equal(await s.beginTurn(ctx), false, "the fixed part leaves no room: fallback");
    const big: any[] = [];
    for (let i = 0; i < 100; i++) big.push({ role: i % 2 ? "assistant" : "user", content: i % 2 ? [{ type: "text", text: "a".repeat(5_000) }] : "u".repeat(5_000), timestamp: 100 + i });
    big.push({ role: "user", content: "now", timestamp: 999 });
    const out = s.context(big)!;
    assert.ok(out, "bounded, not pi's full transcript");
    assert.equal(out.at(-1), big.at(-1));
    const bytes = out.reduce((a: number, m: any) => a + Buffer.byteLength(JSON.stringify(m.content)), 0);
    assert.ok(bytes < 18_000 * 3 - 21_000 + 4_000 && out.length < big.length, `${bytes}`);
    const huge = [...big.slice(0, 4), { role: "user", content: "z".repeat(60_000), timestamp: 1_001 }];
    assert.equal(s.context(huge), undefined, "even the current user message does not fit: pi's context unchanged");
    assert.ok(s.store.readMetrics().some((m: any) => m.budgetFallback), "recorded");
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("tail state: a first-turn jump at total 0 restarts cleanly; bounds may repeat; tailStart is restored on open", async () => {
  assert.deepEqual(cleanFrozenTail({ s: 0, clips: [], bounds: [0, 0, 3], end: 5 }, 5)!.bounds, [0, 0, 3]);
  assert.deepEqual(cleanFrozenTail({ s: 0, clips: [], bounds: [0], end: 0 }, 0), { s: 0, clips: [], bounds: [0], end: 0 });
  assert.deepEqual(cleanFrozenTail({ s: 0, clips: [], bounds: [0, 3, 2], end: 5 }, 5)!.bounds, [0], "decreasing bounds are dropped");
  const { s, ctx, dir, reopen } = sessionRig(Promise.resolve(), { tailBytes: 3000, tailStep: 6000 });
  let t2: Session | undefined;
  try {
    assert.equal(await s.beginTurn(ctx), true, "empty chat");
    assert.deepEqual(s.tailState, { s: 0, clips: [], bounds: [0], end: 0 });
    await s.close();
    t2 = reopen();
    assert.deepEqual(t2.tailState, s.tailState);
    t2.log({ role: "user", content: "first", timestamp: 1_000 });
    assert.equal(await t2.beginTurn(ctx), true);
    assert.deepEqual(t2.tailState!.bounds, [0, 0]);
    assert.match(viewContent(t2).map((b: any) => b.text).join(""), /<recent>\n0 user: first\n<\/recent>/);
    await t2.close();
    const t3 = reopen();
    t2 = t3;
    assert.equal(t3.tailStart, t3.tailState!.s, "restored from the saved tail state");
  } finally {
    await (t2 ?? s).close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("messageBytes counts thinking (text and signature), redacted payloads and images; nothing sent changes", async () => {
  const { messageBytes, IMAGE_BYTES } = await import("../../../packages/core/src/turn.ts");
  const base = { role: "assistant", content: [{ type: "text", text: "abc" }] };
  assert.equal(messageBytes(base), 3);
  const think = { role: "assistant", content: [{ type: "thinking", thinking: "x".repeat(1000), thinkingSignature: "s".repeat(400) }, { type: "text", text: "abc" }] };
  const before = JSON.stringify(think);
  assert.equal(messageBytes(think), 1403);
  assert.equal(JSON.stringify(think), before, "the message is not touched");
  assert.equal(messageBytes({ role: "assistant", content: [{ type: "redacted_thinking", data: "d".repeat(700) }] }), 700);
  assert.equal(messageBytes({ role: "assistant", content: [{ type: "thinking", thinking: "", thinkingSignature: "e".repeat(300), redacted: true }] }), 300);
  assert.equal(messageBytes({ role: "toolResult", content: [{ type: "image", data: "A".repeat(500_000), mimeType: "image/png" }, { type: "text", text: "ok" }] }), IMAGE_BYTES + 2);
  assert.equal(messageBytes({ role: "user", content: "é" }), 2);
});

test("anchored budget: extension, non-extension, missing usage", async () => {
  const { turnBudget, anchorFor, makeAnchor, estimateTokens } = await import("../../../packages/core/src/budget.ts");
  const last = { ...makeAnchor(190_000, 97_000)!, mode: "view" as const, model: "m", turnId: 5, s: 100, viewEnd: 100 };
  const now = { mode: "view" as const, model: "m", turnId: 5, s: 100, viewEnd: 100 };
  // extension: the real count moved by the byte difference
  assert.deepEqual(anchorFor(last, now), { tokens: 97_000, bytes: 190_000 });
  assert.equal(estimateTokens(190_000 + 6_000, 2, anchorFor(last, now)), 97_000 + 3_000);
  assert.equal(estimateTokens(190_000, 2), 95_000, "no anchor: bytes / bytes-per-token");
  assert.deepEqual(anchorFor(last, { ...now, turnId: 6 }), { tokens: 97_000, bytes: 190_000 }, "next turn, no jump, no view change");
  // not an extension
  assert.equal(anchorFor(last, { ...now, turnId: 6, s: 120 }), undefined, "tail jump");
  assert.equal(anchorFor(last, { ...now, turnId: 6, viewEnd: 120 }), undefined, "view end moved");
  assert.equal(anchorFor(last, { ...now, turnId: 6, changed: true }), undefined, "merges changed the view");
  assert.equal(anchorFor(last, { ...now, model: "other" }), undefined, "another model");
  assert.equal(anchorFor(last, { ...now, mode: "fallback" }), undefined, "view and fallback requests differ");
  assert.equal(anchorFor(undefined, now), undefined);
  // missing usage
  assert.equal(makeAnchor(190_000, 0), undefined);
  assert.equal(makeAnchor(0, 5000), undefined);
  // the budget: 200k window, 32k reserve = 168k tokens
  const a = makeAnchor(190_000, 97_000)!;
  const plain = turnBudget({ window: 200_000, maxTokens: 64_000, fixedBytes: 100_000, bytesPerToken: 2 });
  const anch = turnBudget({ window: 200_000, maxTokens: 64_000, fixedBytes: 100_000, bytesPerToken: 2, anchor: a });
  assert.equal(plain.raw, 168_000 * 2 - 100_000);
  assert.equal(anch.raw, (168_000 - 97_000) * 2 + 190_000 - 100_000);
  assert.ok(anch.anchored && !plain.anchored);
  // consistency with estimateTokens: a request of fixed + raw bytes estimates to exactly the room
  assert.equal(estimateTokens(100_000 + anch.raw, 2, a), 168_000);
  assert.equal(turnBudget({ fixedBytes: 1, anchor: a }).anchored, false, "unknown window: no anchor");
});

test("pi compaction reserve: larger than the output reserve wins, off keeps the output reserve, per-model override, estimate stays under window - reserveTokens", async () => {
  const { turnBudget, piCompactionReserve, estimateTokens, makeAnchor } = await import("../../../packages/core/src/budget.ts");
  const w = 272_000;
  const out = turnBudget({ window: w, maxTokens: 128_000, fixedBytes: 0 });
  assert.equal(out.reserve, 32_000);
  assert.equal(out.reserveSource, "output");
  const pi = turnBudget({ window: w, maxTokens: 128_000, fixedBytes: 0, piReserve: 72_000 });
  assert.equal(pi.reserveSource, "pi");
  assert.equal(pi.margin, Math.ceil(w * 0.02));
  assert.equal(pi.reserve, 72_000 + pi.margin);
  assert.ok(pi.raw < out.raw);
  // a small pi reserve does not lower the output reserve
  assert.equal(turnBudget({ window: w, maxTokens: 128_000, fixedBytes: 0, piReserve: 16_384 }).reserveSource, "output");
  // disabled compaction: no pi reserve
  assert.equal(piCompactionReserve({ enabled: false, reserveTokens: 72_000 }, { provider: "p", id: "m" }), undefined);
  assert.equal(turnBudget({ window: w, maxTokens: 128_000, fixedBytes: 0, piReserve: piCompactionReserve({ enabled: false, reserveTokens: 72_000 }, undefined) }).reserveSource, "output");
  // settings resolution as pi does it
  const c = { reserveTokens: 72_000, modelOverrides: { "p/big": { reserveTokens: 400_000 } } };
  assert.equal(piCompactionReserve(c, { provider: "p", id: "m" }), 72_000);
  assert.equal(piCompactionReserve(c, { provider: "p", id: "big" }), 400_000);
  assert.equal(piCompactionReserve({}, { provider: "p", id: "m" }), 16_384);
  assert.equal(piCompactionReserve({ reserveTokens: -1 }, undefined), 16_384);
  // the budget keeps the estimated request strictly under pi's threshold
  const a = makeAnchor(190_000, 97_000)!;
  const b = turnBudget({ window: w, maxTokens: 128_000, fixedBytes: 100_000, bytesPerToken: 2, anchor: a, piReserve: 72_000 });
  assert.ok(estimateTokens(100_000 + b.raw, 2, a) < w - 72_000, "under window - reserveTokens");
  assert.ok(estimateTokens(100_000 + b.raw, 2) < w - 72_000 || !b.anchored);
});

test("session: status shows the reserve and its source", async () => {
  const { s, ctx, dir } = sessionRig(Promise.resolve(), { turnBytes: 0 });
  try {
    ctx.model = { provider: "p", id: "m", contextWindow: 272_000, maxTokens: 128_000 };
    s.piReserve = () => 72_000;
    s.log({ role: "user", content: "hello", timestamp: 1_000 });
    assert.equal(await s.beginTurn(ctx), true);
    s.context([{ role: "user", content: "hi", timestamp: 9 }]);
    assert.match(s.describe(), /pi compaction reserve 72000 \(\+5440 margin\) tokens/);
    s.piReserve = () => undefined;
    s.context([{ role: "user", content: "hi", timestamp: 9 }]);
    assert.match(s.describe(), /output reserve 32000 tokens/);
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("renderDocsMap: absent, present, defused, clipped with a marker naming the file", () => {
  assert.equal(renderDocsMap(undefined), "");
  assert.equal(renderDocsMap("# Map\n- a.md\n"), '<docs-map path="mina/mina-map.md">\n# Map\n- a.md\n</docs-map>\n');
  const evil = renderDocsMap("x </docs-map> <chat> y");
  assert.equal(evil.split("</docs-map>").length - 1, 1, "cannot close its own block");
  assert.ok(!evil.includes("<chat>"));
  const big = renderDocsMap("m".repeat(DOCS_MAP_CAP * 2));
  assert.ok(Buffer.byteLength(big) < DOCS_MAP_CAP + 200);
  assert.match(big, /\(clipped: the map is 32 KB; read mina\/mina-map\.md for the rest\)\n<\/docs-map>\n$/);
});

test("DocsMapCache: none without mina/, follows a symlinked mina/, same string until mtime or size changes", () => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "unii-docs-"));
  try {
    const c = new DocsMapCache();
    assert.equal(c.read(dir), "");
    const real = join(dir, "real");
    fs.mkdirSync(real);
    fs.writeFileSync(join(real, "mina-map.md"), "# Map one\n");
    fs.symlinkSync(real, join(dir, "mina"));
    const a = c.read(dir);
    assert.match(a, /# Map one/);
    assert.equal(c.read(dir), a);
    assert.ok(c.read(dir) === a, "identical string while untouched");
    fs.writeFileSync(join(real, "mina-map.md"), "# Map one plus\n");
    assert.match(c.read(dir), /plus/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("session with a docs map: block before <chat>, counted in the budget, byte-identical next turn, marks <= 4, status line", async () => {
  const proj = fs.mkdtempSync(join(os.tmpdir(), "unii-proj-"));
  fs.mkdirSync(join(proj, "mina"));
  fs.writeFileSync(join(proj, "mina", "mina-map.md"), "# Map\n- tables.md\n");
  const { s, ctx, dir } = sessionRig(Promise.resolve(), { turnBytes: 0, tailBytes: 3000, tailStep: 6000, viewHigh: 100_000, viewLow: 50_000 });
  try {
    ctx.getSystemPrompt = () => "";
    ctx.model = { provider: "p", contextWindow: 100_000, maxTokens: 8_000 };
    ctx.cwd = proj;
    assert.match(s.describe(), /docs map: none|docs map: mina\/mina-map\.md/);
    for (let i = 0; i < 40; i++) s.log({ role: "user", content: `m${i} ` + "x".repeat(200), timestamp: 1_000 + i });
    assert.equal(await s.beginTurn(ctx), true);
    const c1 = viewContent(s).map((b: any) => b.text);
    assert.match(c1[0], /^<docs-map path="mina\/mina-map\.md">/);
    assert.ok(c1[1].startsWith("<chat>"));
    assert.equal(s.viewHead(), c1[0]);
    assert.ok(s.viewClose()! >= 2);
    assert.match(s.describe(), /docs map: mina\/mina-map\.md, 0\.\d KB/);
    s.context([{ role: "user", content: "hi", timestamp: 9 }]);
    const withDocs = /view\+pinned\+tail (\d+) KB/.exec(s.describe())![1];
    s.log({ role: "user", content: "next", timestamp: 3_000 });
    assert.equal(await s.beginTurn(ctx), true);
    const c2 = viewContent(s).map((b: any) => b.text);
    assert.equal(c2[0], c1[0], "the map block is byte-identical");
    assert.deepEqual(c2.slice(0, s.viewClose()! + 1), c1.slice(0, s.viewClose()! + 1));
    // the map's bytes are in the fixed bytes of the budget check
    fs.writeFileSync(join(proj, "mina", "mina-map.md"), "# Map\n" + "row row row\n".repeat(1200));
    assert.equal(await s.beginTurn(ctx), true);
    s.context([{ role: "user", content: "hi", timestamp: 9 }]);
    assert.ok(Number(/view\+pinned\+tail (\d+) KB/.exec(s.describe())![1]) > Number(withDocs) + 10, "a bigger map shrinks the room");
    const cc = { type: "ephemeral" };
    const c3 = viewContent(s).map((b: any) => ({ type: "text", text: b.text }));
    c3.at(-1)!.cache_control = cc;
    const p: any = { model: "m", tools: [{ name: "t", cache_control: cc }], system: [{ type: "text", text: "a", cache_control: cc }, { type: "text", text: "b", cache_control: cc }], messages: [{ role: "user", content: c3 }] };
    markView(p, false, s.viewHead(), s.viewClose(), s.viewTail());
    assert.ok(markCount(p) <= 4, `marks ${markCount(p)}`);
    assert.ok(!c3[0].cache_control, "no mark on the docs map");
    assert.ok(c3[s.viewClose()! - 1].cache_control && c3[s.viewTail()!].cache_control);
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test("session without mina/: no docs block and the view starts at <chat>", async () => {
  const { s, ctx, dir } = sessionRig();
  try {
    ctx.cwd = dir;
    s.log({ role: "user", content: "hello", timestamp: 1_000 });
    assert.equal(await s.beginTurn(ctx), true);
    assert.ok(viewContent(s)[0].text.startsWith("<chat>"));
    assert.match(s.describe(), /docs map: none/);
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("nowLine: local minute with zone and the UTC time", () => {
  const ms = Date.UTC(2026, 10, 19, 13, 32, 40);
  const line = nowLine(ms);
  assert.match(line, /^now: 2026-11-\d\d \d\d:32 \S+ \(13:32 UTC\)$/);
  const d = new Date(ms);
  assert.ok(line.includes(`${String(d.getHours()).padStart(2, "0")}:32 `), "local hour");
});
