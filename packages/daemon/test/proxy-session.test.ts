// S1 (session-seeded keys), S2 (keys ignore system messages), C3 (the last turn is stored at its end).
import test from "node:test";
import assert from "node:assert/strict";
import { boot } from "./helpers.ts";
import { ccPost, fakeAnthropic, proxyOn, until2 } from "./proxy-helpers.ts";
import { ccReq, asst, sysMsg, toolResult, toolUse, user } from "./fixtures.ts";
import { sessionOf, toItems } from "../src/anthropic.ts";
import { usageSink } from "../src/proxy.ts";

const sess = (id: string) => ({ metadata: { user_id: JSON.stringify({ device_id: "d", session_id: id }) } });
const keys = (m: any[], seed?: string) => toItems(m, seed).map((i) => i.key);

test("sessionOf: session_id from the JSON user_id, from the older user_..._session_ form, else undefined", () => {
  assert.equal(sessionOf(ccReq([user("x")], "/r", sess("11111111-2222-3333-4444-555555555555"))), "11111111-2222-3333-4444-555555555555");
  assert.equal(sessionOf(ccReq([user("x")])), "11111111-2222-3333-4444-555555555555");
  assert.equal(sessionOf({ messages: [user("x")] }), undefined);
  assert.equal(sessionOf({ metadata: { user_id: "garbage" }, messages: [] }), undefined);
});

test("keys: the seed changes every key; the same history with the same seed gives the same keys", () => {
  const m = [user("fix tests"), asst("ok"), user("go")];
  assert.deepEqual(keys(m, "A"), keys(m, "A"));
  assert.ok(keys(m, "A").every((k, i) => k !== keys(m, "B")[i]));
  assert.ok(keys(m, "A").every((k, i) => k !== keys(m)[i]));
});

test("S2: keys count user and assistant messages only: a system message inserted or removed earlier re-keys nothing", () => {
  const a = [user("q1"), sysMsg("hook"), asst("a1"), user("q2"), asst("a2"), user("q3")];
  const b = [user("q1"), sysMsg("hook"), sysMsg("more"), asst("a1"), sysMsg("notice"), user("q2"), asst("a2"), user("q3")];
  const c = [user("q1"), asst("a1"), user("q2"), asst("a2"), user("q3")];
  assert.deepEqual(keys(a, "S"), keys(b, "S"));
  assert.deepEqual(keys(a, "S"), keys(c, "S"));
  assert.deepEqual(toItems(b).map((i) => i.msg), [0, 3, 5, 6, 7], "msg stays the index into the request");
});

const proxyRig = async () => {
  const r = await boot();
  const up = await fakeAnthropic({ stops: ["end_turn", "end_turn", "end_turn", "end_turn", "end_turn", "end_turn"] });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const h = r.d.chat(r.repo);
  const texts = () => Array.from({ length: h.count }, (_, i) => h.readMessage(i)!.text);
  const settle = () => new Promise((ok) => setTimeout(ok, 150));
  return { r, up, p, h, texts, settle };
};

test("S1: two sessions that start the same way keep separate chains; their turn contexts are not shared", async () => {
  const { up, p, texts, settle } = await proxyRig();
  await ccPost(p.port, ccReq([user("fix tests"), asst("ack A"), user("A1")], "/x", sess("aaaaaaaa-0000-0000-0000-000000000001")));
  await ccPost(p.port, ccReq([user("fix tests"), asst("ack B"), user("B1")], "/x", sess("bbbbbbbb-0000-0000-0000-000000000002")));
  await settle();
  assert.equal(p.stats.context, 2, "one context per session's turn");
  const t = texts();
  assert.equal(t.filter((x) => x === "fix tests").length, 2, "both first messages: the sessions were answered differently, so their chains differ");
  assert.ok(t.includes("ack A") && t.includes("ack B"));
  assert.ok(!t.includes("B1") || t.indexOf("B1") > t.lastIndexOf("ack B") - 1);
  assert.equal(up.messages().length, 2);
  // the same session twice in a row (a tool loop): one context
  const before = p.stats.context;
  const turn = [user("q"), asst(toolUse("t1", "ls")), user(toolResult("t1", "x"))];
  await ccPost(p.port, ccReq(turn.slice(0, 1), "/x", sess("cccccccc-0000-0000-0000-000000000003")));
  await ccPost(p.port, ccReq(turn, "/x", sess("cccccccc-0000-0000-0000-000000000003")));
  assert.equal(p.stats.context - before, 1);
});

test("S1: without a session id the chain is seeded from the first user message and the time it was first seen", async () => {
  const { p, texts, settle } = await proxyRig();
  const noSess = (m: any[]) => ({ ...ccReq(m, "/x"), metadata: undefined });
  await ccPost(p.port, noSess([user("same start"), asst("one"), user("go")]));
  await ccPost(p.port, noSess([user("same start"), asst("one"), user("go"), asst("two"), user("again")]));
  await settle();
  assert.equal(texts().filter((x) => x === "same start").length, 1, "the same conversation resent: logged once");
});

test("S2: a system message that appears earlier on a later request does not log anything again", async () => {
  const r = await boot();
  const up = await fakeAnthropic({ stops: ["tool_use", "tool_use"] });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const h = r.d.chat(r.repo);
  const texts = () => Array.from({ length: h.count }, (_, i) => h.readMessage(i)!.text);
  const settle = () => new Promise((ok) => setTimeout(ok, 150));
  await ccPost(p.port, ccReq([user("q1"), sysMsg("hook"), asst("a1"), user("q2")]));
  await settle();
  assert.deepEqual(texts(), ["q1", "a1"]);
  await ccPost(p.port, ccReq([user("q1"), sysMsg("hook"), sysMsg("new notice"), asst("a1"), user("q2"), asst("a2"), user("q3")]));
  await settle();
  assert.deepEqual(texts(), ["q1", "a1", "q2", "a2"], "q1 and a1 are not logged again");
});

test("C3: a single-turn -p session ends with its user message and the answer in the store", async () => {
  const { p, texts } = await proxyRig();
  await ccPost(p.port, ccReq([user("what is 2+2")]));
  await until2(() => texts().length === 2);
  assert.deepEqual(texts(), ["what is 2+2", "héllo"]);
});

test("C3: the next turn of a resumed session adds nothing twice; a tool_use stop persists nothing; the final call persists the whole turn", async () => {
  const r = await boot();
  const up = await fakeAnthropic({ stops: ["end_turn", "tool_use", "end_turn", "end_turn"] });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const h = r.d.chat(r.repo);
  const texts = () => Array.from({ length: h.count }, (_, i) => h.readMessage(i)!.text);
  const settle = () => new Promise((ok) => setTimeout(ok, 200));
  await ccPost(p.port, ccReq([user("hi")]));
  await until2(() => h.count === 2);
  await ccPost(p.port, ccReq([user("hi"), asst("héllo"), user("run ls")]));
  await settle();
  assert.equal(h.count, 2, "the next turn's request re-sends 'hi' and the answer: nothing is added twice, its own turn waits for its end");
  // the call above stopped with tool_use: nothing of this turn yet
  await ccPost(p.port, ccReq([user("hi"), asst("héllo"), user("run ls"), asst(toolUse("t1", "ls")), user(toolResult("t1", "a b"))]));
  await until2(() => h.count === 6);
  const t = texts();
  assert.equal(t[2], "run ls");
  assert.match(t[3], /Bash/);
  assert.equal(t[5], "héllo", "the answer of the final call");
  await ccPost(p.port, ccReq([user("hi"), asst("héllo"), user("run ls"), asst(toolUse("t1", "ls")), user(toolResult("t1", "a b")), asst("héllo"), user("bye")]));
  await until2(() => h.count === 8);
  await settle();
  assert.deepEqual(texts().slice(0, 6), t, "the resumed request carries the same messages: nothing added twice");
  assert.deepEqual(texts().slice(6), ["bye", "héllo"], "only the new turn is added, at its end");
});

test("usageSink collects the assistant content of a stream: text and tool_use, no thinking", async () => {
  const ev = (t: string, d: any) => `event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`;
  const sse =
    ev("message_start", { message: { usage: { input_tokens: 1 } } }) +
    ev("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "" } }) +
    ev("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "secret thought" } }) +
    ev("content_block_start", { index: 1, content_block: { type: "text", text: "" } }) +
    ev("content_block_delta", { index: 1, delta: { type: "text_delta", text: "Hel" } }) +
    ev("content_block_delta", { index: 1, delta: { type: "text_delta", text: "lo" } }) +
    ev("content_block_start", { index: 2, content_block: { type: "tool_use", id: "tu9", name: "Bash", input: {} } }) +
    ev("content_block_delta", { index: 2, delta: { type: "input_json_delta", partial_json: '{"command"' } }) +
    ev("content_block_delta", { index: 2, delta: { type: "input_json_delta", partial_json: ': "ls"}' } }) +
    ev("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } });
  const s = usageSink("text/event-stream", "");
  for (let i = 0; i < sse.length; i += 41) s.write(Buffer.from(sse.slice(i, i + 41)));
  const u = await s.end();
  assert.equal(u?.stop, "tool_use");
  assert.deepEqual(s.content(), [
    { type: "text", text: "Hello" },
    { type: "tool_use", id: "tu9", name: "Bash", input: { command: "ls" } },
  ]);
  const j = usageSink("application/json", "");
  j.write(Buffer.from(JSON.stringify({ content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "plain" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } })));
  await j.end();
  assert.deepEqual(j.content(), [{ type: "text", text: "plain" }]);
});

// ---- N1, N2

import { chainSeed } from "../src/anthropic.ts";

test("N1: an answer that streamed as 'héllo' and is resent as 'héllo\\n' (or with other whitespace) is one pygmy item", () => {
  const k = (a: string) => toItems([user("q"), asst(a), user("next")], chainSeed([user("q"), asst(a)])).map((i) => i.key);
  assert.deepEqual(k("héllo"), k("héllo\n"));
  assert.deepEqual(k("héllo  there\n\n"), k("héllo there"));
  assert.notDeepEqual(k("héllo"), k("hello"));
});

test("N1: the stored streamed answer and the resend with a trailing newline add nothing", async () => {
  const r = await boot();
  const up = await fakeAnthropic({ stops: ["end_turn", "tool_use"] });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const h = r.d.chat(r.repo);
  const texts = () => Array.from({ length: h.count }, (_, i) => h.readMessage(i)!.text);
  await ccPost(p.port, ccReq([user("what is 2+2")]));
  await until2(() => h.count === 2);
  await ccPost(p.port, ccReq([user("what is 2+2"), asst("héllo\n"), user("and 3+3")]));
  await new Promise((ok) => setTimeout(ok, 200));
  assert.deepEqual(texts(), ["what is 2+2", "héllo"]);
});

test("N2: the chain is seeded from the first user text and the first answer, not the session id: a new session id over the same history appends nothing", async () => {
  const r = await boot();
  const up = await fakeAnthropic({ stops: ["tool_use", "tool_use", "tool_use"] });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const h = r.d.chat(r.repo);
  const m = [user("fix tests"), asst("ack"), user("go")];
  await ccPost(p.port, ccReq(m, "/x", sess("aaaaaaaa-0000-0000-0000-000000000001")));
  await until2(() => h.count === 2);
  await ccPost(p.port, ccReq(m, "/x", sess("bbbbbbbb-0000-0000-0000-000000000002")));
  await new Promise((ok) => setTimeout(ok, 200));
  assert.equal(h.count, 2, "a resumed conversation under a new session id is the same history");
});

test("C-1: chainSeed: first user text + first assistant message (text and tool_use ids), whitespace-normalised; none before an answer exists", () => {
  const a = chainSeed([user("fix tests"), asst("ack A"), user("A1")])!;
  assert.ok(a);
  assert.equal(chainSeed([user("fix tests")]), undefined, "the first request has no answer: nothing is keyed or logged yet");
  assert.equal(a, chainSeed([user(" fix   tests\n"), asst("ack  A\n"), user("other"), asst("x"), user("y")]), "later messages do not change it");
  assert.notEqual(a, chainSeed([user("fix tests"), asst("ack B"), user("A1")]));
  assert.notEqual(a, chainSeed([user("fix other"), asst("ack A"), user("A1")]));
  assert.notEqual(chainSeed([user("q"), asst(toolUse("t1", "ls")), user(toolResult("t1", "x"))]), chainSeed([user("q"), asst(toolUse("t2", "ls")), user(toolResult("t2", "x"))]), "tool_use ids count");
});

const sessionTexts = async (convs: { id: string; msgs: any[] }[], stops = ["tool_use"]) => {
  const r = await boot();
  const up = await fakeAnthropic({ stops: convs.map(() => stops[0]) });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const h = r.d.chat(r.repo);
  for (const c of convs) {
    await ccPost(p.port, ccReq(c.msgs, "/x", sess(c.id)));
    await new Promise((ok) => setTimeout(ok, 150));
  }
  return Array.from({ length: h.count }, (_, i) => h.readMessage(i)!.text);
};

test("C-1: the reviewer's probe: 'run the tests', 'something else', 'run the tests' in three sessions store all three, in order", async () => {
  const t = await sessionTexts([
    { id: "aaaaaaaa-0000-0000-0000-00000000000a", msgs: [user("run the tests"), asst(toolUse("a1", "npm test")), user(toolResult("a1", "ok A")), asst("ran A"), user("next A")] },
    { id: "bbbbbbbb-0000-0000-0000-00000000000b", msgs: [user("something else"), asst("ran B"), user("next B")] },
    { id: "cccccccc-0000-0000-0000-00000000000c", msgs: [user("run the tests"), asst(toolUse("c1", "npm test")), user(toolResult("c1", "ok C")), asst("ran C"), user("next C")] },
  ]);
  assert.equal(t.filter((x) => x === "run the tests").length, 2, "both sessions' first messages");
  assert.deepEqual([t.indexOf("ran A"), t.indexOf("ran B"), t.lastIndexOf("run the tests")].every((i) => i >= 0), true);
  assert.ok(t.indexOf("ran A") < t.indexOf("ran B") && t.indexOf("ran B") < t.lastIndexOf("run the tests") && t.lastIndexOf("run the tests") < t.indexOf("ran C"), "in order");
  assert.ok(t.some((x) => /ok A/.test(x)) && t.some((x) => /ok C/.test(x)));
});

test("C-1: the same first message answered differently in text is stored for both sessions", async () => {
  const t = await sessionTexts([
    { id: "aaaaaaaa-0000-0000-0000-00000000000a", msgs: [user("run the tests"), asst("answer A"), user("next A")] },
    { id: "cccccccc-0000-0000-0000-00000000000c", msgs: [user("run the tests"), asst("answer C"), user("next C")] },
  ]);
  assert.ok(t.includes("answer A") && t.includes("answer C"));
  assert.equal(t.filter((x) => x === "run the tests").length, 2, "the second session's first message is its own item, not the first session's");
});

test("C-1 documented limit: two sessions with the same first text and the same text-only first answer are one conversation to pygmy", async () => {
  const t = await sessionTexts([
    { id: "aaaaaaaa-0000-0000-0000-00000000000a", msgs: [user("run the tests"), asst("ok"), user("next A")] },
    { id: "cccccccc-0000-0000-0000-00000000000c", msgs: [user("run the tests"), asst("ok"), user("next C")] },
  ]);
  assert.deepEqual(t, ["run the tests", "ok"]);
});

test("C-1: the first request has no answer, so nothing is appended for its user message; the item arrives with the answer", async () => {
  const r = await boot();
  const up = await fakeAnthropic({ stops: ["tool_use", "end_turn"] });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const h = r.d.chat(r.repo);
  await ccPost(p.port, ccReq([user("hi there")]));
  await new Promise((ok) => setTimeout(ok, 150));
  assert.equal(h.count, 0);
  await ccPost(p.port, ccReq([user("hi there"), asst(toolUse("t1", "ls")), user(toolResult("t1", "a"))]));
  await until2(() => h.count >= 4);
  assert.equal(h.readMessage(0)!.text, "hi there");
  await ccPost(p.port, ccReq([user("hi there"), asst(toolUse("t1", "ls")), user(toolResult("t1", "a")), asst("héllo"), user("again")], "/x", {}));
  await until2(() => h.count === 6);
  const t = Array.from({ length: h.count }, (_, i) => h.readMessage(i)!.text);
  assert.deepEqual([t[0], t[2], t[3], t[4], t[5]], ["hi there", "a", "héllo", "again", "héllo"], "the resend after the turn added nothing twice; only the new turn came");
});

test("C-1: resume and fork: the same history under new session ids adds nothing; a fork adds only its new turn", async () => {
  const base = [user("fix tests"), asst("ack"), user("go"), asst("went"), user("more")];
  const t = await sessionTexts([
    { id: "aaaaaaaa-0000-0000-0000-00000000000a", msgs: base },
    { id: "bbbbbbbb-0000-0000-0000-00000000000b", msgs: base },
    { id: "cccccccc-0000-0000-0000-00000000000c", msgs: [...base.slice(0, 3), asst("a fork"), user("on")] },
  ]);
  assert.equal(t.filter((x) => x === "ack").length, 1);
  assert.equal(t.filter((x) => x === "fix tests").length, 1);
  assert.equal(t.filter((x) => x === "go").length, 1);
  assert.ok(t.includes("went") && t.includes("a fork"));
});

// ---- S-4, S-5

const pendingRig = async (o: Parameters<typeof fakeAnthropic>[0]) => {
  const r = await boot();
  const up = await fakeAnthropic(o);
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const h = r.d.chat(r.repo);
  const texts = () => Array.from({ length: h.count }, (_, i) => h.readMessage(i)!.text);
  return { r, up, p, h, texts };
};
const SID = sess("dddddddd-0000-0000-0000-00000000000d");
const later = (ms = 150) => new Promise((ok) => setTimeout(ok, ms));

for (const [name, o] of [
  ["an empty end_turn", { empty: true }],
  ["an upstream error", { reject: () => "boom" }],
] as const) {
  test(`S-4: a session that ends with no answer (${name}) still stores its user message, once; an answered resume does not duplicate it`, async () => {
    const { p, texts } = await pendingRig(o);
    await ccPost(p.port, ccReq([user("do the thing")], "/x", SID));
    await later();
    assert.deepEqual(texts(), ["do the thing"], "stored although nothing answered");
    await ccPost(p.port, ccReq([user("do the thing")], "/x", SID));
    await later();
    assert.deepEqual(texts(), ["do the thing"], "the same request again: idempotent");
  });
}

test("S-4: after a no-answer end, the same session answered later adds the answer and not the user message again", async () => {
  const r = await boot();
  const up = await fakeAnthropic({ empty: true, stops: ["end_turn", "tool_use", "tool_use"] });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  const h = r.d.chat(r.repo);
  const texts = () => Array.from({ length: h.count }, (_, i) => h.readMessage(i)!.text);
  await ccPost(p.port, ccReq([user("do the thing")], "/x", SID));
  await later();
  assert.deepEqual(texts(), ["do the thing"]);
  await ccPost(p.port, ccReq([user("do the thing"), asst("done"), user("and more")], "/x", SID));
  await later();
  assert.equal(texts().filter((x) => x === "do the thing").length, 1, "not stored twice");
  assert.ok(texts().includes("done"));
});

test("S-5: after a /rewind the same turn text over a different history gets a new context, not the stale one", async () => {
  const { p, up } = await pendingRig({ stops: ["tool_use", "tool_use"] });
  const before = p.stats.context;
  await ccPost(p.port, ccReq([user("one"), asst("héllo"), user("two"), asst("answer x"), user("go")], "/x", SID));
  await ccPost(p.port, ccReq([user("one"), asst("héllo"), user("two but different"), asst("answer y"), user("go")], "/x", SID));
  assert.equal(p.stats.context - before, 2, "a /context per history");
  assert.equal(up.messages().length, 2);
});
