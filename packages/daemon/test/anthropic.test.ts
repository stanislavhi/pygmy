import test from "node:test";
import assert from "node:assert/strict";
import { MAX_CHARS } from "../src/core.ts";
import { DEFAULT_PROMPT, ZOOM_NOTE, buildFallback, buildRewrite, repoFromSystem, toItems, turnStart } from "../src/anthropic.ts";
import { CC_SYSTEM, asst, ccReq, eph, marks, reminder, text, toolResult, toolUse, user, validShape, withMark } from "./fixtures.ts";

const loop = () => [
  user("run ls"),
  asst({ type: "thinking", thinking: "hmm", signature: "sig" }, "ok, listing", toolUse("toolu_1", "ls")),
  user(toolResult("toolu_1", "a\nb")),
  asst({ type: "redacted_thinking", data: "zz" }, "done"),
];
const kv = (xs: any[]) => xs.map((x) => [x.kind, x.text]);

test("parser: text turn and tool loop give the core kinds; thinking is never logged", () => {
  assert.deepEqual(kv(toItems(loop())), [
    ["user", "run ls"],
    ["pygmy", "ok, listing"],
    ["tool", 'Bash {"command":"ls"}'],
    ["echo", "a\nb"],
    ["pygmy", "done"],
  ]);
  const it = toItems(loop());
  assert.equal(it[2].key, "tu:toolu_1");
  assert.equal(it[3].key, "tr:toolu_1", "tool and echo of one id must not share a key");
  assert.deepEqual(it.map((x) => x.msg), [0, 1, 1, 2, 3]);
  assert.ok(it.every((x) => x.key.length <= 200));
});

test("parser: string content, images get a placeholder, errors and block lists of results", () => {
  const m = [
    { role: "user", content: "plain string" },
    user("look", { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }),
    asst(toolUse("t1", "false"), toolUse("t2", "echo hi")),
    user(toolResult("t1", "boom", true), toolResult("t2", [text("hi"), { type: "image", source: { type: "base64", data: "A" } }])),
  ];
  const it = toItems(m);
  assert.deepEqual(kv(it), [
    ["user", "plain string"],
    ["user", "look\n[image]"],
    ["tool", 'Bash {"command":"false"}'],
    ["tool", 'Bash {"command":"echo hi"}'],
    ["echo", "boom"],
    ["echo", "hi\n[image]"],
  ]);
  assert.deepEqual(it.slice(2).map((x) => x.key), ["tu:t1", "tu:t2", "tr:t1", "tr:t2"]);
});

test("parser: system-reminder blocks are not logged; recall results are logged as pointers", () => {
  const m = [
    user(reminder("CLAUDE.md huge"), "question"),
    asst(toolUse("z1", "pygmy zoom 12 4 --depth 2"), toolUse("z2", "pygmy date 5"), toolUse("z3", "pygmy zoom 8 1 --page 2")),
    user(toolResult("z1", "L".repeat(500)), toolResult("z2", "2026-01-01"), toolResult("z3", "page text"), reminder("x")),
  ];
  const echo = toItems(m).filter((x) => x.kind === "echo").map((x) => x.text);
  assert.deepEqual(echo, ["zoomed 12+4", "date 5", "zoomed 8+1 page 2"]);
  assert.deepEqual(kv(toItems(m)).filter((x) => x[0] === "user"), [["user", "question"]]);
});

test("parser: keys are stable across resends, tied to position and content", () => {
  const a = loop();
  const b = [...loop(), user("next"), asst("reply")];
  const ka = toItems(a).map((x) => x.key);
  assert.deepEqual(toItems(b).slice(0, ka.length).map((x) => x.key), ka);
  assert.equal(new Set(toItems(b).map((x) => x.key)).size, toItems(b).length);
  const same = (t: string) => toItems([user("hi"), asst("x"), user(t)]).at(-1)!.key;
  assert.equal(same("again"), same("again"));
  assert.notEqual(same("again"), same("other"));
  const dup = toItems([user("same"), asst("same"), user("same"), asst("same")]).map((x) => x.key);
  assert.equal(new Set(dup).size, 4, "equal text at other positions is another key");
  // a different conversation that starts alike diverges as soon as its content does
  const x = toItems([user("yes"), asst("ok"), user("go")]).map((i) => i.key);
  const y = toItems([user("yes"), asst("ok"), user("stop")]).map((i) => i.key);
  assert.deepEqual(x.slice(0, 2), y.slice(0, 2));
  assert.notEqual(x[2], y[2]);
  const z = toItems([user("hello"), asst("ok"), user("go")]).map((i) => i.key);
  assert.notEqual(z[2], x[2], "same last message after a different history is another key");
});

test("parser: long text is split like the pi adapter (MAX_CHARS parts, distinct keys)", () => {
  const it = toItems([user("a".repeat(MAX_CHARS * 2 + 5))]);
  assert.deepEqual(it.map((x) => x.text.length), [MAX_CHARS, MAX_CHARS, 5]);
  assert.equal(new Set(it.map((x) => x.key)).size, 3);
  const echo = toItems([asst(toolUse("e", "cat big")), user(toolResult("e", "z".repeat(MAX_CHARS * 3)))]).filter((x) => x.kind === "echo");
  assert.equal(echo.length, 1);
  assert.equal(echo[0].text.length, MAX_CHARS, "echoes are clipped, not split");
});

test("turnStart: last user message with a real text block, not tool results or reminders", () => {
  assert.equal(turnStart([]), -1);
  assert.equal(turnStart([user("a")]), 0);
  assert.equal(turnStart([user("a"), asst("b"), user("c")]), 2);
  assert.equal(turnStart(loop()), 0);
  assert.equal(turnStart([...loop(), user("again"), asst(toolUse("t9", "x")), user(toolResult("t9", "r"))]), 4);
  assert.equal(turnStart([user("q"), asst(toolUse("t9", "x")), user(toolResult("t9", "r"), reminder())]), 0, "a reminder next to a result is no turn start");
  assert.equal(turnStart([user(reminder(), "real", reminder())]), 0);
  assert.equal(turnStart([user(reminder())]), -1);
  assert.equal(turnStart([{ role: "user", content: "string content" }]), 0);
  assert.equal(turnStart([user("a"), asst("b"), user(toolResult("x", "r"), "interrupted")]), 2, "mixed result + text counts, per the contract");
});

test("repoFromSystem: Primary working directory, Working directory, string system, none", () => {
  assert.equal(repoFromSystem(CC_SYSTEM("/home/me/my repo")), "/home/me/my repo");
  assert.equal(repoFromSystem([text("intro"), text("Working directory: /srv/app\nOther: x")]), "/srv/app");
  assert.equal(repoFromSystem("a\n - Primary working directory: /x/y \nb"), "/x/y");
  assert.equal(repoFromSystem("Primary working directory: /a\nWorking directory: /b"), "/a");
  assert.equal(repoFromSystem([text("nothing here")]), undefined);
  assert.equal(repoFromSystem(undefined), undefined);
  assert.equal(repoFromSystem("Working directory: relative/path"), undefined);
});

// ---- rewriter

const ctxOk = (n = 4) => {
  const blocks = ["<docs-map>m</docs-map>", "<chat>\n0+1|a\n", "1+1|b\n</chat>", ...Array.from({ length: n }, (_, i) => `<recent>t${i}`), "</recent>\nnow: x"];
  return { fits: true as const, blocks, viewClose: 2, tailAt: blocks.length - 2, tailStart: 0, viewEnd: 0, count: 5, viewChanged: false, tailJumped: false, budget: { bytes: 1, raw: 1, fits: true, reserve: 0, bytesPerToken: 3, fixedBytes: 0, viewBytes: 0 } };
};
const turn2 = () => [user("turn1 q"), asst("turn1 a"), user("turn2 q"), asst(toolUse("a1", "ls")), user(toolResult("a1", "out")), asst(toolUse("a2", "pwd")), user(toolResult("a2", "/x"))];

test("rewrite: context + the turn's raw messages; Claude Code's system first and untouched; prompt after it", () => {
  const body = ccReq(turn2());
  const orig = structuredClone(body);
  const { body: out, sentBytes } = buildRewrite(body, ctxOk(), 2);
  assert.deepEqual(body, orig, "the input is not mutated");
  assert.deepEqual(out.system.slice(0, 3), orig.system, "Claude Code's blocks first, byte-identical");
  assert.equal(out.system.length, 5);
  assert.equal(out.system[3].text, DEFAULT_PROMPT);
  assert.equal(buildRewrite(ccReq(turn2()), { ...ctxOk(), prompt: "You are Zed." }, 2).body.system[3].text, "You are Zed.", "the prompt of the daemon wins");
  assert.equal(out.system[4].text, ZOOM_NOTE);
  assert.match(ZOOM_NOTE, /pygmy zoom <id> <n>.*pygmy date <id>.*pygmy pin <id>.*Bash/s);
  assert.deepEqual(out.tools.map((t: any) => t.name), ['Agent', 'Bash', 'Read']);
  assert.ok(marks(out) <= 4, 'two system marks, one tool mark and our two: the tool mark goes');
  assert.equal(validShape(out.messages), undefined);
  assert.equal(out.messages.length, 5, "context+turn start merged, then the four messages of the loop");
  const first = out.messages[0].content;
  assert.deepEqual(first.slice(0, ctxOk().blocks.length).map((b: any) => b.text), ctxOk().blocks);
  assert.equal(first[ctxOk().blocks.length].text, "turn2 q");
  assert.ok(!JSON.stringify(out.messages).includes("turn1"), "messages before the turn are not sent");
  assert.deepEqual(out.messages.slice(1), orig.messages.slice(3));
  assert.equal(sentBytes, Buffer.byteLength(JSON.stringify(out.system)) + Buffer.byteLength(JSON.stringify(out.tools)) + Buffer.byteLength(JSON.stringify(out.messages)));
});

test("rewrite: string system becomes blocks; a turn start that carries tool results keeps its assistant message", () => {
  const m = [user("old"), asst(toolUse("k1", "x")), user(toolResult("k1", "r"), "and also this"), asst("fine")];
  const { body: out } = buildRewrite(ccReq(m, "/r", { system: "plain system" }), ctxOk(), 2);
  assert.deepEqual(out.system[0], { type: "text", text: "plain system" });
  assert.equal(validShape(out.messages), undefined);
  assert.deepEqual(out.messages.map((x: any) => x.role), ["user", "assistant", "user", "assistant"]);
  assert.equal(out.messages[0].content.length, ctxOk().blocks.length, "context alone in its own message");
  assert.equal(out.messages[1].content[0].id, "k1");
});

test("rewrite: cache marks are at most 4; ours sit on viewClose-1 and tailAt; the earliest of Claude Code's message marks go first", () => {
  const m = turn2();
  withMark(m[2]);
  withMark(m[4]);
  withMark(m[6]);
  const body = ccReq(m);
  assert.equal(marks(body), 2 + 1 + 3, "claude-code like: two system, one tool, three message marks");
  const { body: out } = buildRewrite(body, ctxOk(), 2);
  const c = ctxOk();
  assert.ok(marks(out) <= 4, `got ${marks(out)}`);
  const f = out.messages[0].content;
  assert.ok(f[c.viewClose - 1].cache_control, "viewClose - 1");
  assert.ok(f[c.tailAt].cache_control, "tailAt");
  assert.ok(out.messages.at(-1).content.at(-1).cache_control, "the newest message mark stays: it caches the tool loop");
  assert.ok(!out.messages[2].content.at(-1).cache_control, "the older message mark is dropped first");
  // few marks: nothing of the system or tools is touched
  const few = ccReq(turn2());
  few.tools = few.tools.map((t: any) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));
  const r2 = buildRewrite(few, ctxOk(), 2).body;
  assert.deepEqual(r2.system.slice(0, 3).map((b: any) => !!b.cache_control), [false, true, true]);
  assert.equal(marks(r2), 4);
  // caching off in the client request: no marks added
  const off = ccReq(turn2());
  off.system = off.system.map((b: any) => ({ type: "text", text: b.text }));
  off.tools = few.tools;
  assert.equal(marks(buildRewrite(off, ctxOk(), 2).body), 0);
});

test("fallback: newest messages that fit, tool pairs whole, current turn kept, never the whole transcript", () => {
  const msgs: any[] = [];
  for (let k = 0; k < 40; k++) msgs.push(user(`turn ${k} ` + "q".repeat(2000)), asst(`a${k}`, toolUse(`id${k}`, "ls")), user(toolResult(`id${k}`, "r".repeat(2000))), asst(`done ${k}`));
  msgs.push(user("the current question"), asst(toolUse("cur", "ls")), user(toolResult("cur", "r".repeat(3000))));
  const body = ccReq(msgs);
  const total = Buffer.byteLength(JSON.stringify(msgs));
  const r = buildFallback(body, { window: 30_000, maxOutput: 4000, bytesPerToken: 3 })!;
  assert.ok(r, "something fits");
  assert.equal(validShape(r.body.messages), undefined);
  assert.ok(r.body.messages.length < msgs.length);
  const kept = Buffer.byteLength(JSON.stringify(r.body.messages));
  assert.ok(kept < total / 2);
  const fixed = Buffer.byteLength(JSON.stringify(body.system)) + Buffer.byteLength(JSON.stringify(body.tools));
  assert.ok(fixed + kept <= (30_000 - 4000) * 3, "within window minus output");
  assert.deepEqual(r.body.messages.at(-1), msgs.at(-1));
  assert.ok(JSON.stringify(r.body.messages).includes("the current question"));
  assert.ok(!JSON.stringify(r.body.messages).includes("turn 0 "));
  assert.deepEqual(r.body.system, body.system);
  assert.deepEqual(r.body.tools, body.tools);
  assert.equal(r.sentBytes, fixed + kept);
  // everything fits: all messages, request unchanged
  const small = buildFallback(ccReq(turn2()), { window: 200_000, maxOutput: 4000, bytesPerToken: 3 })!;
  assert.equal(small.body.messages.length, 7);
  // not even the fixed part fits: undefined, the caller forwards the request unchanged
  assert.equal(buildFallback(body, { window: 2000, maxOutput: 1000, bytesPerToken: 3 }), undefined);
  // the current turn alone is over budget: undefined
  const huge = [user("x".repeat(300_000))];
  assert.equal(buildFallback(ccReq(huge), { window: 60_000, maxOutput: 4000, bytesPerToken: 3 }), undefined);
});
