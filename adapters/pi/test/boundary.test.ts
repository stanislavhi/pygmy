// Run: node --experimental-strip-types --test test/*.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { chooseTail, clipTail, fitTail, renderTail, tailMinSize, TAIL_WRAP, TAIL_CLIP } from "../../../packages/core/src/tail.ts";
import { autoClip, bytes, leafText } from "../../../packages/core/src/nodes.ts";
import { Tree } from "../../../packages/core/src/tree.ts";
import { View, validViewState } from "../../../packages/core/src/view.ts";
import { capTurn, messageBytes, newCapState, sliceTurn } from "../../../packages/core/src/turn.ts";
import { activeBranch, branchFor, dryRunLines, encodeCwd, fmtMinute, markerText, orderSessions, suggestsRepo, worktreeName, parseWorktrees, readBranch, selectSessions, type Candidate } from "../src/history.ts";
import { Store } from "../../../packages/core/src/io/store.ts";
import { slugOf } from "../../../packages/core/src/io/repo.ts";
import { markView } from "../../../packages/core/src/io/cache.ts";
import { freshBash, toLogItems } from "../../../packages/core/src/io/logger.ts";
import { Compactor } from "../../../packages/core/src/io/compactor.ts";
import { pickCompactorModel } from "../src/model.ts";

const tmp = () => fs.mkdtempSync(join(os.tmpdir(), "pygmy-test-"));
let seed = 11;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;

// ---- tail -------------------------------------------------------------------------------------------------

test("tail limit holds for all kinds; coverage stays exact after clipping", () => {
  const kinds = ["user", "pygmy", "tool", "echo", "work", "note"];
  for (let round = 0; round < 200; round++) {
    const total = 1 + Math.floor(rnd() * 60);
    const msgs = Array.from({ length: total }, (_, i) => {
      const kind = kinds[Math.floor(rnd() * kinds.length)];
      const size = rnd() < 0.4 ? Math.floor(rnd() * 40000) : Math.floor(rnd() * 600);
      return { id: i, kind, text: ("é" + "x").repeat(Math.ceil(size / 3)).slice(0, size) };
    });
    const budget = 8000 + Math.floor(rnd() * 70000);
    const viewEnd = Math.floor(rnd() * total * 0.5);
    const prev = Math.floor(rnd() * total);
    const s = chooseTail({ total, prevTurnStart: prev, viewEnd, budget, minSize: (i) => tailMinSize(i, msgs[i].kind, bytes(msgs[i].text)) });
    assert.ok(s >= viewEnd && s <= total, "tail starts at or after the view end");
    const items = fitTail(msgs.slice(s), budget);
    assert.equal(items.length, total - s, "tail holds every message from s");
    assert.ok(bytes(renderTail(items)) <= budget, `round ${round}: tail ${bytes(renderTail(items))} > ${budget}`);
    // exact coverage: view [0,s) and tail [s,total)
    const seen = new Array<number>(total).fill(0);
    for (let i = 0; i < s; i++) seen[i]++;
    for (const it of items) seen[it.id]++;
    assert.ok(seen.every((c) => c === 1));
    // clipped messages carry the zoom marker; within a kind the oldest are clipped first
    const unclippedLong = new Set<string>();
    for (const it of items) {
      const orig = msgs[it.id].text;
      const clipped = it.text !== orig;
      if (clipped) {
        assert.ok(new RegExp(`\\(clipped: \\d+ lines?, [\\d.]+ KB cut; zoom ${it.id} 1 \\(pages\\) for full\\)`).test(it.text));
        assert.ok(!unclippedLong.has(it.kind), "a newer long message of a kind is clipped only after all older ones");
      } else if (bytes(orig) > TAIL_CLIP + 90) unclippedLong.add(it.kind);
    }
  }
});

test("tail: a huge previous turn of any kind is pushed to the view side", () => {
  const sizes = Array.from({ length: 100 }, () => 5000);
  const s = chooseTail({ total: 100, prevTurnStart: 0, viewEnd: 0, budget: 64 * 1024, minSize: (i) => tailMinSize(i, "pygmy", sizes[i]) });
  assert.ok(s > 0 && s < 100);
  const items = fitTail(Array.from({ length: 100 - s }, (_, k) => ({ id: s + k, kind: "pygmy", text: "y".repeat(5000) })), 64 * 1024);
  assert.ok(bytes(renderTail(items)) <= 64 * 1024);
  assert.ok(TAIL_WRAP > 0);
});

// ---- nodes / compactor ------------------------------------------------------------------------------------

function fakeStore(msgs: { kind: string; text: string }[]) {
  const written: any[] = [];
  return {
    written,
    readMessage: (i: number) => (msgs[i] ? { i, kind: msgs[i].kind, text: msgs[i].text, size: bytes(msgs[i].text), date: "" } : undefined),
    appendNode: (r: any) => void written.push(r),
  };
}
const reply = (content: any[]) => ({ role: "assistant", content, stopReason: "stop" }) as any;

function rig(msgs: { kind: string; text: string }[], llm: any) {
  const tree = new Tree();
  for (let i = 0; i < msgs.length; i++) tree.addMessage();
  const store = fakeStore(msgs);
  const c = new Compactor({ tree, store: store as any, cv: new View(32000, 16000), llm, saveCv: () => {}, onChange: () => {} });
  return { tree, store, c };
}
const settle = () => new Promise((r) => setTimeout(r, 30));

test("short leaf keeps its kind; two short lines merge as 'kind: a\\nkind: b'; 512 check on the final string", async () => {
  let calls = 0;
  const llm = async () => (calls++, reply([{ type: "text", text: "summary" }]));
  const { tree, c } = rig([{ kind: "user", text: "hi" }, { kind: "pygmy", text: "yo" }, { kind: "echo", text: "x".repeat(510) }, { kind: "echo", text: "x".repeat(504) }], llm);
  c.pump();
  await settle();
  assert.equal(tree.get(0, 0)!.text, "user: hi");
  assert.equal(tree.get(0, 1)!.text, "pygmy: yo");
  assert.equal(tree.get(1, 0)!.text, "user: hi\npygmy: yo");
  assert.equal(calls >= 1, true, "510 bytes + 'echo: ' goes over 512 and is summarised");
  assert.equal(tree.get(0, 2)!.text, "summary");
  assert.equal(tree.get(0, 3)!.text, "echo: " + "x".repeat(504), "exactly 510 bytes is kept word for word"); // 6 + 504 = 510 <= 512
  assert.equal(leafText("echo", "z"), "echo: z");
});

test("a leaf that fails 3 times (errors, empty, thinking-only) gets the auto-clipped fallback", async () => {
  const seq = [() => { throw new Error("boom"); }, () => reply([]), () => reply([{ type: "thinking", thinking: "hm" }])];
  let n = 0;
  const llm = async () => seq[n++ % 3]();
  const long = "é".repeat(900);
  const { tree, c } = rig([{ kind: "user", text: long }], llm);
  c.pump();
  await settle();
  const node = tree.get(0, 0)!;
  assert.ok(node, "node built");
  assert.ok(node.text.startsWith("user: é") && node.text.endsWith(" (auto-clipped)"));
  assert.ok(bytes(node.text) <= 512);
  assert.equal(n, 3);
  assert.equal(autoClip("user", "short"), "user: short (auto-clipped)");
});

test("compactor: no write after stop(), and waitLeaves returns early when only parked leaves remain", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const llm = async () => (await gate, reply([{ type: "text", text: "late" }]));
  const { tree, store, c } = rig([{ kind: "user", text: "u".repeat(900) }], llm);
  c.pump();
  c.stop();
  release();
  await settle();
  assert.equal(store.written.length, 0);
  assert.equal(tree.isBuilt(0, 0), false);

  const fail = async () => { throw new Error("down"); };
  const r2 = rig([{ kind: "user", text: "u".repeat(900) }], fail);
  // a failing model: after 3 fails the fallback node is built, so nothing stays parked
  const t0 = Date.now();
  assert.equal(await r2.c.waitLeaves(1, 20000), true);
  assert.ok(Date.now() - t0 < 2000);
  // parked + idle: a merge-less stuck state returns false at once
  const t = new Tree();
  t.addMessage();
  const job = t.nextJobs(1)[0];
  t.start(job);
  t.fail(job);
  assert.equal(t.stuckBefore(1), true);
  const r3 = rig([{ kind: "user", text: "u" }], async () => reply([]));
  r3.tree.start({ kind: "leaf", i: 0 });
  r3.tree.fail({ kind: "leaf", i: 0 });
  const t1 = Date.now();
  // waitLeaves unparks, retries (fallback is not needed for a short leaf: it is built at once)
  assert.equal(await r3.c.waitLeaves(1, 20000), true);
  assert.ok(Date.now() - t1 < 2000);
});

// ---- tree -------------------------------------------------------------------------------------------------

test("markBuilt is idempotent and always clears the leaf from unbuilt", () => {
  const t = new Tree();
  t.addMessage();
  t.addMessage();
  const n = { text: "a", size: 1 };
  assert.equal(t.markBuilt(0, 0, n), true);
  assert.equal(t.markBuilt(0, 0, n), false);
  assert.equal(t.pendingLeaves(), 1);
  // node exists in restored tree but the leaf is still queued: marking cleans the queue
  const r = Tree.restore(2, [{ l: 0, i: 0, text: "a", size: 1 }]);
  assert.equal(r.pendingLeaves(), 1);
  const t2 = new Tree();
  t2.addMessage();
  t2.nodes.set("0:0", n);
  assert.equal(t2.pendingLeaves(), 1);
  assert.equal(t2.markBuilt(0, 0, n), false);
  assert.equal(t2.pendingLeaves(), 0);
  t.markBuilt(0, 1, n);
  t.markBuilt(0, 1, n);
  assert.equal(t.pendingMerges(), 1);
});

// ---- store ------------------------------------------------------------------------------------------------

test("torn last line is cut on load; later appends stay parseable; corrupt middle line is a clear error", () => {
  const dir = tmp();
  const a = new Store(dir);
  a.appendMessage("user", "one");
  a.appendMessage("pygmy", "two");
  const file = join(dir, "main", fs.readdirSync(join(dir, "main"))[0]);
  fs.appendFileSync(file, '{"i":2,"kind":"us'); // crash mid-write
  const b = new Store(dir);
  assert.equal(b.loadMessages(), 2);
  assert.ok(b.notices.some((n) => n.includes("torn")));
  b.appendMessage("user", "three");
  const c = new Store(dir);
  assert.equal(c.loadMessages(), 3);
  assert.equal(c.readMessage(2)!.text, "three");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(join(dir, "main")).mode & 0o777, 0o700);
  const text = fs.readFileSync(file, "utf8").split("\n");
  text[0] = "{broken";
  fs.writeFileSync(file, text.join("\n"));
  assert.throws(() => new Store(dir).loadMessages(), /corrupt log .* line 1/);
});

test("lock: atomic with content, refuses a second in-process instance, takes over a dead pid", () => {
  const dir = tmp();
  const a = new Store(dir);
  assert.equal(a.acquire(), "ok");
  assert.equal(fs.readFileSync(join(dir, "lock"), "utf8"), String(process.pid));
  assert.equal(a.acquire(), "ok", "the holder may ask again");
  const b = new Store(dir);
  assert.equal(b.acquire(), process.pid, "a second instance in this process is busy");
  assert.equal(b.held, false);
  a.release();
  assert.equal(fs.existsSync(join(dir, "lock")), false);
  // dead pid
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  fs.writeFileSync(join(dir, "lock"), dead.stdout);
  const c = new Store(dir);
  assert.equal(c.acquire(), "ok");
  assert.equal(fs.readFileSync(join(dir, "lock"), "utf8"), String(process.pid));
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith("lock.")), [], "no temp or stale files left");
  c.release();
  // garbage content counts as stale; a live foreign pid (parent) is busy
  fs.writeFileSync(join(dir, "lock"), "");
  assert.equal(new Store(dir).acquire(), "ok");
  fs.writeFileSync(join(dir, "lock"), String(process.ppid));
  assert.equal(new Store(dir).acquire(), process.ppid);
});

// ---- repo -------------------------------------------------------------------------------------------------

test("slug is readable and injective for keys that used to collide", () => {
  const keys = ["/a/b-c", "/a-b/c", "/a/b/c", "/a/b_c", "/x/repo", "/y/repo", "/"];
  const slugs = keys.map(slugOf);
  assert.equal(new Set(slugs).size, keys.length);
  assert.ok(slugOf("/x/my repo").startsWith("my_repo-"));
  assert.match(slugOf("/x/repo"), /^repo-[0-9a-f]{12}$/);
});

// ---- capTurn / sliceTurn ----------------------------------------------------------------------------------

const user = (text: string, timestamp = 1) => ({ role: "user", content: [{ type: "text", text }], timestamp });
const call = (id: string, ts: number, args: any = {}, text = "") => ({
  role: "assistant",
  content: [...(text ? [{ type: "text", text }] : []), { type: "toolCall", id, name: "bash", arguments: args }],
  timestamp: ts,
});
const res = (id: string, text: string, ts: number) => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text }], timestamp: ts });

test("capTurn measures UTF-8 bytes of the content sent, not JSON", () => {
  assert.equal(messageBytes(user("é€😀")), 2 + 3 + 4);
  assert.equal(messageBytes(res("x", "ab", 1)), 2);
  assert.equal(messageBytes(call("c", 1, { a: "é" })), bytes("bash") + bytes('{"a":"é"}'));
});

test("capTurn: results replaced oldest first, monotonic, last 2 results and the user message kept", () => {
  const nodes = new Map<string, { id: number; text: string }>();
  const msgs: any[] = [user("go")];
  for (let k = 0; k < 6; k++) {
    msgs.push(call(`c${k}`, 10 + k * 2));
    msgs.push(res(`c${k}`, "R".repeat(1000), 11 + k * 2));
    nodes.set(`c${k}`, { id: 100 + k, text: "short" });
  }
  const st = newCapState();
  const zoom = (id: string) => nodes.get(id);
  const out1 = capTurn(msgs, 3500, st, zoom);
  const replaced1 = out1.filter((m) => m.role === "toolResult" && m.content[0].text.startsWith("short")).map((m) => m.toolCallId);
  assert.ok(replaced1.length >= 3);
  assert.deepEqual(replaced1, ["c0", "c1", "c2", "c3"].slice(0, replaced1.length), "oldest first");
  const lastTwo = out1.filter((m) => m.role === "toolResult").slice(-2);
  assert.ok(lastTwo.every((m) => m.content[0].text.length === 1000));
  assert.equal(out1[0], msgs[0]);
  // a later, larger cap would not need replacement, but the decision stays
  const out2 = capTurn(msgs, 10_000_000, st, zoom);
  assert.deepEqual(out2.filter((m) => m.role === "toolResult" && m.content[0].text.startsWith("short")).map((m) => m.toolCallId), replaced1);
  // and it grows only
  const more = [...msgs, call("c6", 30), res("c6", "R".repeat(1000), 31)];
  nodes.set("c6", { id: 106, text: "short" });
  const out3 = capTurn(more, 3500, st, zoom);
  const r3 = out3.filter((m) => m.role === "toolResult" && m.content[0].text.startsWith("short")).map((m) => m.toolCallId);
  for (const id of replaced1) assert.ok(r3.includes(id));
  assert.ok(replaced1.every((id) => out3.find((m) => m.toolCallId === id).content[0].text.includes(" (zoom 10")));
});

test("capTurn: a user paste larger than the budget is logged whole and sent as its head plus a zoom pointer", () => {
  const paste = "line of a huge paste\n".repeat(10000); // ~210 KB
  const logged = toLogItems(user(paste));
  assert.equal(logged.map((x) => x.text).join(""), paste, "the log keeps every byte");
  assert.ok(logged.length > 1);
  const msgs: any[] = [user(paste), call("c0", 2), res("c0", "r0", 3)];
  const st = newCapState();
  const ids = (m: any) => (m === msgs[0] ? { first: 500, last: 500 + logged.length - 1 } : undefined);
  const out = capTurn(msgs, 64 * 1024, st, () => undefined, ids);
  assert.ok(out.reduce((a, m) => a + messageBytes(m), 0) <= 64 * 1024, "fits the budget");
  const sent = out[0].content[0].text;
  assert.ok(sent.startsWith("line of a huge paste\n"), "head first");
  assert.match(sent, new RegExp(`\\(clipped: \\d+ lines, \\d+ KB cut; zoom 500 1 to ${500 + logged.length - 1} 1 \\(pages\\) for full\\)`));
  assert.equal(out[2], msgs[2], "last results whole");
  assert.equal(capTurn(msgs, 10_000_000, st, () => undefined, ids)[0].content[0].text, sent, "monotonic");
  assert.equal(msgs[0].content[0].text, paste, "input not mutated");
  // a user message that fits is never touched
  const small = [user("short"), call("c0", 2), res("c0", "r0", 3)];
  assert.equal(capTurn(small, 64 * 1024, newCapState(), () => undefined, () => ({ first: 1, last: 1 }))[0], small[0]);
});

test("capTurn: still over the cap clips older assistant text and tool-call inputs, not the user message or last results", () => {
  const big = "A".repeat(20000);
  const msgs: any[] = [user("U".repeat(5000)), call("c0", 2, { cmd: big }, big), res("c0", "r0", 3), call("c1", 4, {}, "last words"), res("c1", "r1", 5)];
  const st = newCapState();
  const out = capTurn(msgs, 8000, st, () => undefined);
  assert.equal(out[0], msgs[0]);
  assert.ok(messageBytes(out[1]) < 4000);
  assert.equal(out[1].content[0].text.includes("(clipped)"), true);
  assert.equal(out[1].content[1].type, "toolCall");
  assert.equal(out[3], msgs[3], "last assistant message stays whole");
  assert.equal(out[4], msgs[4]);
  assert.equal(capTurn(msgs, 10_000_000, st, () => undefined)[1].content[0].text.includes("(clipped)"), true, "monotonic");
  assert.equal(msgs[1].content[0].text, big, "input not mutated");
});

test("sliceTurn: stays correct after pi compacts mid-turn", () => {
  const start: any = {};
  const before = [user("old", 1), { role: "assistant", content: [], timestamp: 2 }, user("now", 5), call("c", 6), res("c", "x", 7)];
  assert.equal(sliceTurn(before, start), 2);
  assert.equal(start.ts, 5);
  assert.equal(sliceTurn([...before, call("d", 8)], start), 2);
  // pi compacted and kept only the tail; the user message is gone, a summary leads
  const after = [{ role: "compactionSummary", summary: "s", timestamp: 9 }, call("c", 6), res("c", "x", 7), call("d", 8)];
  assert.equal(sliceTurn(after, start), 0);
  // pi compacted but kept the user message
  const kept = [{ role: "compactionSummary", summary: "s", timestamp: 9 }, user("now", 5), call("c", 6)];
  assert.equal(sliceTurn(kept, start), 1);
});

test("validViewState: contiguous cover of 0..end-1 only", () => {
  assert.equal(validViewState({ lines: [[1, 0], [0, 2]], end: 3, draining: false }, 3), true);
  assert.equal(validViewState({ lines: [[1, 0], [0, 3]], end: 3, draining: false }, 3), false);
  assert.equal(validViewState({ lines: [], end: 0, draining: false }, 0), true);
  assert.equal(validViewState({ lines: [[0, 0]], end: 1 }, 0), false);
  assert.equal(validViewState(undefined, 0), false);
});

// ---- logger -----------------------------------------------------------------------------------------------

test("logger: !cmd results and custom messages are logged; !!cmd is not", () => {
  const bash = { role: "bashExecution", command: "echo hi", output: "hi\n", exitCode: 0, cancelled: false, truncated: false, timestamp: 1 };
  assert.deepEqual(toLogItems(bash), [{ kind: "echo", text: "!echo hi\nhi\n" }]);
  assert.equal(toLogItems({ ...bash, excludeFromContext: true }).length, 0);
  assert.match(toLogItems({ ...bash, exitCode: 2, output: "x".repeat(50000) })[0].text, /exit code 2|x/);
  assert.ok(toLogItems({ ...bash, output: "x".repeat(50000) })[0].text.length <= 30000);
  assert.deepEqual(toLogItems({ role: "custom", customType: "mcp", content: "hello", display: true, timestamp: 1 }), [{ kind: "note", text: "[mcp] hello" }]);
});

test("logger: zoom and date results log as pointers, other tool results whole", () => {
  const res = (toolName: string, text: string, details?: any, isError = false) =>
    ({ role: "toolResult", toolCallId: "c1", toolName, content: [{ type: "text", text }], details, isError, timestamp: 1 });
  const old = "message 192 (pygmy): the table is credit_ar_old";
  assert.deepEqual(toLogItems(res("zoom", old, { id: 192, n: 16 })), [{ kind: "echo", text: "zoomed 192+16", toolCallId: "c1" }]);
  assert.deepEqual(toLogItems(res("zoom", old, { id: 122, n: 1, page: 2 })), [{ kind: "echo", text: "zoomed 122+1 page 2", toolCallId: "c1" }]);
  assert.deepEqual(toLogItems(res("date", "2026-10-09T10:00:00Z", { id: 9627 })), [{ kind: "echo", text: "date 9627", toolCallId: "c1" }]);
  assert.deepEqual(toLogItems(res("zoom", "zoom(3, 2): beyond the chat", undefined, true)), [{ kind: "echo", text: "zoom failed", toolCallId: "c1" }]);
  assert.deepEqual(toLogItems(res("bash", old)), [{ kind: "echo", text: old, toolCallId: "c1" }]);
});

test("freshBash: only newer !cmd results from the transcript, each once", () => {
  const b = (ts: number) => ({ type: "message", message: { role: "bashExecution", command: "c", output: "", timestamp: ts } });
  const entries = [b(5), { type: "message", message: { role: "user", timestamp: 6 } }, b(7)];
  assert.deepEqual(freshBash(entries, 0).map((m) => m.timestamp), [5, 7]);
  assert.deepEqual(freshBash(entries, 5).map((m) => m.timestamp), [7]);
  assert.deepEqual(freshBash(entries, 7), []);
});

// ---- cache marks ------------------------------------------------------------------------------------------

const cc = () => ({ type: "ephemeral" });
const markCount = (p: any) =>
  [...(p.tools ?? []), ...(p.system ?? []), ...p.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))].filter((b: any) => b.cache_control).length;

test("markView: at most 4 marks, marks the last whole view block, keeps the OAuth case valid", () => {
  const mk = () => ({
    model: "claude",
    tools: [{ name: "t", cache_control: cc() }],
    system: [{ type: "text", text: "id", cache_control: cc() }, { type: "text", text: "sys", cache_control: cc() }], // OAuth: two marks
    messages: [
      { role: "user", content: [{ type: "text", text: "<chat>\na\n" }, { type: "text", text: "b\n" }, { type: "text", text: "c\n" }, { type: "text", text: "</chat>" }, { type: "text", text: "<recent>" }] },
      { role: "user", content: [{ type: "text", text: "question", cache_control: cc() }] },
    ],
  });
  const p = markView(mk());
  assert.ok(markCount(p) <= 4);
  assert.ok(p.messages[0].content[2].cache_control, "last whole view block marked");
  assert.ok(p.messages[1].content[0].cache_control, "last message mark kept");
  assert.equal(markCount(markView(p)), markCount(p), "idempotent");
  const few = mk();
  few.system.pop();
  few.tools = [];
  assert.equal(markCount(markView(few)), 3, "no drops below 4");
});

test("markView: non-Anthropic or unmarked payloads are untouched", () => {
  const openai = { model: "gpt", messages: [{ role: "user", content: "hi" }] };
  const copy = JSON.parse(JSON.stringify(openai));
  assert.deepEqual(markView(openai), copy);
  const noCache = { model: "claude", messages: [{ role: "user", content: [{ type: "text", text: "<chat>\n</chat>" }] }] };
  const c2 = JSON.parse(JSON.stringify(noCache));
  assert.deepEqual(markView(noCache), c2);
  const responses = { model: "x", input: [{ role: "user", content: [{ type: "input_text", text: "<chat>\n</chat>" }] }] };
  const c3 = JSON.parse(JSON.stringify(responses));
  assert.deepEqual(markView(responses), c3);
});

// ---- model choice -----------------------------------------------------------------------------------------

test("compactor model: default only on the session's provider; else explicit or inert", () => {
  const has = (p: string, id: string) => p === "anthropic" && id === "claude-haiku-5-5";
  assert.deepEqual(pickCompactorModel("", "anthropic", has), { spec: "anthropic/claude-haiku-5-5", explicit: false });
  assert.ok("error" in pickCompactorModel("", "openai", has));
  assert.ok("error" in pickCompactorModel("", undefined, has));
  assert.deepEqual(pickCompactorModel("openai/gpt-x", "anthropic", has), { spec: "openai/gpt-x", explicit: true });
});

// ---- runtime activation: history import ------------------------------------------------------------------------

import { selectImport } from "../../../packages/core/src/io/logger.ts";
const msgEntry = (ts: number, role: string, extra: any = {}) => ({ type: "message", id: String(ts), timestamp: new Date(ts).toISOString(), message: { role, timestamp: ts, content: [{ type: "text", text: `m${ts}` }], ...extra } });

test("selectImport keeps branch order and skips summaries and non-conversation entries", () => {
  const entries = [
    msgEntry(10, "user"),
    { type: "compaction", id: "c", timestamp: new Date(15).toISOString(), summary: "s" },
    { type: "branch_summary", id: "b", timestamp: new Date(16).toISOString(), summary: "s" },
    { type: "thinking_level_change", id: "t", timestamp: new Date(17).toISOString() },
    msgEntry(20, "assistant"),
    { type: "message", id: "x", timestamp: new Date(21).toISOString(), message: { role: "compactionSummary", timestamp: 21, summary: "s" } },
    msgEntry(30, "bashExecution", { command: "ls", output: "a" }),
    { type: "custom_message", id: "cm", customType: "note", content: "hi", display: true, timestamp: new Date(40).toISOString() },
  ];
  const got = selectImport(entries, 0);
  assert.deepEqual(got.map((g) => g.ts), [10, 20, 30, 40]);
  assert.equal(got[3].message.role, "custom");
  assert.deepEqual(toLogItems(got[3].message), [{ kind: "note", text: "[note] hi" }]);
});

test("selectImport is idempotent across on/off/on and has a mark per session", () => {
  const a = [msgEntry(10, "user"), msgEntry(20, "assistant")];
  const marks: Record<string, number> = {};
  const run = (sid: string, entries: any[]) => {
    const got = selectImport(entries, marks[sid] ?? 0);
    if (got.length) marks[sid] = Math.max(...got.map((g) => g.ts));
    return got.length;
  };
  assert.equal(run("s1", a), 2);
  assert.equal(run("s1", a), 0); // on again with nothing new
  const more = [...a, msgEntry(30, "user"), msgEntry(40, "assistant")]; // said while pygmy was off
  assert.equal(run("s1", more), 2);
  assert.equal(run("s2", a), 2); // another pi session has its own mark
  assert.equal(run("s1", more), 0);
});

// ---- import-all -------------------------------------------------------------------------------------------

const cand = (file: string, cwd: string | undefined, dirName: string, ts: number): Candidate => ({ id: file, file, cwd, dirName, ts });

test("import-all: sessions are chosen by repo key; deleted worktrees map via worktree list or encoded dir", () => {
  const key = "/r/app";
  const wts = ["/r/app", "/r/wt/feature", "/r/wt/gone"];
  const live = new Set(["/r/app", "/r/app/sub", "/other"]);
  const keyOf = (p: string) => (p.startsWith("/other") ? "/other" : key);
  const cands = [
    cand("a", "/r/app", encodeCwd("/r/app"), 3),
    cand("b", "/r/app/sub", encodeCwd("/r/app/sub"), 1),
    cand("c", "/other", encodeCwd("/other"), 2),
    cand("d", "/r/wt/gone", encodeCwd("/r/wt/gone"), 4), // deleted, listed (prunable)
    cand("e", "/r/wt/gone/pkg", encodeCwd("/r/wt/gone/pkg"), 5), // deleted subdir of a listed worktree
    cand("f", undefined, encodeCwd("/r/wt/feature"), 6), // no cwd: matched by dir name
    cand("g", "/x/unknown", encodeCwd("/x/unknown"), 7), // deleted, unknown
  ];
  const r = selectSessions(cands, key, wts, (p) => live.has(p), keyOf);
  assert.deepEqual(r.chosen.map((c) => c.file), ["b", "a", "d", "e", "f"]);
  assert.deepEqual(r.skipped.map((s) => [s.file, s.reason]), [["c", "other-repo"], ["g", "unresolved"]]);
  assert.equal(encodeCwd("/Users/x/y"), "--Users-x-y--");
  assert.deepEqual(parseWorktrees("worktree /r/app\nHEAD abc\n\nworktree /r/wt/gone\nprunable gitdir file points to non-existent location\n"), ["/r/app", "/r/wt/gone"]);
});

test("import-all: only the active branch is taken, in root-to-leaf order", () => {
  const e = (id: string, parentId: string | null, ts: number) => ({ ...msgEntry(ts, "user"), id, parentId });
  const entries = [e("1", null, 10), e("2", "1", 20), e("3", "2", 30), e("4", "2", 40), e("5", "4", 50)]; // 3 is abandoned; leaf = last entry
  assert.deepEqual(activeBranch(entries).map((x) => x.id), ["1", "2", "4", "5"]);
  const legacy = [{ type: "message", message: { role: "user", timestamp: 1 } }, { type: "message", message: { role: "user", timestamp: 2 } }];
  assert.equal(activeBranch(legacy).length, 2);
});

test("import-all: readBranch streams a file and drops the abandoned branch, a torn line and the header", async () => {
  const dir = tmp();
  const f = join(dir, "s.jsonl");
  const e = (id: string, parentId: string | null, ts: number) => ({ ...msgEntry(ts, "user"), id, parentId });
  const rows = [{ type: "session", version: 3, id: "s", timestamp: new Date(1).toISOString(), cwd: "/x" }, e("a", null, 10), e("b", "a", 20), e("c", "a", 30), e("d", "c", 40)];
  fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join("\n") + '\n{"type":"mess');
  assert.deepEqual((await readBranch(f)).map((x) => x.id), ["a", "c", "d"]);
  fs.rmSync(dir, { recursive: true });
});

test("import-all: sessions are ordered by start time, file name breaks ties", () => {
  const xs = [{ ts: 5, file: "b" }, { ts: 1, file: "z" }, { ts: 5, file: "a" }];
  assert.deepEqual(orderSessions(xs).map((x) => x.file), ["z", "a", "b"]);
});

test("import-all: reset keeps original dates, marks make later selectImport empty, an unfinished reset refuses to open", () => {
  const dir = tmp();
  const store = new Store(dir);
  assert.equal(store.acquire(), "ok");
  store.appendMessage("user", "old");
  store.writeJson("view.json", { view: {}, curTurn: 0 });
  store.beginReset();
  assert.equal(store.loadMessages(), 0);
  assert.ok(!fs.existsSync(join(dir, "main")) && !fs.existsSync(join(dir, "view.json")));
  assert.ok(store.held, "the lock survives the reset");
  // two sessions, imported oldest first, each one contiguous
  const s1 = [msgEntry(1_000_000_000_000, "user"), msgEntry(1_000_000_001_000, "assistant")];
  const s2 = [msgEntry(1_100_000_000_000, "user")];
  const marks: Record<string, number> = {};
  const dates: string[] = [];
  for (const [id, entries] of [["s1", s1], ["s2", s2]] as const) {
    const picked = selectImport(entries as any[], 0);
    for (const p of picked) for (const it of toLogItems(p.message)) dates.push(store.appendMessage(it.kind, it.text, p.ts).date);
    marks[id] = Math.max(...picked.map((p) => p.ts));
  }
  assert.deepEqual(dates, [new Date(1_000_000_000_000).toISOString(), new Date(1_000_000_001_000).toISOString(), new Date(1_100_000_000_000).toISOString()]);
  assert.equal(store.readMessage(2)?.date, dates[2]);
  assert.equal(selectImport(s1 as any[], marks.s1).length, 0);
  assert.equal(selectImport(s2 as any[], marks.s2).length, 0);
  // crash before endReset: the next open is refused with a clear message
  assert.throws(() => new Store(dir).checkImportDone(), /did not finish/);
  store.endReset();
  new Store(dir).checkImportDone();
  store.release();
  fs.rmSync(dir, { recursive: true });
});

// ---- session markers, worktrees, dry run ------------------------------------------------------------------

const MAIN = "/Users/u/src/shop-api";
const WT = ["/Users/u/src/shop-api", "/Users/u/wt/shop-api/TICKET-1", "/Users/u/wt/shop-api/TICKET-1-ui"];

test("import-all: a session in a deleted worktree that git still lists belongs to the repo; others are unresolved", () => {
  const key = "/r/shop-api";
  const live = new Set(["/w/other/x"]);
  const cands = [
    cand("gone", "/w/shop-api/gone/pkg", "d", 1), // worktree deleted, still listed by git
    cand("other", "/w/other/x", "d", 2), // exists, another repo
    cand("lost", "/w/shop-api/lost", "d", 3), // gone and unknown to git
  ];
  const r = selectSessions(cands, key, [key, "/w/shop-api/gone"], (p) => live.has(p), () => "/r/other");
  assert.deepEqual(r.chosen.map((c) => c.file), ["gone"]);
  assert.deepEqual(r.skipped.map((s) => [s.file, s.reason]), [["other", "other-repo"], ["lost", "unresolved"]]);
});

test("markers: worktree name from git's worktree list (whole segments, innermost), branch fallback, text format", () => {
  assert.equal(worktreeName(MAIN, MAIN, WT), "main checkout");
  assert.equal(worktreeName(`${MAIN}/src`, MAIN, WT), "main checkout");
  assert.equal(worktreeName("/Users/u/wt/shop-api/TICKET-1", MAIN, WT), "TICKET-1");
  assert.equal(worktreeName("/Users/u/wt/shop-api/TICKET-1/pkg/x", MAIN, WT), "TICKET-1");
  assert.equal(worktreeName("/Users/u/wt/shop-api/TICKET-1-ui/pkg", MAIN, WT), "TICKET-1-ui");
  assert.equal(worktreeName("/elsewhere/wt", MAIN, WT), "wt");
  assert.equal(worktreeName("/elsewhere/wt", MAIN), "wt");
  assert.equal(worktreeName(undefined, MAIN, WT), "unknown");
  assert.equal(branchFor("F-2", "feat/x"), "feat/x");
  assert.equal(branchFor("F-2", undefined), "F-2");
  assert.equal(branchFor("main checkout", undefined), "unknown");
  const ts = new Date(2025, 0, 2, 3, 4, 5).getTime();
  assert.equal(fmtMinute(ts), "2025-01-02 03:04");
  assert.equal(markerText("F-2", "feat/x", ts), "session start: F-2, branch feat/x, 2025-01-02 03:04");
});

test("dry run: lists included sessions with their worktree names and related skips only", () => {
  const ts = new Date(2025, 0, 2, 3, 4).getTime();
  const sk = (cwd: string, reason: any) => ({ file: `/s/${cwd.length}.jsonl`, cwd, dirName: encodeCwd(cwd), reason });
  const skipped = [sk("/h/work/shop-api-ui/x", "other-repo"), sk("/unrelated/foo", "unresolved")];
  assert.ok(suggestsRepo(skipped[0], MAIN) && !suggestsRepo(skipped[1], MAIN));
  const out = dryRunLines([{ ts, cwd: MAIN, messages: 7 }, { ts, cwd: "/Users/u/wt/shop-api/TICKET-1/pkg", messages: 2 }], skipped, MAIN, WT);
  assert.match(out, /2025-01-02 03:04  main checkout  7 messages/);
  assert.match(out, /2025-01-02 03:04  TICKET-1  2 messages/);
  assert.match(out, /shop-api-ui\/x  \(other-repo\)/);
  assert.doesNotMatch(out, /unrelated/);
});

// ---- backlog guard, scheduling, rate limit, diagnostics ---------------------------------------------------

import { planView, totalNodes, MAX_UNBUILT_BEFORE_TAIL } from "../../../packages/core/src/backlog.ts";
import { backoffMs, isRateLimit } from "../../../packages/core/src/retry.ts";
import { nameOf, type Job } from "../../../packages/core/src/tree.ts";
import { otherLiveChats } from "../../../packages/core/src/io/store.ts";

const treeSize = (tree: Tree) => (l: number, i: number) => Buffer.byteLength(`${nameOf(l, i).id}+${nameOf(l, i).n}|`) + (tree.get(l, i)?.size ?? 30) + 1;

function leafTree(n: number, built: (i: number) => boolean, size = 260): Tree {
  const t = new Tree();
  for (let i = 0; i < n; i++) {
    t.addMessage();
    if (built(i)) t.markBuilt(0, i, { text: "x".repeat(size), size });
  }
  return t;
}
const parentOf = (t: Tree, j: Extract<Job, { kind: "merge" }>) => {
  const text = `${t.get(j.l - 1, 2 * j.i)!.text.slice(0, 200)}|${t.get(j.l - 1, 2 * j.i + 1)!.text.slice(0, 200)}`;
  return { text, size: Buffer.byteLength(text) };
};

test("planView: refuses a backlog, fits only when built parents bring the view under high, never mutates the input", () => {
  const n = 3000;
  const high = 128_000;
  // many unbuilt leaves: refused without simulation
  const t1 = leafTree(n, (i) => i % 2 === 0);
  const v1 = new View(high, 64_000);
  const p1 = planView({ view: v1, s: n, sizeOf: treeSize(t1), canMerge: (l, i) => t1.isBuilt(l, i), unbuiltBefore: t1.unbuiltBefore(n) });
  assert.deepEqual([p1.ok, !p1.ok && p1.reason], [false, "leaves"]);
  // all leaves built, no parents: 3000 x ~270 bytes > high
  const t2 = leafTree(n, () => true);
  const v2 = new View(high, 64_000);
  const p2 = planView({ view: v2, s: n, sizeOf: treeSize(t2), canMerge: (l, i) => t2.isBuilt(l, i), unbuiltBefore: 0 });
  assert.deepEqual([p2.ok, !p2.ok && p2.reason], [false, "size"]);
  assert.equal(v2.end, 0);
  assert.equal(v2.lines.length, 0);
  // with parents built bottom-up it fits
  for (let jobs = t2.nextJobs(100000); jobs.length; jobs = t2.nextJobs(100000))
    for (const j of jobs) if (j.kind === "merge") t2.markBuilt(j.l, j.i, parentOf(t2, j));
  const p3 = planView({ view: v2, s: n, sizeOf: treeSize(t2), canMerge: (l, i) => t2.isBuilt(l, i), unbuiltBefore: 0 });
  assert.ok(p3.ok);
  if (p3.ok) {
    assert.ok(p3.view.bytes(treeSize(t2)) <= high);
    assert.equal(p3.view.end, n);
  }
  // wait-phase check only looks at the leaf count
  assert.ok(planView({ view: v1, s: n, sizeOf: treeSize(t1), canMerge: () => false, unbuiltBefore: MAX_UNBUILT_BEFORE_TAIL, simulate: false }).ok);
  assert.equal(totalNodes(8), 8 + 4 + 2 + 1);
  assert.equal(totalNodes(0), 0);
});

test("nextJobs: merges start before all leaves are built, and the final tree equals the leaf-first order", () => {
  const N = 2000;
  const run = (leafFirst: boolean) => {
    const t = leafTree(0, () => false);
    for (let i = 0; i < N; i++) t.addMessage();
    const builds = new Map<string, number>();
    const done = (l: number, i: number, node: { text: string; size: number }) => {
      builds.set(`${l}:${i}`, (builds.get(`${l}:${i}`) ?? 0) + 1);
      t.markBuilt(l, i, node);
    };
    let mergeBeforeLeavesDone = false;
    const leafText = (i: number) => `m${i}`;
    for (;;) {
      let jobs = t.nextJobs(leafFirst ? 100000 : 8);
      if (leafFirst && t.pendingLeaves() > 0) jobs = jobs.filter((j) => j.kind === "leaf").slice(0, 8);
      if (jobs.length === 0) break;
      for (const j of jobs) t.start(j);
      for (const j of jobs) {
        if (j.kind === "leaf") done(0, j.i, { text: leafText(j.i), size: leafText(j.i).length });
        else {
          if (t.pendingLeaves() > 0) mergeBeforeLeavesDone = true;
          done(j.l, j.i, parentOf(t, j));
        }
        t.finish(j);
      }
    }
    return { t, builds, mergeBeforeLeavesDone };
  };
  const a = run(false);
  const b = run(true);
  assert.equal(a.mergeBeforeLeavesDone, true);
  assert.equal(b.mergeBeforeLeavesDone, false);
  assert.deepEqual([...a.t.nodes.keys()].sort(), [...b.t.nodes.keys()].sort());
  for (const [k, node] of a.t.nodes) assert.equal(b.t.nodes.get(k)!.text, node.text);
  assert.ok([...a.builds.values()].every((n) => n === 1), "each node is built once");
  assert.equal(a.t.pendingLeaves(), 0);
  assert.equal(a.t.pendingMerges(), 0);
});

test("nextJobs: with a backlog, live leaves come first, then merges oldest first, then old leaves", () => {
  const t = leafTree(500, (i) => i < 4 || i === 100 || i === 101); // 4 built at the start + one pair
  // unbuilt: 4..99, 102..499 (> 64): backlog mode
  const jobs = t.nextJobs(100);
  const live = jobs.filter((j) => j.kind === "leaf" && j.i >= 500 - 64);
  assert.equal(live.length, 8);
  assert.deepEqual(jobs.slice(0, 8).map((j) => j.kind), Array(8).fill("leaf"));
  assert.ok(jobs.slice(0, 8).every((j) => j.kind === "leaf" && j.i >= 500 - 64), "live leaves first");
  const merges = jobs.filter((j) => j.kind === "merge") as any[];
  assert.deepEqual(merges.map((m) => [m.l, m.i]), [[1, 0], [1, 1], [1, 50]], "oldest merges first");
  assert.deepEqual(jobs.slice(8, 11).map((j) => j.kind), ["merge", "merge", "merge"]);
  assert.ok(jobs.slice(11).every((j) => j.kind === "leaf" && j.i < 500 - 64));
  // no backlog: old behaviour, leaves (window of 8) first
  const small = leafTree(40, (i) => i > 20);
  assert.equal(small.nextJobs(100)[0].kind, "leaf");
});

test("rate limit: backoff is exponential, jittered, capped at 60 s", () => {
  assert.ok(isRateLimit(new Error('429 {"type":"error","error":{"type":"rate_limit_error"}}')));
  assert.ok(isRateLimit(new Error("Overloaded")));
  assert.ok(isRateLimit({ status: 429 }));
  assert.equal(isRateLimit(new Error("boom")), false);
  assert.ok(backoffMs(0, () => 0) >= 500 && backoffMs(0, () => 0.999) <= 1000);
  assert.ok(backoffMs(3, () => 0.999) > backoffMs(1, () => 0.999));
  for (let a = 0; a < 40; a++) assert.ok(backoffMs(a) <= 60_000 && backoffMs(a) > 0);
  assert.equal(backoffMs(30, () => 0.999999) <= 60_000, true);
});

test("compactor: 429s back off, do not count toward the fallback, and the leaf is summarised", async () => {
  let n = 0;
  const llm = async () => {
    if (n++ < 6) throw new Error("429 rate_limit_error");
    return reply([{ type: "text", text: "summary" }]);
  };
  const delays: number[] = [];
  const msgs = [{ kind: "user", text: "é".repeat(900) }];
  const tree = new Tree();
  tree.addMessage();
  const store: any = fakeStore(msgs);
  const errs: any[] = [];
  store.appendError = (r: any) => void errs.push(r);
  const c = new Compactor({ tree, store, cv: new View(32000, 16000), llm, saveCv: () => {}, onChange: () => {}, sleep: async (ms) => void delays.push(ms), rnd: () => 0.5 });
  c.pump();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(tree.get(0, 0)?.text, "summary", "6 rate limits did not trigger the auto-clip fallback (3 fails would)");
  assert.equal(n, 7);
  assert.ok(delays.length >= 1 && delays.every((d) => d <= 60_000));
  assert.ok(errs.length === 6 && errs.every((e) => e.job === "leaf" && !/éé/.test(e.error)));
  assert.equal(c.errors, 0);
});

test("compactor: failures and the auto-clip fallback go to errors.jsonl, never message content", async () => {
  const dir = tmp();
  const store = new Store(dir);
  const secret = "SECRET-é" + "x".repeat(900);
  const llm = async () => {
    throw new Error("down " + "y".repeat(500));
  };
  const tree = new Tree();
  tree.addMessage();
  const real: any = { readMessage: () => ({ i: 0, kind: "user", text: secret, size: bytes(secret), date: "" }), appendNode: () => {}, appendError: (r: any) => store.appendError(r) };
  const c = new Compactor({ tree, store: real, cv: new View(32000, 16000), llm, saveCv: () => {}, onChange: () => {} });
  c.pump();
  await settle();
  const er = store.readErrors(3);
  assert.equal(er.total, 4); // 3 failed tries + the fallback
  assert.equal(er.leaf, 4);
  assert.ok(er.last.every((r) => r.cls === "other" && r.job === "leaf" && r.i === 0));
  assert.equal(er.last[2].fallback, true);
  assert.ok(!fs.readFileSync(join(dir, "errors.jsonl"), "utf8").includes("down"), "provider text is not stored");
  assert.ok(!fs.readFileSync(join(dir, "errors.jsonl"), "utf8").includes("SECRET"));
  assert.equal(fs.statSync(join(dir, "errors.jsonl")).mode & 0o777, 0o600);
  fs.rmSync(dir, { recursive: true });
});

test("otherLiveChats: live lock of another chat is reported, dead and own are not", () => {
  const root = tmp();
  for (const [slug, pid] of [["own", process.pid], ["live", process.ppid], ["dead", 2 ** 22 + 12345]] as const) {
    fs.mkdirSync(join(root, slug));
    fs.writeFileSync(join(root, slug, "lock"), String(pid));
  }
  assert.deepEqual(otherLiveChats(root, join(root, "own")).map((x) => x.slug), ["live"]);
  fs.rmSync(root, { recursive: true });
});

// ---- review fixes: drain, priority, rate limits, pause, errors.jsonl, merge fallback ------------------------

import { ERRORS_MAX_BYTES } from "../../../packages/core/src/io/store.ts";
import { PauseError, RATE_LIMIT_BUDGET_MS, describeError, isQuota } from "../../../packages/core/src/retry.ts";
import { sleepAbortable } from "../../../packages/core/src/io/compactor.ts";

test("planView: s === view.end with a saved view over high drains it instead of refusing", () => {
  const n = 100;
  const t = leafTree(n, () => true);
  for (let jobs = t.nextJobs(100000); jobs.length; jobs = t.nextJobs(100000))
    for (const j of jobs) if (j.kind === "merge") t.markBuilt(j.l, j.i, parentOf(t, j));
  const high = 12_000;
  const v = new View(high, 6_000);
  for (let i = 0; i < n; i++) v.lines.push([0, i]);
  v.end = n; // saved while its lines were placeholders: now real nodes make it too big
  assert.ok(v.bytes(treeSize(t)) > high);
  const p = planView({ view: v, s: n, sizeOf: treeSize(t), canMerge: (l, i) => t.isBuilt(l, i), unbuiltBefore: 0 });
  assert.ok(p.ok, "drained, not refused");
  if (p.ok) {
    assert.ok(p.merges > 0 && p.view.bytes(treeSize(t)) <= high);
    assert.equal(p.view.lines.reduce((a, [l]) => a + 2 ** l, 0), n, "exact coverage");
  }
  assert.equal(v.lines.length, n, "input untouched");
});

test("View.appendRange equals repeated append", () => {
  for (const [high, low, n] of [[3000, 1500, 400], [20_000, 9000, 900]]) {
    const t = leafTree(n, () => true, 100);
    for (let jobs = t.nextJobs(100000); jobs.length; jobs = t.nextJobs(100000))
      for (const j of jobs) if (j.kind === "merge") t.markBuilt(j.l, j.i, parentOf(t, j));
    const a = new View(high, low);
    const b = new View(high, low);
    const sz = treeSize(t);
    const can = (l: number, i: number) => t.isBuilt(l, i);
    for (let i = 0; i < n; i++) a.append(i, sz, can);
    b.appendRange(n, sz, can);
    assert.deepEqual(b.state(), a.state());
  }
});

test("nextJobs: leaves a turn waits for (id < wanted) go before ready merges, also with a backlog", () => {
  const t = leafTree(500, (i) => i < 4 || i === 100 || i === 101);
  assert.ok(t.nextJobs(8).every((j) => j.kind === "leaf" && j.i >= 500 - 64), "no waiter: live leaves first");
  t.wanted = 50;
  assert.deepEqual(t.nextJobs(8).map((j) => (j.kind === "leaf" ? j.i : -1)), [4, 5, 6, 7, 8, 9, 10, 11]);
  t.wanted = 5; // only leaf 4 is wanted: it goes first, then the usual order (live leaves)
  const jobs = t.nextJobs(100);
  assert.deepEqual(jobs[0], { kind: "leaf", i: 4 });
  assert.ok(jobs.slice(1, 9).every((j) => j.kind === "leaf" && j.i >= 500 - 64));
});

test("waitLeaves sets tree.wanted while waiting and clears it after", async () => {
  let seen: number | undefined = -1;
  let c!: Compactor;
  const llm = async () => ((seen = c.tree.wanted), reply([{ type: "text", text: "s" }]));
  const r = rig([{ kind: "user", text: "u".repeat(900) }], llm);
  c = r.c;
  assert.equal(await c.waitLeaves(1, 5000), true);
  assert.equal(seen, 1);
  assert.equal(c.tree.wanted, undefined);
});

test("describeError keeps status, a listed type and a class; never provider text", () => {
  const e = new Error('429 {"type":"error","error":{"type":"rate_limit_error","message":"SECRET prompt text"}}');
  const d = describeError(e);
  assert.deepEqual(d, { cls: "rate_limit", status: 429, type: "rate_limit_error" });
  assert.ok(!JSON.stringify(d).includes("SECRET"));
  assert.equal(describeError(new Error("prompt is too long: 250000 tokens")).cls, "context_length");
  assert.equal(describeError(new Error("Overloaded")).cls, "overloaded");
  assert.equal(describeError(new Error("request timed out")).cls, "timeout");
  assert.equal(describeError({ status: 401, message: "Invalid API key sk-SECRET" }).cls, "auth");
  assert.equal(describeError(new Error("weird SECRET")).cls, "other");
  assert.equal(describeError(new PauseError("provider_mismatch", "x")).cls, "provider_mismatch");
  const q = new Error('429 {"error":{"type":"insufficient_quota","message":"You exceeded your current quota"}}');
  assert.ok(isQuota(q) && !isRateLimit(q));
  assert.deepEqual(describeError(q), { cls: "other", status: 429, type: "insufficient_quota" });
});

function errRig(msgs: { kind: string; text: string }[], llm: any, extra: Record<string, any> = {}) {
  const tree = new Tree();
  for (let i = 0; i < msgs.length; i++) tree.addMessage();
  const store: any = fakeStore(msgs);
  const errs: any[] = [];
  store.appendError = (r: any) => void errs.push(r);
  const c = new Compactor({ tree, store, cv: new View(32000, 16000), llm, saveCv: () => {}, onChange: () => {}, ...extra });
  return { tree, store, errs, c };
}
const until = async (f: () => boolean, ms = 3000) => {
  for (const t0 = Date.now(); !f() && Date.now() - t0 < ms; ) await new Promise((r) => setTimeout(r, 5));
};

test("rate limit: concurrent failures of one window grow the backoff streak once", async () => {
  let calls = 0;
  const llm = async () => (++calls <= 16 ? Promise.reject(new Error("429 rate_limit_error")) : reply([{ type: "text", text: "s" }]));
  let clock = 0;
  const delays: number[] = [];
  const msgs = Array.from({ length: 8 }, () => ({ kind: "user", text: "u".repeat(900) }));
  const { tree, c } = errRig(msgs, llm, { concurrency: 8, now: () => clock, rnd: () => 0, sleep: async (ms: number) => {
    const at = clock;
    delays.push(ms);
    await new Promise((r) => setImmediate(r)); // all sleepers start in the same window
    clock = Math.max(clock, at + ms);
  } });
  c.pump();
  await until(() => tree.pendingLeaves() === 0);
  assert.equal(tree.pendingLeaves(), 0);
  assert.ok(delays.length > 0 && Math.max(...delays) <= 1000, `streak grew per call: ${delays}`);
});

test("rate limit: total wait per job is bounded (30 min), then the job is parked and logged once", async () => {
  let clock = 0;
  const delays: number[] = [];
  const llm = async () => {
    throw new Error("429 rate_limit_error");
  };
  const { tree, c, errs } = errRig([{ kind: "user", text: "u".repeat(900) }], llm, { concurrency: 1, now: () => clock, rnd: () => 0.5, sleep: async (ms: number) => void (delays.push(ms), (clock += ms)) });
  c.pump();
  await until(() => c.errors > 0);
  const total = delays.reduce((a, b) => a + b, 0);
  assert.ok(total <= RATE_LIMIT_BUDGET_MS && total > RATE_LIMIT_BUDGET_MS - 70_000, `slept ${total}`);
  assert.equal(c.errors, 1);
  assert.equal(tree.isBuilt(0, 0), false, "parked, not clipped");
  assert.equal(errs.filter((e) => e.parked).length, 1);
  assert.ok(errs.every((e) => e.cls === "rate_limit"));
});

test("rate limit: sleepers get jitter, so they do not wake together", async () => {
  const delays: number[] = [];
  let calls = 0;
  let clock = 0;
  let k = 0;
  const llm = async () => (++calls <= 4 ? Promise.reject(new Error("429")) : reply([{ type: "text", text: "s" }]));
  const msgs = Array.from({ length: 4 }, () => ({ kind: "user", text: "u".repeat(900) }));
  const { tree, c } = errRig(msgs, llm, { now: () => clock, rnd: () => [0, 0.9, 0.3, 0.6][k++ % 4], sleep: async (ms: number) => void (delays.push(ms), (clock += 0)) });
  c.pump();
  await until(() => tree.pendingLeaves() === 0 || delays.length > 20);
  assert.ok(new Set(delays.slice(0, 4)).size > 1, `${delays.slice(0, 4)}`);
  clock = 1e9;
});

test("quota error: fatal pause with one log line, no fallback, no fail count", async () => {
  let calls = 0;
  const llm = async () => {
    calls++;
    throw new Error('429 {"error":{"type":"insufficient_quota","message":"You exceeded your current quota, check billing"}}');
  };
  const msgs = Array.from({ length: 3 }, () => ({ kind: "user", text: "u".repeat(900) }));
  const { tree, c, errs } = errRig(msgs, llm, { sleep: async () => {} });
  c.pump();
  await settle();
  c.pump();
  await settle();
  assert.equal(c.pausedFor(), "quota");
  assert.equal(tree.nodes.size, 0, "no auto-clip fallback");
  assert.equal(c.errors, 0);
  assert.equal(errs.length, 1, "one log line");
  assert.deepEqual([errs[0].cls, errs[0].type, errs[0].paused], ["other", "quota", true]);
  assert.ok(calls <= 3);
});

test("provider switch pauses the compactor (no fails, no fallback), logs once, resumes when it matches", async () => {
  let mismatch = true;
  let calls = 0;
  const llm = async () => (calls++, reply([{ type: "text", text: "sum" }]));
  const { tree, c, errs } = errRig([{ kind: "user", text: "u".repeat(900) }], llm, { ready: () => (mismatch ? "provider_mismatch" : undefined) });
  c.pump();
  c.pump();
  await settle();
  assert.equal(calls, 0);
  assert.equal(errs.length, 1);
  assert.deepEqual([errs[0].cls, errs[0].paused], ["provider_mismatch", true]);
  assert.equal(c.pausedFor(), "provider_mismatch");
  assert.equal(await c.waitLeaves(1, 20000), false, "a paused compactor does not block a turn");
  mismatch = false;
  c.pump();
  await settle();
  assert.equal(tree.get(0, 0)?.text, "sum");
  assert.equal(c.pausedFor(), undefined);
  // a switch while a job is in flight: the call throws PauseError -> parked, not failed, not clipped
  const r = errRig([{ kind: "user", text: "u".repeat(900) }], async () => { throw new PauseError("provider_mismatch", "x"); });
  r.c.pump();
  await settle();
  assert.equal(r.c.errors, 0);
  assert.equal(r.tree.nodes.size, 0);
});

test("merge: after 3 failed tries the node is 'a\\nb' clipped to 512 bytes, marked, and logged as fallback", async () => {
  const llm = async () => {
    throw new Error("boom");
  };
  const { tree, c, errs } = errRig([{ kind: "user", text: "a" }, { kind: "user", text: "b" }], llm);
  const a = "a".repeat(300);
  const b = "b".repeat(300);
  tree.markBuilt(0, 0, { text: a, size: 300 });
  tree.markBuilt(0, 1, { text: b, size: 300 });
  c.pump();
  await settle();
  const m = tree.get(1, 0)!;
  assert.ok(m, "merge node built");
  assert.ok(m.text.startsWith(a + "\nbbb") && m.text.endsWith(" (auto-clipped)") && bytes(m.text) <= 512);
  assert.equal(errs.filter((e) => e.fallback && e.job === "merge").length, 1);
  assert.equal(c.errors, 0);
});

test("sleepAbortable: returns at once when already aborted; its timer never keeps the process alive", () => {
  const ac = new AbortController();
  ac.abort();
  const t0 = Date.now();
  return sleepAbortable(60_000, ac.signal).then(() => {
    assert.ok(Date.now() - t0 < 500);
    const r = spawnSync(process.execPath, ["--experimental-strip-types", "-e", `import("${new URL("../../../packages/core/src/io/compactor.ts", import.meta.url).href}").then(m => { m.sleepAbortable(600000, new AbortController().signal); })`], { timeout: 8000 });
    assert.equal(r.status, 0, String(r.stderr));
  });
});

test("errors.jsonl: fixed fields only, rotated near 1 MB (one old file kept), tail-only read, deleted on reset", () => {
  const dir = tmp();
  const store = new Store(dir);
  assert.equal(store.acquire(), "ok");
  store.appendError({ at: "t", job: "leaf", l: 0, i: 1, try: 1, cls: "bogus" as any, type: "Some free text!", error: "SECRET provider text", status: 429 } as any);
  const first = JSON.parse(fs.readFileSync(join(dir, "errors.jsonl"), "utf8"));
  assert.deepEqual(first, { at: "t", job: "leaf", l: 0, i: 1, try: 1, cls: "other", status: 429 });
  const rec = { at: new Date().toISOString(), job: "merge" as const, l: 3, i: 4, try: 2, cls: "timeout" as const };
  for (let n = 0; n < 15_000; n++) store.appendError(rec);
  const size = fs.statSync(join(dir, "errors.jsonl")).size;
  assert.ok(size <= ERRORS_MAX_BYTES && fs.existsSync(join(dir, "errors.1.jsonl")));
  assert.ok(fs.statSync(join(dir, "errors.1.jsonl")).size <= ERRORS_MAX_BYTES);
  const er = store.readErrors(3);
  assert.ok(er.total > 100 && er.total < 3500, "counts come from the tail only");
  assert.equal(er.last.length, 3);
  assert.ok(er.last.every((r) => r.cls === "timeout"));
  store.beginReset();
  assert.ok(!fs.existsSync(join(dir, "errors.jsonl")) && !fs.existsSync(join(dir, "errors.1.jsonl")));
  store.appendError(rec); // counter restarted
  assert.equal(store.readErrors().total, 1);
  store.release();
  fs.rmSync(dir, { recursive: true });
});

test("refusal: classified 'refused', one retry then the fallback", async () => {
  assert.equal(describeError(new Error("The model refused to complete the request")).cls, "refused");
  const dir = tmp();
  const store = new Store(dir);
  const big = "x".repeat(900);
  let calls = 0;
  const llm = async () => {
    calls++;
    throw new Error("The model refused to complete the request");
  };
  const tree = new Tree();
  tree.addMessage();
  const real: any = { readMessage: () => ({ i: 0, kind: "user", text: big, size: bytes(big), date: "" }), appendNode: () => {}, appendError: (r: any) => store.appendError(r) };
  const c = new Compactor({ tree, store: real, cv: new View(32000, 16000), llm, saveCv: () => {}, onChange: () => {} });
  c.pump();
  await settle();
  assert.equal(calls, 2);
  const er = store.readErrors(3);
  assert.equal(er.total, 3); // 2 refusals + the fallback
  assert.ok(er.last.slice(0, 2).every((r) => r.cls === "refused"));
  assert.equal(er.last[2].fallback, true);
  fs.rmSync(dir, { recursive: true });
});
