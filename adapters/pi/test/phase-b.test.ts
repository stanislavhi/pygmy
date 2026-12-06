// What phase B moved onto packages/core, seen from the adapter: the plan's wait and re-plan, the budget fallback, the prefix in the budget, pi's summarizer requests.
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { PauseError } from "../../../packages/core/src/retry.ts";
import { Session, type Limits } from "../src/session.ts";
import { PLACEHOLDER } from "../../../packages/core/src/render.ts";
import { fakeEnv, tmpdir, until, type FakeEnv } from "./rig.ts";

const limits: Limits = { tailBytes: 3000, tailStep: 0, turnBytes: 100_000, viewHigh: 100_000, viewLow: 50_000, model: "anthropic/m", pinProvider: true, concurrency: 8 };
const long = (i: number, ts = 1_000) => ({ role: "user", content: `m${i} ` + "x".repeat(700), timestamp: ts + i });
const idle = (s: Session) => s.tree.pendingLeaves() + s.tree.pendingMerges() === 0 && s.tree.busyCount() === 0;
const reply = { role: "assistant", content: [{ type: "text", text: "sum" }], stopReason: "stop" };

function rig(over: Partial<Limits> = {}, gate: Promise<void> = Promise.resolve(), e: Partial<FakeEnv> = {}) {
  const dir = tmpdir("pygmy-chat-");
  const env = fakeEnv({ cwd: "/x", ...e });
  const s = Session.open(env.ctx, "k", dir, { ...limits, ...over }, (() => async () => (await gate, reply)) as any) as Session;
  assert.equal(typeof s, "object");
  return { s, dir, ...env };
}
const done = async (s: Session, dir: string) => (await s.close(), fs.rmSync(dir, { recursive: true, force: true }));

test("planTurn wait: the turn waits for the unbuilt leaves, shows 'unii: summarizing N', plans again on what was built, then clears the status", async () => {
  let open!: () => void;
  const { s, dir, ctx, status } = rig({}, new Promise<void>((r) => (open = r)));
  try {
    for (let i = 0; i < 12; i++) s.log(long(i));
    const unbuilt = s.tree.unbuiltBefore(9);
    assert.ok(unbuilt > 0, "leaves before the tail wait for the gated model");
    let settled = false;
    const turn = s.beginTurn(ctx).then((r) => ((settled = true), r));
    await until(() => status.some((t) => t?.startsWith("unii: summarizing")));
    assert.match(status.filter(Boolean)[0]!, /^unii: summarizing \d+$/);
    assert.equal(settled, false, "the turn is held while the leaves are built");
    assert.equal(s.usingView(), false, "nothing is committed before the plan is final");
    open();
    assert.equal(await turn, true);
    const text = (s as any).turn.viewMessage.content.map((b: any) => b.text).join("\n");
    assert.ok(!text.includes(PLACEHOLDER), "the second plan saw the built lines, not placeholders");
    assert.ok(s.view.end > 0 && s.view.end === s.tailStart);
    assert.equal(status.at(-1), undefined, "the status line is cleared");
    assert.equal(s.tree.unbuiltBefore(s.tailStart), 0);
  } finally {
    open();
    await done(s, dir);
  }
});

test("planTurn wait: when waiting cannot help (the view stays over high even with placeholders) the plan falls back at once and is remembered", async () => {
  let open!: () => void;
  const { s, dir, ctx, status } = rig({ viewHigh: 600, viewLow: 300 }, new Promise<void>((r) => (open = r)));
  try {
    for (let i = 0; i < 40; i++) s.log(long(i));
    assert.equal(await s.beginTurn(ctx), false);
    assert.equal(status.some((t) => t?.startsWith("unii: summarizing")), false, "no wait that cannot succeed");
    assert.match(String((s as any).refused), /^0:/, "the refusal key is kept");
    const t0 = Date.now();
    assert.equal(await s.beginTurn(ctx), false);
    assert.ok(Date.now() - t0 < 200);
  } finally {
    open();
    await done(s, dir);
  }
});

test("budget fallback: a metric line with budgetFallback:true per turn, the TOO_LARGE status, one count per streak, cleared by a turn that fits", async () => {
  const { s, dir, ctx, status } = rig({ tailBytes: 3000, turnBytes: 0 }, Promise.resolve(), { window: 20_000 });
  try {
    ctx.getSystemPrompt = () => "";
    for (let i = 0; i < 20; i++) s.log(long(i));
    await until(() => idle(s));
    const TOO = "unii: fallback, newest messages that fit sent (view, tail and turn too large for the window)";
    assert.equal(await s.beginTurn(ctx), false);
    assert.equal(await s.beginTurn(ctx), false);
    const lines = fs.readFileSync(join(dir, "metrics.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => "budgetFallback" in l); // the compactor writes its own call metrics to the same file
    assert.equal(lines.length, 2);
    for (const l of lines) assert.deepEqual({ ...l, at: "T" }, { at: "T", cacheRead: 0, cacheWrite: 0, input: 0, viewChanged: false, tailStartChanged: false, budgetFallback: true });
    assert.deepEqual(status.filter((t) => t === TOO).length, 2);
    assert.equal(s.usingView(), false);
    const d = s.describe();
    assert.ok(d.includes(TOO), "describe shows it");
    assert.match(d, /\b1 budget fallbacks/, "counted once while the streak lasts");
    ctx.model = { provider: "p", contextWindow: 1_000_000, maxTokens: 8000 };
    assert.equal(await s.beginTurn(ctx), true);
    assert.ok(!s.describe().includes(TOO), "cleared");
    assert.match(s.describe(), /\b1 budget fallbacks/);
    assert.equal(status.at(-1), undefined);
  } finally {
    await done(s, dir);
  }
});

test("split mode: the prefix bytes are part of the plan's fixed bytes (extraFixed), exactly", async () => {
  const T = Date.parse("2026-01-01T00:00:05.000Z");
  const OLD = [
    { role: "user", content: "old-q " + "q".repeat(5000), timestamp: T - 20 },
    { role: "assistant", content: [{ type: "text", text: "old-a " + "a".repeat(7000) }], timestamp: T - 10 },
  ];
  const branch = OLD.map((m, k) => ({ type: "message", id: `e${k + 1}`, timestamp: new Date(T - 10 * (2 - k)).toISOString(), message: m }));
  const proj = branch.map((e) => ({ sourceEntry: e, messages: [e.message] }));
  const failing = async (split: boolean) => {
    const { s, dir, ctx } = rig({ turnBytes: 0 }, Promise.resolve(), { window: 20_000, branch: () => branch, projection: () => proj });
    try {
      ctx.getSystemPrompt = () => "";
      if (split) assert.ok(typeof s.enterSplit() === "object");
      for (let i = 0; i < 20; i++) s.log(long(i, T + 1000));
      await until(() => idle(s));
      assert.equal(await s.beginTurn(ctx), false, "too large for 20k tokens either way");
      return (s as any).lastBudget.view as number;
    } finally {
      await done(s, dir);
    }
  };
  const prefix = OLD.reduce((a, m) => a + Buffer.byteLength(typeof m.content === "string" ? m.content : m.content[0].text), 0);
  const plain = await failing(false);
  const split = await failing(true);
  assert.ok(prefix > 12_000);
  assert.ok(split - plain >= prefix && split - plain < prefix + 400, `fixed bytes grew by the prefix: ${split - plain} vs ${prefix}`);
});

// ---- pi's summarizer requests --------------------------------------------------------------------------------------------------------------

const viewMsg = (n: number) => ({
  role: "user",
  content: [
    { type: "text", text: "<chat>\n" },
    ...Array.from({ length: n }, (_, i) => ({ type: "text", text: `${i}+1|line ${i}\n` })),
    { type: "text", text: "</chat>" },
    { type: "text", text: "Compaction: merge lines" },
  ],
});

test("the summarizer request: pi's registry gets the prompt, the messages as they are, thinking by job, 16000 tokens, and the view block marked", async () => {
  const { makeLlm } = await import("../src/llm.ts");
  const env = fakeEnv({ cwd: "/x" });
  const llm = makeLlm(env.ctx, "anthropic/claude-haiku-5-5", true);
  const m = viewMsg(3);
  const r = await llm("SYSTEM PROMPT", [m as any], undefined, { job: "merge" });
  assert.deepEqual(r.content, [{ type: "text", text: "S" + (r.content[0] as any).text.slice(1) }]);
  const [call] = env.sent;
  assert.equal(call.system, "SYSTEM PROMPT");
  assert.equal(call.messages[0], m, "the message objects are passed through");
  assert.equal(call.opts.maxTokens, 16000);
  assert.equal(call.opts.reasoning, "high", "merge: high");
  assert.equal(call.opts.model.id, "claude-haiku-5-5");
  const blocks = call.payload.messages[0].content;
  const marked = blocks.map((b: any, i: number) => (b.cache_control ? i : -1)).filter((i: number) => i >= 0);
  assert.deepEqual(marked, [3, 5], "the last whole view block before </chat> (3) and pi's own mark on the last block (5)");
  assert.deepEqual(call.payload.system[0].cache_control, { type: "ephemeral" });
  await llm("SYSTEM PROMPT", [m as any], undefined, { job: "leaf" });
  assert.equal(env.sent[1].opts.reasoning, "medium", "leaf: medium");
  const other = fakeEnv({ cwd: "/x" });
  await makeLlm(other.ctx, "anthropic/m", false)("S", [{ role: "user", content: [{ type: "text", text: "plain" }] }]);
  assert.equal(other.sent[0].payload.messages[0].content.filter((b: any) => b.cache_control).length, 1, "no view in the request: only pi's own mark");
});

test("the summarizer request: a provider switch pauses it without calling the registry; a model error becomes an Error", async () => {
  const { makeLlm } = await import("../src/llm.ts");
  const env = fakeEnv({ cwd: "/x", provider: "other" });
  const llm = makeLlm(env.ctx, "anthropic/claude-haiku-5-5", true);
  await assert.rejects(llm("S", [viewMsg(1) as any]), (e: any) => e instanceof PauseError && e.cls === "provider_mismatch");
  assert.equal(env.sent.length, 0, "nothing was sent to the other provider");
  await makeLlm(env.ctx, "anthropic/claude-haiku-5-5", false)("S", [viewMsg(1) as any]); // an explicit --unii-model is not paused
  assert.equal(env.sent.length, 1);
  const bad = fakeEnv({ cwd: "/x" });
  (bad.ctx.modelRegistry as any).streamSimple = () => ({ result: async () => ({ stopReason: "error", errorMessage: "boom", content: [] }) });
  await assert.rejects(makeLlm(bad.ctx, "anthropic/m", true)("S", [viewMsg(1) as any]), /boom/);
  (bad.ctx.modelRegistry as any).find = () => undefined;
  assert.throws(() => makeLlm(bad.ctx, "anthropic/gone", true), /compactor model not found: anthropic\/gone/);
});

test("the history-search line comes only from PYGMY_HISTORY_SEARCH: a valid template adds it, empty or invalid leaves it out", async () => {
  const { promptOf } = await import("../src/session.ts");
  const { UNII_PROMPT, promptFor, PI_UNII_SETTINGS } = await import("../../../packages/core/src/prompt.ts");
  assert.equal(promptOf({}), UNII_PROMPT);
  assert.ok(!UNII_PROMPT.includes("via bash"));
  assert.equal(promptOf({ PYGMY_HISTORY_SEARCH: 'notes search "{q}" --json' }), promptFor({ ...PI_UNII_SETTINGS, historySearch: 'notes search "{q}" --json' }));
  assert.match(promptOf({ PYGMY_HISTORY_SEARCH: 'notes search "{q}" --json' }), /use `notes search "<phrase>" --json` via bash/);
  for (const bad of ["no placeholder", "a `{q}`", "a {q}\nb"]) assert.equal(promptOf({ PYGMY_HISTORY_SEARCH: bad }), UNII_PROMPT, bad);
});

test("a session on the adapter sends pi-unii's prompt (agent Unii, docs sentence) to the summarizer and counts it in the system bytes", async () => {
  const { PROMPT } = await import("../src/session.ts");
  const { UNII_PROMPT } = await import("../../../packages/core/src/prompt.ts");
  assert.equal(PROMPT, UNII_PROMPT);
  assert.match(PROMPT, /^You are Unii, /);
  const seen: string[] = [];
  const dir = tmpdir("pygmy-chat-");
  const env = fakeEnv({ cwd: "/x" });
  const s = Session.open(env.ctx, "k", dir, limits, (() => async (system: string) => (seen.push(system), reply)) as any) as Session;
  s.log(long(0));
  await until(() => idle(s));
  assert.ok(seen.length > 0 && seen.every((x) => x === PROMPT));
  await done(s, dir);
});
