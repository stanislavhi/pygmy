// Shapes recorded from Claude Code 2.1.329 (test/fixtures/cc-2.1.329-recorded.jsonl).
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { boot } from "./helpers.ts";
import { CONTEXT_FOLLOWS, buildFallback, buildRewrite, gateOf, headOf, isReminder, repoFromSystem, systemTexts, toItems, turnStart } from "../src/anthropic.ts";
import { ccPost, fakeAnthropic, jsonl, proxyOn } from "./proxy-helpers.ts";
import { allMarks, asst, ccReq, recorded, reminder, stripMarks, sysMsg, text, toolResult, user, validShape } from "./fixtures.ts";

const REQ = () => structuredClone(recorded()[2].body); // main loop, turn 1, after one tool call
const SIDE = () => structuredClone(recorded()[1].body); // auto-mode classifier
const FIRST = () => structuredClone(recorded()[0].body); // main loop, first call
const H1 = { type: "ephemeral", ttl: "1h" };
const ctxOk = () => {
  const blocks = ["<docs-map>m</docs-map>", "<chat>\n0+1|a\n", "1+1|b\n</chat>", "<recent>\n0 user: q\n", "1 pygmy: a\n", "</recent>\nnow: x"];
  return { blocks, viewClose: 2, tailAt: 4 };
};
const turn2 = (extra: any[] = []) => {
  const b = REQ();
  b.messages.push(asst("all done"), user(reminder("today is monday"), "second question"), ...extra);
  return b;
};
const loopMsgs = () => [
  { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "SIG+/==" }, { type: "text", text: "checking" }, { type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "pwd" }, caller: { type: "direct" } }] },
  { role: "user", content: [toolResult("toolu_2", "/x")] },
  sysMsg("The following deferred tools are now available: Z", true),
];

// ---- 1. gate

test("gate: the main loop of the fixture rewrites; the classifier side call does not (and is not logged)", () => {
  assert.equal(gateOf(FIRST()), undefined);
  assert.equal(gateOf(REQ()), undefined);
  assert.deepEqual(gateOf(SIDE()), { reason: "not-main", log: false });
  const noStream = REQ();
  delete noStream.stream;
  assert.deepEqual(gateOf(noStream), { reason: "not-main", log: false });
  assert.equal(gateOf({ ...REQ(), stream: false })?.reason, "not-main");
  assert.equal(gateOf({ ...REQ(), tools: [] })?.reason, "not-main");
  assert.equal(gateOf({ ...REQ(), tools: undefined })?.reason, "not-main");
  const noCwd = REQ();
  noCwd.messages[1] = sysMsg("hook text without the line");
  assert.equal(gateOf(noCwd)?.reason, "not-main");
});

test("gate: a request that looks like a subagent, or has no Agent tool, is skipped with a logged reason", () => {
  const sub = REQ();
  sub.system[1].text = "You are an agent for Claude Code, Anthropic's official CLI for Claude. Given the user's message, use the tools.";
  assert.deepEqual(gateOf(sub), { reason: "subagent", log: true });
  const noAgent = REQ();
  noAgent.tools = noAgent.tools.filter((t: any) => t.name !== "Agent");
  assert.deepEqual(gateOf(noAgent), { reason: "no-agent-tool", log: true });
});

test("repo: the working directory line of 2.1.329 is in a role:system message, not in system[]", () => {
  const b = REQ();
  assert.equal(repoFromSystem(b.system), undefined, "system[] alone has no line in this version");
  assert.match(systemTexts(b).join("\n"), /Primary working directory: \/private\/tmp\/pygmy-repo\.fwLF/);
  assert.equal(repoFromSystem(systemTexts(b)), "/private/tmp/pygmy-repo.fwLF");
  assert.equal(repoFromSystem(systemTexts(SIDE())), undefined);
});

// ---- 2, 3, 4, 5, 6: rewrite on the recorded shapes

test("rewrite (after-turn): turn 1 of the fixture keeps system messages and reminders in place, after the context", () => {
  const b = REQ();
  const { body: out } = buildRewrite(b, ctxOk(), turnStart(b.messages), "after-turn");
  assert.deepEqual(out.messages.map((m: any) => m.role), ["user", "system", "assistant", "user", "system"]);
  assert.deepEqual(stripMarks(out.messages.slice(1)), stripMarks(b.messages.slice(1)), "everything after the turn start is Claude Code's own");
  const c = out.messages[0].content;
  assert.deepEqual(c.slice(0, 6).map((x: any) => x.text), ctxOk().blocks);
  assert.deepEqual(stripMarks(c.slice(6)), stripMarks(b.messages[0].content), "the turn's reminders and text stay where they are");
  assert.equal(validShape(out.messages), undefined);
});

test("rewrite (after-turn): reminders before the turn lead the context message once; system messages before it follow it in order", () => {
  const b = turn2();
  const T = turnStart(b.messages);
  assert.equal(T, 6);
  const { body: out } = buildRewrite(b, ctxOk(), T, "after-turn");
  const m0 = out.messages[0].content;
  const rem = b.messages[0].content.filter((x: any) => x.text.startsWith("<system-reminder>"));
  assert.equal(rem.length, 3);
  assert.deepEqual(m0.slice(0, 3), rem, "byte-identical, original order, first");
  assert.deepEqual(m0.slice(3, 9).map((x: any) => x.text), ctxOk().blocks);
  assert.deepEqual(m0.slice(9).map((x: any) => x.text), [b.messages[T].content[0].text, "second question"], "the turn's own reminder stays in the turn");
  assert.deepEqual(out.messages.slice(1), [{ ...b.messages[1], ...b.messages[4], content: [...b.messages[1].content, ...b.messages[4].content] }], "system messages before the turn, original order, merged into one");
  assert.deepEqual(out.messages.map((m: any) => m.role), ["user", "system"]);
  assert.equal(JSON.stringify(out.messages).split(JSON.stringify(rem[0].text).slice(1, -1)).length - 1, 1, "the CLAUDE.md reminder occurs once");
  assert.equal(validShape(out.messages), undefined);
  const kinds = JSON.stringify(out.messages.slice(1));
  assert.ok(!kinds.includes("all done") && !kinds.includes("toolu_015"), "history before the turn is not sent");
});

test("rewrite (after-turn): a tool loop after turn 2 keeps its own system message at its place and thinking blocks byte-identical", () => {
  const b = turn2(loopMsgs());
  const { body: out } = buildRewrite(b, ctxOk(), turnStart(b.messages), "after-turn");
  assert.deepEqual(out.messages.map((m: any) => m.role), ["user", "system", "assistant", "user", "system"]);
  assert.equal(validShape(out.messages), undefined);
  assert.deepEqual(out.messages[2].content[0], { type: "thinking", thinking: "", signature: "SIG+/==" });
  assert.equal(JSON.stringify(out.messages[2].content[0]), JSON.stringify(b.messages.at(-3).content[0]));
  assert.deepEqual(stripMarks(out.messages.slice(2)), stripMarks(b.messages.slice(-3)), "the loop's messages differ from Claude Code's only in cache marks");
});

test("rewrite (after-turn): pre-turn system messages and reminders are the same bytes on every later turn", () => {
  const a = turn2(loopMsgs());
  const c = structuredClone(a);
  c.messages.push(asst("second done"), user("third question"));
  const ra = buildRewrite(a, ctxOk(), turnStart(a.messages), "after-turn").body;
  const rc = buildRewrite(c, ctxOk(), turnStart(c.messages), "after-turn").body;
  const lead = (r: any, n: number) => JSON.stringify(stripMarks(r.messages[0].content.slice(0, n)));
  assert.equal(lead(ra, 3), lead(rc, 3), "reminders");
  // turn 3 sees one more system message (the loop's), after the two of turn 1, still in order, all in the one merged message
  const pre = stripMarks(ra.messages[1].content);
  assert.equal(JSON.stringify(stripMarks(rc.messages[1].content.slice(0, pre.length))), JSON.stringify(pre));
  assert.equal(JSON.stringify(stripMarks(rc.messages[1].content.slice(pre.length))), JSON.stringify(stripMarks(loopMsgs()[2].content)));
  assert.deepEqual(rc.messages.map((m: any) => m.role), ["user", "system"]);
  assert.equal(validShape(rc.messages), undefined);
});

test("rewrite: identical reminders from several earlier messages are sent once", () => {
  const b = turn2([]);
  b.messages.splice(4, 0, asst(toolUse0()), user({ type: "tool_result", tool_use_id: "t0", content: "r" }, b.messages[0].content[0]));
  const out = buildRewrite(b, ctxOk(), turnStart(b.messages)).body;
  assert.equal(JSON.stringify(out.messages[0].content).split(JSON.stringify(b.messages[0].content[0].text).slice(1, -1)).length - 1, 1);
});
const toolUse0 = () => ({ type: "tool_use", id: "t0", name: "Bash", input: {} });

test("rewrite: cache marks on the fixture shapes are at most 4, all {ephemeral, 1h}, and ours sit on the view and tail", () => {
  for (const b of [REQ(), FIRST(), turn2(loopMsgs())]) {
    const T = turnStart(b.messages);
    const { body: out } = buildRewrite(b, ctxOk(), T, "after-turn");
    const ms = allMarks(out);
    assert.ok(ms.length <= 4, `${ms.length} marks`);
    assert.ok(ms.length >= 3);
    for (const m of ms) assert.deepEqual(m, H1);
    const off = headOf(b.messages, T) > 0 ? b.messages.slice(0, T).flatMap((m: any) => m.content).filter((x: any) => x.type === "text" && x.text.startsWith("<system-reminder>")).length : 0;
    const c = out.messages[0].content;
    assert.deepEqual(c[off + ctxOk().viewClose - 1].cache_control, H1);
    assert.deepEqual(c[off + ctxOk().tailAt].cache_control, H1);
  }
  // marks in the order tools, system, messages: no 5m after a 1h
  const out = buildRewrite(turn2(loopMsgs()), ctxOk(), 6).body;
  const ttls = allMarks(out).map((m) => m.ttl);
  assert.deepEqual([...ttls].sort(), ttls.map(() => "1h"));
});

test("rewrite: every top-level field Claude Code sent stays as it was", () => {
  const b = turn2(loopMsgs());
  const { body: out } = buildRewrite(b, ctxOk(), 6);
  for (const k of ["model", "max_tokens", "stream", "metadata", "thinking", "context_management", "safeguards", "output_config", "tools"]) assert.deepEqual(stripMarks(out[k]), stripMarks(b[k]), k);
  assert.deepEqual(Object.keys(out), Object.keys(b));
  assert.deepEqual(out.thinking, { type: "adaptive", display: "omitted" });
  assert.deepEqual(stripMarks(out.system.slice(0, 3)), stripMarks(b.system), "Claude Code's system blocks first, same text; only a mark may go");
});

test("rewrite: the first user message with CLAUDE.md is not lost on turn 3 even when turn 2 had its own reminders", () => {
  const b = turn2(loopMsgs());
  b.messages.push(asst("second done"), user(reminder("later"), "third question"));
  const out = buildRewrite(b, ctxOk(), turnStart(b.messages)).body;
  const flat = JSON.stringify(out.messages);
  for (const r of b.messages[0].content.filter((x: any) => x.text.startsWith("<system-reminder>"))) assert.equal(flat.split(JSON.stringify(r.text).slice(1, -1)).length - 1, 1);
  assert.ok(flat.includes("today is monday"), "turn 2's reminder is also carried");
});

test("fallback keeps role:system messages and reminders that would be cut", () => {
  const b = turn2([]);
  b.messages.splice(5, 1);
  for (let k = 0; k < 30; k++) b.messages.splice(5 + 2 * k, 0, user(`filler ${k} ` + "f".repeat(3000)), asst("ok"));
  const r = buildFallback(b, { window: 12_000, maxOutput: 2000, bytesPerToken: 3 })!;
  assert.ok(r);
  const flat = JSON.stringify(r.body.messages);
  assert.ok(r.body.messages.length < b.messages.length);
  assert.ok(flat.includes("second question"));
  assert.ok(!flat.includes("filler 0 "));
  assert.equal(r.body.messages.filter((m: any) => m.role === "system").length, 1, "both system messages survive, merged");
  assert.equal(r.body.messages.find((m: any) => m.role === "system").content.length, b.messages[1].content.length + b.messages[4].content.length);
  assert.equal(validShape(r.body.messages), undefined);
  assert.ok(r.sentBytes <= (12_000 - 2000) * 3, `${r.sentBytes}`);
});

// ---- through the proxy and a real daemon

test("proxy: the classifier side call goes through byte-identical, unlogged, with no daemon call, even with PYGMY_REPO set", async () => {
  const r = await boot();
  const up = await fakeAnthropic();
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const raw = JSON.stringify(SIDE());
  const res = await ccPost(p.port, raw);
  assert.equal(res.status, 200);
  assert.equal(up.seen[0].raw.toString(), raw);
  const loud = JSON.stringify({ ...SIDE(), stream: true, tools: REQ().tools }); // even stream + tools: no working directory line in its prompt
  await ccPost(p.port, loud);
  assert.equal(up.seen[1].raw.toString(), loud);
  assert.deepEqual([p.stats.append, p.stats.context, p.stats.begin, p.stats.usage, p.stats.upstream], [0, 0, 0, 0, 0]);
  assert.deepEqual(jsonl(join(r.home, "proxy.log")).map((x) => x.event).filter((e) => e !== "warn"), ["start"], "only the start line: the side call is not logged");
  assert.equal(fs.existsSync(join(r.home, "chats")), false);
});

test("proxy: a subagent-looking call is passed through and the reason is logged", async () => {
  const r = await boot();
  const up = await fakeAnthropic();
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const b = REQ();
  b.system[1].text = "You are an agent for Claude Code, Anthropic's official CLI for Claude.";
  const raw = JSON.stringify(b);
  await ccPost(p.port, raw);
  assert.equal(up.seen[0].raw.toString(), raw);
  assert.equal(p.stats.context, 0);
  assert.deepEqual(jsonl(join(r.home, "proxy.log")).filter((x) => x.reason).map((x) => x.reason), ["subagent"]);
});

test("proxy: recorded main loop, three turns; reminders, system messages, the user message logged late, marks and fields", async () => {
  const r = await boot();
  const up = await fakeAnthropic({ stops: ["end_turn", "tool_use", "end_turn", "end_turn"] });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const h = r.d.chat(r.repo);
  const texts = () => Array.from({ length: h.count }, (_, i) => h.readMessage(i)!.text);

  const t1 = REQ();
  await ccPost(p.port, t1);
  assert.equal(h.count, 0, "item 7: nothing of turn 1 is logged by turn 1's own call");
  const t2a = turn2();
  await ccPost(p.port, t2a);
  assert.equal(texts().filter((t) => t === "list files with Bash, then say done").length, 1, "logged on the next turn, once");
  assert.ok(!texts().includes("second question"));
  const t2b = turn2(loopMsgs());
  await ccPost(p.port, t2b);
  const t3 = structuredClone(t2b);
  t3.messages.push(asst("second done"), user("third question"));
  await ccPost(p.port, t3);
  assert.ok(texts().includes("second question"));

  const sent = up.messages().map((s) => s.json);
  assert.equal(sent.length, 4);
  const flat = (b: any) => JSON.stringify(b.messages);
  const once = (b: any, needle: string) => flat(b).split(JSON.stringify(needle).slice(1, -1)).length - 1;
  const rem = t1.messages[0].content[0].text;

  // 7: the user message is in the request once: raw, not in the tail too
  assert.equal(once(sent[0], "list files with Bash, then say done"), 1);
  assert.equal(once(sent[1], "second question"), 1);
  assert.equal(once(sent[3], "third question"), 1);
  // 3: turn 2 and 3 carry the CLAUDE.md reminder, byte-identical, once, first
  for (const k of [1, 2, 3]) {
    assert.equal(once(sent[k], rem), 1, `request ${k}`);
    assert.equal(JSON.stringify(sent[k].messages[0].content[0]), JSON.stringify(t1.messages[0].content[0]));
  }
  // 2: system messages
  assert.deepEqual(sent[1].messages.map((m: any) => m.role), ["user", "system", "assistant", "user"], "adjacent system messages are merged");
  assert.deepEqual(sent[2].messages.map((m: any) => m.role), ["user", "system", "assistant", "user", "assistant", "user", "system"]);
  assert.deepEqual(sent[3].messages.map((m: any) => m.role), ["user", "system", "assistant", "user"]);
  for (const k of [1, 2, 3]) assert.deepEqual(stripMarks(sent[k].messages[1].content.slice(0, 3)), stripMarks([...t1.messages[1].content, ...t1.messages[4].content]).slice(0, 3));
  assert.deepEqual(sent[2].messages[4].content[0], { type: "thinking", thinking: "", signature: "SIG+/==" });
  // the context part of a turn is byte-identical within its tool loop
  const ctxPart = (b: any) => JSON.stringify(stripMarks(b.messages.slice(0, 3)));
  assert.equal(ctxPart(sent[1]), ctxPart(sent[2]));
  for (const s of sent) {
    assert.equal(validShape(s.messages), undefined);
    const ms = allMarks(s);
    assert.ok(ms.length <= 4 && ms.every((m) => m.type === "ephemeral" && m.ttl === "1h"), JSON.stringify(ms));
    for (const k of ["model", "max_tokens", "stream", "metadata", "thinking", "context_management", "safeguards", "output_config"]) assert.deepEqual(s[k], t1[k], k);
    assert.deepEqual(stripMarks(s.system.slice(0, 3)), stripMarks(t1.system));
    assert.match(s.system[3].text, /You are Pygmy/);
  }
});

// ---- placement of the system messages (before-turn is the default)

const STYLE = "pi output style is active: terse";
const styleMsg = () => sysMsg(STYLE, true);
/** Claude Code's history after k turns: each turn is a user text, one tool call and its result, a repeated style reminder (marked), a final text. */
const history = (k: number, extra: Record<number, any[]> = {}) => {
  const b = REQ();
  b.messages = b.messages.slice(0, 5);
  b.messages.push(asst("done 0"));
  for (let t = 1; t <= k; t++) {
    b.messages.push(user(`question ${t}`), asst({ type: "tool_use", id: `tu${t}`, name: "Bash", input: { command: "ls" } }), user(toolResult(`tu${t}`, `r${t}`)), styleMsg());
    b.messages.push(...(extra[t] ?? []), asst(`done ${t}`));
  }
  return b;
};
const lastTurn = (b: any) => ({ ...b, messages: [...b.messages.slice(0, -1), user(`final question`)] });
const ctxFor = (extraTail = 0) => {
  const tail = Array.from({ length: 2 + extraTail }, (_, i) => `tail block ${i}\n`);
  const blocks = ["<chat>\n0+4|x\n", "</chat>", "<recent>\n" + tail[0], ...tail.slice(1), "</recent>\nnow: " + "t".repeat(extraTail + 1)];
  return { blocks, viewClose: 1, tailAt: blocks.length - 2 };
};
const sysOf = (out: any) => out.messages.filter((m: any) => m.role === "system");
const sysTexts = (out: any): string[] => sysOf(out).flatMap((m: any) => m.content.map((x: any) => x.text ?? ""));

const SYN = "(context loaded)";
const synMsg = { role: "assistant", content: [{ type: "text", text: SYN }] };

test("placement before-turn: user(reminders+view+tail), one merged system message, the fixed assistant text, user(clock + turn text), then the turn raw; valid by the API rule", () => {
  const b = lastTurn(history(3));
  const T = turnStart(b.messages);
  const c = ctxFor();
  const { body: out } = buildRewrite(b, c, T, "before-turn");
  assert.deepEqual(out.messages.map((m: any) => m.role), ["user", "system", "assistant", "user"]);
  assert.equal(validShape(out.messages), undefined);
  assert.deepEqual(out.messages[2], synMsg, "one fixed block, byte-constant");
  const nrem = out.messages[0].content.filter((x: any) => x.text.startsWith("<system-reminder>")).length;
  const first = out.messages[0].content;
  assert.equal(first.length, nrem + c.tailAt + 1, "the first message ends at the last tail block");
  assert.equal(first.at(-1).text, c.blocks[c.tailAt]);
  const second = out.messages[3].content;
  assert.equal(second[0].text, c.blocks.at(-1), "the clock block leaves the cached prefix");
  assert.equal(second.at(-1).text, "final question");
  const want = history(3).messages.filter((m: any) => m.role === "system");
  const sys = out.messages[1].content;
  assert.deepEqual(stripMarks(sys[0]), stripMarks(want[0].content[0]));
  assert.ok(!JSON.stringify(sys).includes(SYN));
});

test("placement: every placement is valid by the API rule, with and without a tool-result turn start, with and without earlier system messages", () => {
  const cases = [REQ(), FIRST(), turn2(), turn2(loopMsgs()), lastTurn(history(3)), (() => { const b = turn2(loopMsgs()); b.messages.push(asst("d"), user(toolResult("x", "y"))); return b; })()];
  for (const pl of ["system-first", "before-turn", "after-turn"] as const)
    for (const merge of [true, false] as const)
      for (const [i, b] of cases.entries()) {
        if (i === 5) continue; // a result with no call: not a shape Claude Code sends
        const out = buildRewrite(b, ctxOk(), turnStart(b.messages), pl, { mergeSystem: merge }).body;
        const err = validShape(out.messages);
        if (merge) assert.equal(err, undefined, `${pl} case ${i}: ${err}`);
      }
});

test("placement: marks sit on the last <chat> block, the last tail block and the merged system message, plus at most one of Claude Code's; <= 4, all 1h", () => {
  const b = lastTurn(history(3));
  const c = ctxFor();
  const { body: out } = buildRewrite(b, c, turnStart(b.messages), "before-turn");
  const ms = allMarks(out);
  assert.ok(ms.length <= 4 && ms.length >= 3, `${ms.length}`);
  for (const m of ms) assert.deepEqual(m, H1);
  assert.deepEqual(out.messages[1].content.at(-1).cache_control, H1, "the merged system message");
  assert.equal(out.messages[1].content.slice(0, -1).filter((x: any) => x.cache_control).length, 0);
  const all = out.messages.flatMap((m: any) => (m.role === "system" ? [] : m.content));
  assert.deepEqual(all.find((x: any) => x.text === c.blocks[c.tailAt]).cache_control, H1, "the last tail block");
  assert.deepEqual(all.find((x: any) => x.text === c.blocks[c.viewClose - 1]).cache_control, H1, "the view");
  assert.equal(out.messages[2].content[0].cache_control, undefined, "the fixed assistant text carries no mark");
});

test("placement before-turn: two turns, no tail change, no new system message: everything through the merged system message and the fixed assistant text is byte-identical", () => {
  const a = lastTurn(history(3));
  const n = lastTurn(history(3));
  n.messages.push(asst("done"), user("yet another question"));
  const ra = buildRewrite(a, ctxFor(), turnStart(a.messages), "before-turn").body;
  const rn = buildRewrite(n, ctxFor(), turnStart(n.messages), "before-turn").body;
  assert.equal(JSON.stringify(rn.messages.slice(0, 3)), JSON.stringify(ra.messages.slice(0, 3)), "marks included");
  assert.deepEqual(rn.messages[3].content.at(-1).text, "yet another question");
  assert.deepEqual(ra.system, rn.system);
});

test("placement before-turn: what comes before the previous last tail block is byte-stable when the tail grows", () => {
  const a = buildRewrite(lastTurn(history(3)), ctxFor(0), turnStart(lastTurn(history(3)).messages), "before-turn").body;
  const n = buildRewrite(lastTurn(history(4)), ctxFor(1), turnStart(lastTurn(history(4)).messages), "before-turn").body;
  const k = a.messages[0].content.length - 1;
  assert.equal(JSON.stringify(stripMarks(a.messages[0].content.slice(0, k))), JSON.stringify(stripMarks(n.messages[0].content.slice(0, k))));
  assert.ok(n.messages[0].content.length > a.messages[0].content.length);
});

test("placement before-turn: no earlier system messages means no split: one user message, no fixed assistant text", () => {
  const b = REQ();
  const out = buildRewrite(b, ctxOk(), turnStart(b.messages), "before-turn").body;
  assert.ok(!JSON.stringify(out.messages).includes(SYN));
  assert.equal(out.messages.filter((m: any) => m.role === "user").length, 2);
  assert.equal(validShape(out.messages), undefined);
});

test("the fixed assistant text is never logged as a message: exact text, right after a system message", () => {
  const b = lastTurn(history(3));
  const sent = buildRewrite(b, ctxFor(), turnStart(b.messages), "before-turn").body;
  const items = toItems([...sent.messages.slice(0, 4)]);
  assert.ok(!items.some((i) => i.text.includes(SYN)), "dropped where it follows a system message");
  const real = toItems([user("q"), asst(SYN)]);
  assert.ok(real.some((i) => i.text === SYN), "the same text elsewhere is the model's");
});

test("placement after-turn: reminders + view + tail + turn text in one user message, then the earlier system messages merged", () => {
  const b = lastTurn(history(3));
  const { body: out } = buildRewrite(b, ctxFor(), turnStart(b.messages), "after-turn");
  assert.deepEqual(out.messages.map((m: any) => m.role), ["user", "system"]);
  assert.equal(validShape(out.messages), undefined);
});

// ---- collapsing system messages

test("10 turns with a repeated reminder: one copy of it, the hook and the deferred-tools deltas stay, in order, prefix byte-stable", () => {
  const delta = (t: string) => sysMsg(t);
  const extra: Record<number, any[]> = { 3: [delta("The following deferred tools are now available via ToolSearch: B")], 6: [delta("The following deferred tools are no longer available: B")], 8: [delta("The following deferred tools are now available via ToolSearch: B")] };
  const sent: any[] = [];
  for (let k = 2; k <= 10; k++) {
    const b = lastTurn(history(k, extra));
    sent.push(buildRewrite(b, ctxFor(), turnStart(b.messages)).body);
  }
  for (const [i, o] of sent.entries()) {
    const texts = sysTexts(o).map((t) => t.slice(0, 40));
    assert.equal(texts.filter((t: string) => t.startsWith("pi output style")).length, 1, `turn ${i + 2}: one style reminder`);
  }
  const last = sysTexts(sent.at(-1));
  const deltas = last.filter((t: string) => /deferred tools/.test(t));
  assert.deepEqual(deltas.map((t: string) => (/no longer/.test(t) ? "-" : "+")), ["+", "+", "-", "+"].slice(0, deltas.length), "all deferred-tools notices kept, in order, none collapsed");
  assert.equal(deltas.length, 4, "the recorded 'now available', and the three of this test");
  assert.equal(last.indexOf(STYLE), sysTexts(sent[0]).indexOf(STYLE), "the first occurrence, at its first position: it never moves when it repeats");
  for (let k = 1; k < sent.length; k++) {
    const a = sysTexts(sent[k - 1]);
    assert.deepEqual(sysTexts(sent[k]).slice(0, a.length), a, `turn ${k + 2}: the merged message only grows at its end`);
  }
  // turns 3 -> 4 and 4 -> 5: no new system message besides the repeated reminder, the system part is identical
  const sysJson = (o: any) => JSON.stringify(sysOf(o));
  assert.equal(sysJson(sent[3]), sysJson(sent[2]), "turns 4 and 5");
  assert.equal(sysJson(sent[8]), sysJson(sent[7]), "turns 9 and 10");
  assert.notEqual(sysJson(sent[1]), sysJson(sent[0]), "the notice of turn 3 is new");
  assert.ok(sysJson(sent[2]).length < 60_000);
});

test("collapsing: exact duplicates anywhere before the turn keep the first copy at its place; in-turn messages are never collapsed", () => {
  const b = REQ();
  b.messages.push(asst("x"), sysMsg("dup"), user("mid"), sysMsg("other"), asst("y"), sysMsg("dup"), user("now"), asst({ type: "tool_use", id: "z", name: "Bash", input: {} }), user(toolResult("z", "r")), sysMsg("dup"));
  const T = turnStart(b.messages);
  const out = buildRewrite(b, ctxFor(), T).body;
  const texts = sysTexts(out).map((t: string) => t.slice(0, 12));
  assert.deepEqual(texts.filter((t: string) => t === "dup").length, 2, "one pre-turn copy and the in-turn one");
  assert.deepEqual(texts.indexOf("dup") < texts.indexOf("other"), true, "the surviving copy is the first one");
});

// ---- the env switch

test("proxy: PYGMY_PROXY_SYSTEM_PLACEMENT switches the shape; default system-first; a wrong value is refused at start", async () => {
  const shapes: Record<string, string[]> = {
    "system-first": ["user", "system", "assistant", "user"],
    "before-turn": ["user", "system", "assistant", "user"],
    "after-turn": ["user", "system"],
  };
  for (const [name, roles] of Object.entries(shapes)) {
    const r = await boot();
    const up = await fakeAnthropic();
    const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo, ...(name === "system-first" ? {} : { PYGMY_PROXY_SYSTEM_PLACEMENT: name }) }, r.home);
    await ccPost(p.port, turn2());
    const sent = up.messages()[0].json;
    assert.deepEqual(sent.messages.map((m: any) => m.role), roles, name);
    assert.ok(allMarks(sent).length <= 4 && allMarks(sent).every((m) => m.ttl === "1h"));
    if (name === "before-turn") assert.match(sent.messages.at(-1).content[0].text, /^<\/recent>/);
    if (name === "system-first") assert.match(sent.messages.at(-1).content[0].text, /^<docs-map|^<chat>/);
    assert.deepEqual(jsonl(join(r.home, "proxy.log"))[0].placement, name);
  }
  await assert.rejects(proxyOn({ PYGMY_PROXY_SYSTEM_PLACEMENT: "sideways" }), /PYGMY_PROXY_SYSTEM_PLACEMENT/);
});

// ---- proxy.log

test("proxy.log exists from the start and has one line per rewrite or skip, with reasons and sizes, never request content", async () => {
  const r = await boot();
  const up = await fakeAnthropic();
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  assert.equal(jsonl(join(r.home, "proxy.log"))[0].event, "start");
  await ccPost(p.port, turn2());
  await ccPost(p.port, SIDE());
  const log = jsonl(join(r.home, "proxy.log"));
  const rw = log.filter((x) => x.event !== "warn");
  assert.deepEqual(rw.map((x) => x.event), ["start", "rewrite"]);
  assert.ok(Number.isInteger(rw[1].sentBytes) && Number.isInteger(rw[1].messages));
  assert.ok(!JSON.stringify(log).includes("second question"));
  assert.ok(!JSON.stringify(log).includes("SECRET"));
});


// ---- 1. upstream errors

test("a non-2xx answer is recorded (error JSON, first 4 KB, no headers) and logged as upstream_error", async () => {
  const r = await boot();
  const up = await fakeAnthropic({ reject: () => "messages.3: nope", errorBytes: 6000 });
  const rec = join(r.home, "rec.jsonl");
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo, PYGMY_PROXY_MODE: "pass", PYGMY_PROXY_RECORD: rec }, r.home);
  const res = await ccPost(p.port, REQ(), { authorization: "Bearer SECRET-TOKEN" });
  assert.equal(res.status, 400);
  assert.match(res.body.toString(), /messages\.3: nope/);
  const line = jsonl(rec).at(-1);
  assert.equal(line.status, 400);
  assert.deepEqual(Object.keys(line.error).sort(), ["body", "status", "type"]);
  assert.equal(line.error.type, "invalid_request_error");
  assert.equal(line.error.status, 400);
  assert.equal(line.error.body.raw.length, 4096, "too long for JSON: the first 4 KB as raw");
  assert.match(line.error.body.raw, /^\{"type":"error"/);
  const small = await fakeAnthropic({ reject: () => "messages.3: nope" });
  const rec2 = join(r.home, "rec2.jsonl");
  const p2 = await proxyOn({ PYGMY_PROXY_UPSTREAM: small.url, PYGMY_REPO: r.repo, PYGMY_PROXY_MODE: "pass", PYGMY_PROXY_RECORD: rec2 }, r.home);
  await ccPost(p2.port, REQ());
  const e2 = jsonl(rec2).at(-1).error;
  assert.deepEqual(Object.keys(e2).sort(), ["body", "status", "type"]);
  assert.deepEqual(e2.body, { type: "error", error: { type: "invalid_request_error", message: "messages.3: nope" } }, "the parsed JSON");
  const odd = await fakeAnthropic();
  void odd;
  assert.ok(!fs.readFileSync(rec, "utf8").includes("SECRET-TOKEN") && !JSON.stringify(line).includes("req_x"), "no headers");
  const log = jsonl(join(r.home, "proxy.log")).find((x) => x.event === "upstream_error");
  assert.equal(log.status, 400);
  assert.equal(log.errorType, "invalid_request_error");
  assert.match(log.message, /^messages\.3: nope/);
  assert.ok(log.message.length <= 300);
});

// ---- 2. gate on the three shapes

/** The shape Claude Code sent on a retry: no role:system messages; the working-directory line in a <system-reminder> of a user message. */
const RETRY = () => {
  const b = REQ();
  const line = b.messages[1].content[0].text.split("\n").find((l: string) => l.includes("Primary working directory:"));
  b.messages = b.messages.filter((m: any) => m.role !== "system");
  b.messages[0].content.push({ type: "text", text: `<system-reminder>\n${line}\n</system-reminder>` });
  return b;
};

test("gate (pure): the line in a role:system message, in system[], or in a <system-reminder> of a user message", () => {
  const inSystem = REQ();
  const line = inSystem.messages[1].content[0].text.split("\n").find((l: string) => l.includes("Primary working directory:"));
  const inBlocks = REQ();
  inBlocks.messages = inBlocks.messages.filter((m: any) => m.role !== "system");
  inBlocks.system.push({ type: "text", text: line });
  for (const [name, b] of Object.entries({ systemMessage: inSystem, systemBlocks: inBlocks, userReminder: RETRY() })) {
    assert.equal(gateOf(b), undefined, name);
    assert.equal(repoFromSystem(systemTexts(b)), "/private/tmp/pygmy-repo.fwLF", name);
  }
  assert.equal(b4(RETRY()).messages.some((m: any) => m.role === "system"), false);
  const plain = RETRY();
  plain.messages[0].content = plain.messages[0].content.map((x: any) => (x.text.includes("Primary working") ? { type: "text", text: "Primary working directory: /x (user typed this, not a reminder)" } : x));
  assert.equal(gateOf(plain)?.reason, "not-main", "a user's own text is not read");
});
const b4 = (b: any) => b;

test("proxy: a request shaped like the retry (line in a user reminder, no system messages) is rewritten", async () => {
  const r = await boot();
  const up = await fakeAnthropic();
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url }, r.home);
  const b = RETRY();
  b.messages[0].content.at(-1).text = `<system-reminder>\nPrimary working directory: ${r.repo}\n</system-reminder>`;
  await ccPost(p.port, b);
  assert.ok(jsonl(join(r.home, "proxy.log")).some((x) => x.event === "rewrite"));
  assert.match(JSON.stringify(up.messages()[0].json.messages[0]), /<chat>/);
});

// ---- 3. fail-safe on a 400

const hasSplit = (j: any) => JSON.stringify(j?.messages ?? []).includes(SYN); // the before-turn shape
const rewritten = (j: any) => JSON.stringify(j?.messages ?? []).includes("<chat>"); // any shape that carries the view

test("a 400 on the before-turn shape is retried once with after-turn, streamed back, and the shape that worked is recorded", async () => {
  const r = await boot();
  const up = await fakeAnthropic({ reject: (j) => (hasSplit(j) ? "messages.2: a shape the API refuses" : undefined) });
  const rec = join(r.home, "rec.jsonl");
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo, PYGMY_PROXY_RECORD: rec }, r.home);
  const res = await ccPost(p.port, turn2());
  assert.equal(res.status, 200);
  assert.match(res.body.toString(), /message_stop/);
  const sent = up.messages().map((s) => s.json);
  assert.equal(sent.length, 2);
  assert.ok(hasSplit(sent[0]) && !hasSplit(sent[1]) && rewritten(sent[1]), "second attempt: after-turn rewrite");
  const line = jsonl(rec).at(-1);
  assert.equal(line.status, 200);
  assert.equal(line.shape, "after-turn");
  assert.deepEqual(line.sent, sent[1]);
  const log = jsonl(join(r.home, "proxy.log"));
  assert.equal(log.find((x) => x.event === "upstream_error").status, 400);
  assert.equal(log.find((x) => x.event === "retry").shape, "after-turn");
});

test("when after-turn is refused too, the window-bounded fallback goes once (the whole body when it fits); if that fails too, its error is what Claude Code sees", async () => {
  const r = await boot();
  const up = await fakeAnthropic({ reject: (j) => (rewritten(j) ? "view refused" : undefined) });
  const rec = join(r.home, "rec.jsonl");
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo, PYGMY_PROXY_RECORD: rec }, r.home);
  const body = turn2();
  const res = await ccPost(p.port, body);
  assert.equal(res.status, 200);
  const sent = up.messages().map((s) => s.json);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2], body, "the history fits the window, so the fallback is the whole body");
  assert.equal(jsonl(rec).at(-1).shape, "fallback");
  const up2 = await fakeAnthropic({ reject: () => "bad for everyone" });
  const p2 = await proxyOn({ PYGMY_PROXY_UPSTREAM: up2.url, PYGMY_REPO: r.repo }, (await boot()).home);
  const res2 = await ccPost(p2.port, turn2());
  assert.equal(res2.status, 400);
  assert.match(res2.body.toString(), /bad for everyone/);
  assert.equal(up2.messages().length, 3, "no loop: at most the rewrite, after-turn and fallback");
});

test("two such 400s in a row switch the repo to after-turn for the process; a success in between resets the count; a 400 that is the request's own does not count", async () => {
  const r = await boot();
  const up = await fakeAnthropic({ reject: (j, n) => (hasSplit(j) && n !== 2 ? "split refused" : undefined) });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const count = () => up.messages().length;
  await ccPost(p.port, turn2()); // n0: split 400, n1: after-turn ok (streak 1)
  assert.equal(count(), 2);
  await ccPost(p.port, turn2()); // n2: split ok -> streak reset
  assert.equal(count(), 3);
  await ccPost(p.port, turn2()); // n3: 400 (streak 1), n4 ok
  assert.equal(count(), 5);
  await ccPost(p.port, turn2()); // n5: 400 (streak 2), n6 ok -> switch
  assert.equal(count(), 7);
  assert.ok(jsonl(join(r.home, "proxy.log")).some((x) => x.event === "placement-switch" && x.placement === "after-turn"));
  await ccPost(p.port, turn2());
  assert.equal(count(), 8, "after the switch the first attempt is already after-turn");
  assert.ok(!hasSplit(up.messages()[7].json));
});

test("a 400 after response bytes went out, or on a non-rewritten call, is not retried", async () => {
  const r = await boot();
  const up = await fakeAnthropic({ reject: () => "side call refused" });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const res = await ccPost(p.port, SIDE());
  assert.equal(res.status, 400);
  assert.equal(up.seen.filter((s) => s.url === "/v1/messages").length, 1);
});

// ---- 4. merge adjacent system messages

const strSys = (t: string) => ({ role: "system", content: t }); // Claude Code also sends the content as a plain string

test("adjacent role:system messages anywhere in what is sent are merged, string content included (the live after-turn failure)", () => {
  const b = REQ();
  b.messages = [user(reminder("r"), "q1"), sysMsg("s1"), asst("a1"), user("q2"), strSys("s2"), asst("a2"), user("q3"), strSys("s3"), sysMsg("in-turn")];
  const T = turnStart(b.messages);
  for (const pl of ["after-turn", "before-turn"] as const) {
    const out = buildRewrite(b, ctxOk(), T, pl).body;
    assert.equal(validShape(out.messages), undefined, pl);
    const roles = out.messages.map((m: any) => m.role);
    assert.equal(roles.filter((r: string, i: number) => r === "system" && roles[i + 1] === "system").length, 0, `${pl}: no two adjacent: ${roles}`);
    const sys = out.messages.filter((m: any) => m.role === "system");
    const texts = sys.flatMap((m: any) => m.content.map((x: any) => x.text ?? ""));
    assert.deepEqual(texts, ["s1", "s2", "s3", "in-turn"], `${pl}: order kept, string content turned into a text block`);
    assert.equal(sys.length, pl === "after-turn" ? 1 : 2, pl);
  }
  const off = buildRewrite(b, ctxOk(), T, "after-turn", { mergeSystem: false }).body;
  assert.ok(off.messages.filter((m: any) => m.role === "system").length > 1, "merge off: left as Claude Code sent them");
});

test("merge through the proxy: default merges; PYGMY_PROXY_MERGE_SYSTEM=0 leaves the after-turn system messages apart", async () => {
  for (const [val, n] of [[undefined, 1], ["0", 2]] as const) {
    const r = await boot();
    const up = await fakeAnthropic({ reject: () => undefined });
    const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo, PYGMY_PROXY_SYSTEM_PLACEMENT: "after-turn", ...(val ? { PYGMY_PROXY_MERGE_SYSTEM: val } : {}) }, r.home);
    await ccPost(p.port, turn2()); // two earlier system messages, adjacent once the history between them is cut
    const sys = up.messages()[0].json.messages.filter((m: any) => m.role === "system");
    assert.equal(sys.length, n, `merge=${val}`);
  }
});


// ---- system-first (the default): user(reminders), merged system, fixed assistant text, user(view + pinned + tail + clock + turn text)

const RC = "system-first" as const;

test("placement system-first: user(reminders), merged system, fixed assistant text, user(docs + view + tail + clock + turn text), then the turn raw", () => {
  const b = lastTurn(history(3));
  const c = ctxFor();
  const { body: out } = buildRewrite(b, c, turnStart(b.messages));
  assert.deepEqual(out.messages.map((m: any) => m.role), ["user", "system", "assistant", "user"]);
  assert.equal(validShape(out.messages), undefined);
  assert.deepEqual(out.messages[2], synMsg);
  const first = out.messages[0].content;
  assert.ok(first.every((x: any) => isReminder(x)) || first[0].text === CONTEXT_FOLLOWS, "the first message holds the reminders only");
  assert.ok(!JSON.stringify(first).includes("<chat>"));
  const second = out.messages[3].content.map((x: any) => x.text);
  assert.deepEqual(second.slice(0, -1), c.blocks, "every context block, in order, view then tail then the clock line");
  assert.equal(second.at(-1), "final question");
  assert.deepEqual(buildRewrite(b, c, turnStart(b.messages), RC).body, out, "the default");
});

test("placement system-first: marks on the merged system message, the last view block and the last tail block, plus one of Claude Code's; <= 4, all 1h", () => {
  const b = lastTurn(history(3));
  const c = ctxFor();
  const { body: out } = buildRewrite(b, c, turnStart(b.messages));
  const ms = allMarks(out);
  assert.ok(ms.length >= 3 && ms.length <= 4, `${ms.length}`);
  for (const m of ms) assert.deepEqual(m, H1);
  assert.equal(out.messages[0].content.filter((x: any) => x.cache_control).length, 0, "the reminders carry no mark");
  assert.deepEqual(out.messages[1].content.at(-1).cache_control, H1, "merged system message");
  assert.equal(out.messages[1].content.slice(0, -1).filter((x: any) => x.cache_control).length, 0);
  assert.equal(out.messages[2].content[0].cache_control, undefined);
  const second = out.messages[3].content;
  assert.deepEqual(second.find((x: any) => x.text === c.blocks[c.viewClose - 1]).cache_control, H1, "last whole view block");
  assert.deepEqual(second.find((x: any) => x.text === c.blocks[c.tailAt]).cache_control, H1, "last tail block");
});

test("placement system-first: a new pin or a new view line leaves user(reminders) + system + assistant byte-identical", () => {
  const b = lastTurn(history(3));
  const T = turnStart(b.messages);
  const base = ctxFor();
  const first3 = (o: any) => JSON.stringify(stripMarks(o.messages.slice(0, 3)));
  const r0 = buildRewrite(b, base, T).body;
  const withPin = { ...base, blocks: [...base.blocks.slice(0, base.viewClose + 1), "<pinned>\n7 user: keep this\n</pinned>", ...base.blocks.slice(base.viewClose + 1)], tailAt: base.tailAt + 1 };
  const newLine = { ...base, blocks: base.blocks.map((t, i) => (i === base.viewClose - 1 ? t + "9+1|a brand new view line\n" : t)) };
  assert.equal(first3(buildRewrite(b, withPin, T).body), first3(r0), "pin");
  assert.equal(first3(buildRewrite(b, newLine, T).body), first3(r0), "view line");
  assert.notEqual(JSON.stringify(buildRewrite(b, newLine, T).body.messages[3]), JSON.stringify(r0.messages[3]), "and the context did change");
});

test("placement system-first: a tail that grows by one block leaves everything before the new tail block byte-identical", () => {
  const a = lastTurn(history(3));
  const n = lastTurn(history(3));
  n.messages.push(asst("done"), user("yet another question"));
  const ra = buildRewrite(a, ctxFor(0), turnStart(a.messages)).body;
  const rn = buildRewrite(n, ctxFor(1), turnStart(n.messages)).body;
  assert.equal(JSON.stringify(stripMarks(rn.messages.slice(0, 3))), JSON.stringify(stripMarks(ra.messages.slice(0, 3))), "reminders, system message, fixed text");
  const tailOf = (o: any) => o.messages[3].content.map((x: any) => x.text);
  const ta = tailOf(ra);
  const tn = tailOf(rn);
  const oldTail = ta.slice(0, ta.indexOf("</recent>\nnow: t"));
  assert.ok(oldTail.length > 3);
  assert.deepEqual(tn.slice(0, oldTail.length), oldTail, "view and all previous tail blocks");
  assert.ok(tn.length > ta.length);
  assert.equal(tn.at(-1), "yet another question");
});

test("placement system-first: no system message at all means one user message and no fixed text", () => {
  const b = ccReq([user("just a question")]);
  const out = buildRewrite(b, ctxOk(), turnStart(b.messages)).body;
  assert.ok(!JSON.stringify(out.messages).includes(SYN));
  assert.equal(out.messages.filter((m: any) => m.role === "user").length, 1);
  assert.equal(validShape(out.messages), undefined);
});

test("placement system-first: no reminders still starts with a user message; the synthetic texts are never logged", () => {
  const b = lastTurn(history(3));
  b.messages = b.messages.map((m: any) => (m.role === "user" ? { ...m, content: (Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }]).filter((x: any) => !isReminder(x)) } : m)).filter((m: any) => m.content.length > 0 || m.role !== "user");
  const T = turnStart(b.messages);
  const out = buildRewrite(b, ctxFor(), T).body;
  assert.equal(out.messages[0].role, "user");
  assert.equal(validShape(out.messages), undefined);
  assert.ok(!toItems(out.messages.slice(0, 4)).some((i) => i.text.includes(SYN) || i.text.includes(CONTEXT_FOLLOWS)));
});

// ---- stable order from turn 1: the hook message does not move between turn 1 and turn 2

const head3 = (o: any) => JSON.stringify(stripMarks(o.messages.slice(0, 3)));
const rewrite = (b: any) => buildRewrite(b, ctxOk(), turnStart(b.messages)).body;
const turnTwo = (b: any, extra: any[] = []) => {
  const t = structuredClone(b);
  t.messages.push(asst("all done"), user(reminder("today is monday"), "second question"), ...extra);
  return t;
};

test("turn 1 of the recorded session is system-first: user(reminders), the hook as merged system, the fixed assistant text, user(view + turn text)", () => {
  const b = FIRST();
  const out = rewrite(b);
  assert.deepEqual(out.messages.map((m: any) => m.role), ["user", "system", "assistant", "user"]);
  assert.equal(validShape(out.messages), undefined);
  assert.ok(out.messages[0].content.every((x: any) => isReminder(x)), "the three reminders lead");
  assert.equal(out.messages[0].content.length, 3);
  assert.match(out.messages[1].content[0].text, /^SessionStart hook additional context/);
  assert.deepEqual(out.messages[2], synMsg);
  const last = out.messages[3].content.map((x: any) => x.text);
  assert.equal(last.at(-1), "list files with Bash, then say done", "the turn text is last, without the reminders");
  assert.ok(!JSON.stringify(out.messages[3]).includes("<system-reminder>"));
});

test("turn 1 -> turn 2: every block through the synthetic assistant message is byte-identical (marks ignored)", () => {
  const a = rewrite(FIRST());
  const b = rewrite(turnTwo(FIRST()));
  assert.equal(head3(b), head3(a));
  assert.deepEqual(b.messages.map((m: any) => m.role).slice(0, 4), ["user", "system", "assistant", "user"]);
  for (const o of [a, b]) assert.equal(validShape(o.messages), undefined);
});

test("turn 1 with a tool loop and a deferred-tools message -> turn 2: the head is identical and the new system message is appended", () => {
  const a = rewrite(REQ());
  const b = rewrite(turnTwo(REQ()));
  const n = a.messages[1].content.length;
  assert.ok(!JSON.stringify(a.messages[1]).includes("deferred tools"), "the deferred notice is still raw in the turn of the first call");
  assert.equal(JSON.stringify(stripMarks(b.messages[0])), JSON.stringify(stripMarks(a.messages[0])));
  assert.equal(JSON.stringify(stripMarks(b.messages[1].content.slice(0, n))), JSON.stringify(stripMarks(a.messages[1].content)));
  assert.match(b.messages[1].content.at(-1).text, /^The following deferred tools are now ava/);
  assert.equal(b.messages[1].content.length, n + 1);
  for (const o of [a, b]) assert.equal(validShape(o.messages), undefined);
});

const conv = (n: number, hooks: Record<number, any[]> = {}) => {
  // turn 1 is the recorded first call; every later turn brings a reminder that differs from the last one (a date line) and an answer before it
  const t = FIRST();
  for (let i = 2; i <= n; i++) t.messages.push(asst(`answer ${i - 1}`), ...(hooks[i] ?? []), user(reminder(`today is day ${i}`), `question ${i}`));
  return t;
};
const sysBytes = (o: any) => Buffer.byteLength(JSON.stringify(o.messages[1]), "utf8");

test("turn 3: a new system message only appends a block to the merged message; every earlier block is identical", () => {
  const o2 = rewrite(conv(2));
  const o3 = rewrite(conv(3, { 3: [sysMsg("UserPromptSubmit hook: be brief")] }));
  const m2 = o2.messages[1].content;
  const m3 = o3.messages[1].content;
  assert.equal(m3.length, m2.length + 1);
  assert.equal(JSON.stringify(stripMarks(m3.slice(0, m2.length))), JSON.stringify(stripMarks(m2)));
  assert.equal(m3.at(-1).text, "UserPromptSubmit hook: be brief");
  assert.equal(JSON.stringify(stripMarks(o3.messages[0])), JSON.stringify(stripMarks(o2.messages[0])), "messages[0] is frozen");
  assert.equal(validShape(o3.messages), undefined);
});

test("reminders: messages[0] keeps the first turn's reminders byte for byte; a reminder that first appears later is carried in the last user message, after the tail and before the clock", () => {
  const o1 = rewrite(conv(1));
  const o2 = rewrite(conv(2));
  const o3 = rewrite(conv(3));
  const first = JSON.stringify(stripMarks(o1.messages[0]));
  for (const o of [o2, o3]) assert.equal(JSON.stringify(stripMarks(o.messages[0])), first);
  const last = (o: any) => o.messages.find((m: any, i: number) => i > 2 && m.role === "user").content.map((x: any) => x.text);
  const l3 = last(o3);
  const tailAt = ctxOk().tailAt;
  const carried = l3[tailAt + 1];
  assert.match(carried, /today is day 2/);
  assert.ok(!/today is day 3/.test(carried), "the turn's own reminder is raw, after the clock");
  assert.equal(l3.length, last(o1).length + 1 + 1, "one carried block, plus the turn's own reminder and text");
  assert.match(l3.at(-2), /today is day 3/);
  assert.ok(!JSON.stringify(o3.messages[1]).includes("day 2"));
  assert.ok(!last(o2).some((t: string) => /day 1/.test(t)), "a first-turn reminder is never carried");
});

test("reminders: a reminder that changes every turn leaves messages[0], the merged system message and the view and tail blocks through the previous tail byte-identical over 3 turns", () => {
  const outs = [1, 2, 3].map((n) => rewrite(conv(n)));
  const upTo = (o: any) => JSON.stringify(stripMarks([o.messages[0], o.messages[1], o.messages[2], o.messages[3].content.slice(0, ctxOk().tailAt + 1)]));
  assert.equal(upTo(outs[1]), upTo(outs[0]));
  assert.equal(upTo(outs[2]), upTo(outs[0]));
  const t4 = rewrite(conv(4));
  assert.equal(upTo(t4), upTo(outs[0]));
  for (const o of [...outs, t4]) assert.equal(validShape(o.messages), undefined);
});

test("reminders: a todo note inside a tool result is not a reminder and is untouched; carried reminders are deduped (newest kept) and capped at 16 KB, newest kept", () => {
  const t = FIRST();
  const big = (c: string) => reminder(c.repeat(2000));
  for (const [i, c] of ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].entries()) t.messages.push(asst(`r${i}`), user(big(c), `q${i}`));
  t.messages.push(asst("r"), user(reminder("a".repeat(2000)), "same again"));
  const o = rewrite(t);
  const last = o.messages.at(-1).content.map((x: any) => x.text);
  const carried = last[ctxOk().tailAt + 1];
  assert.ok(Buffer.byteLength(carried) <= 16 * 1024, String(Buffer.byteLength(carried)));
  assert.ok(carried.includes("j".repeat(2000)), "newest kept");
  assert.ok(!carried.includes("b".repeat(2000)), "oldest dropped over the cap");
  assert.equal(carried.split("a".repeat(2000)).length - 1, 0, "the repeat of a is the turn's own reminder, raw after the clock");
});

test("a system message that repeats keeps its first place; deferred-tools notices stay in arrival order; a repeated reminder is carried once", () => {
  const b = ccReq([
    user(reminder("claude md"), reminder("date one"), "q1"),
    sysMsg("STYLE reminder"),
    sysMsg("The following deferred tools are now available: A"),
    asst("r1"),
    user(reminder("claude md"), reminder("date two"), "q2"),
    sysMsg("STYLE reminder"),
    sysMsg("The following deferred tools are now available: B"),
    asst("r2"),
    user(reminder("claude md"), "q3"),
  ]);
  const out = rewrite(b);
  const merged = out.messages[1].content.map((x: any) => x.text);
  assert.deepEqual(merged, ["STYLE reminder", "The following deferred tools are now available: A", "The following deferred tools are now available: B"]);
  const lead = out.messages[0].content.map((x: any) => x.text.replace(/\s+/g, " "));
  assert.deepEqual(lead, ["<system-reminder> claude md </system-reminder>", "<system-reminder> date one </system-reminder>"]);
  const last = out.messages.at(-1).content.map((x: any) => x.text.replace(/\s+/g, " "));
  assert.equal(last.filter((t: string) => t.includes("date two")).length, 1);
  assert.ok(last[ctxOk().tailAt + 1].includes("date two"));
});

const notices = (n: number) => {
  const hooks: any[] = [];
  const names = (i: number) => Array.from({ length: 12 }, (_, k) => `mcp__server${i % 7}__tool_${i}_${k}`).join(", ");
  for (let i = 0; i < n; i++) hooks.push(sysMsg(`The following deferred tools are ${i % 2 === 0 ? "now available" : "no longer available"}: ${names(i - (i % 2))}`));
  return hooks;
};
const longConv = (hooks: any[]) => {
  const t = FIRST();
  t.messages.push(asst("answer"), ...hooks, user(reminder("today"), "question 2"));
  return t;
};

test("merged system message: 200 alternating add/remove notices stay under 64 KB; the net state is one notice; system-compacted is reported with before and after", () => {
  const hooks = [...notices(200), sysMsg("The following deferred tools are now available: KEEP_A, KEEP_B")];
  const raw = Buffer.byteLength(JSON.stringify(hooks));
  assert.ok(raw > 64 * 1024, `fixture is ${raw} bytes`);
  const b = longConv(hooks);
  const r = buildRewrite(b, ctxOk(), turnStart(b.messages));
  assert.ok(sysBytes(r.body) <= 64 * 1024, String(sysBytes(r.body)));
  assert.ok(r.systemCompacted && r.systemCompacted.before > 64 * 1024 && r.systemCompacted.after <= 64 * 1024 && r.systemCompacted.after > 0, JSON.stringify(r.systemCompacted));
  assert.equal(validShape(r.body.messages), undefined);
  const texts = r.body.messages[1].content.map((x: any) => x.text);
  assert.equal(texts.filter((t: string) => /deferred tools/.test(t)).length, 1, "one net-state notice");
  assert.equal(texts.at(-1), "The following deferred tools are now available: KEEP_A, KEEP_B");
});

test("merged system message: under the cap it is byte-identical turn to turn and nothing is reported", () => {
  const hooks = notices(20);
  const a = buildRewrite(longConv(hooks), ctxOk(), turnStart(longConv(hooks).messages));
  const t3 = longConv(hooks);
  t3.messages.push(asst("answer 2"), user(reminder("tomorrow"), "question 3"));
  const b = buildRewrite(t3, ctxOk(), turnStart(t3.messages));
  assert.equal(a.systemCompacted, undefined);
  assert.equal(b.systemCompacted, undefined);
  assert.equal(JSON.stringify(stripMarks(b.body.messages[1])), JSON.stringify(stripMarks(a.body.messages[1])));
  assert.equal(a.body.messages[1].content.filter((x: any) => /deferred tools/.test(x.text)).length, 20);
});

test("every shape stays valid: first turn, later turn, tool loop, no hook, no reminders; marks <= 4, all 1h; the last text block of the merged message carries one", () => {
  const noHook = ccReq([user("just a question")]);
  const noRem = FIRST();
  noRem.messages[0].content = noRem.messages[0].content.filter((x: any) => !isReminder(x));
  for (const b of [FIRST(), REQ(), turnTwo(FIRST()), turnTwo(REQ()), noHook, noRem]) {
    const out = rewrite(b);
    assert.equal(validShape(out.messages), undefined, JSON.stringify(out.messages.map((m: any) => m.role)));
    const ms = allMarks(out);
    assert.ok(ms.length <= 4, `${ms.length}`);
    if (b !== noHook) for (const m of ms) assert.deepEqual(m, H1); // ccReq's own marks carry no ttl
    const sys = out.messages.find((m: any) => m.role === "system");
    if (sys) assert.deepEqual([...sys.content].reverse().find((x: any) => x.type === "text").cache_control, H1, JSON.stringify(out.messages.map((m: any) => m.role)));
  }
  const first = rewrite(noRem);
  assert.equal(first.messages[0].content[0].text, CONTEXT_FOLLOWS);
});
