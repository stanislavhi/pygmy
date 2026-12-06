import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { TOOLS_ALLOWANCE } from "../../core/src/budget.ts";
import { boot, ctxReq, mkdir, piUniiSearch, settled, until } from "./helpers.ts";

// pi-unii is the reference, read-only: this test only imports it; the daemon and core never do.
const PI = process.env.PYGMY_PARITY_PI_UNII || join(homedir(), ".pi", "agent", "packages", "pi-unii");
const SKIP = fs.existsSync(join(PI, "boundary", "session.ts")) ? false : `pi-unii not found at ${PI} (set PYGMY_PARITY_PI_UNII)`;

const words = (tag: string, n: number) => `${tag} ` + "word ".repeat(n);
const piMsgs = (from: number, to: number, big = 120): any[] => {
  const out: any[] = [];
  let t = 1000 + from * 3;
  for (let k = from; k < to; k++) {
    out.push({ role: "user", content: k % 2 ? `user ${k} asks about table_${k}` : words(`user${k}`, big), timestamp: t++ });
    out.push({ role: "assistant", content: [{ type: "text", text: words(`reply${k}`, big / 2) }], timestamp: t++ });
  }
  return out;
};

const normalize = (calls: { job?: string; system: string; messages: any[] }[]) =>
  calls.map((c) => JSON.stringify([c.job ?? "", c.system, JSON.parse(JSON.stringify(c.messages, (k, v) => (k === "timestamp" ? undefined : v)))])).sort();

async function run(o: { big?: number; limits: any; window: number; turns: [number, number][]; fixedBytes?: number; perMessage?: boolean }) {
  const { Session } = await import(join(PI, "boundary", "session.ts"));
  const { toLogItems } = await import(join(PI, "boundary", "logger.ts"));
  const sdir = mkdir("pygmy-pi-");
  const repo = mkdir("pygmy-repo-");
  const ctx: any = { cwd: repo, model: { provider: "p", contextWindow: o.window, maxTokens: 8000 }, sessionManager: { getSessionId: () => "sid", getBranch: () => [] }, ui: { setStatus() {} }, getSystemPrompt: () => "" };
  fs.mkdirSync(join(repo, "mina"));
  fs.writeFileSync(join(repo, "mina", "mina-map.md"), "# map\nA -> b.md\n"); // pi-unii's prompt always has the docs sentence; pygmy has it with a map
  const piCalls: any[] = [];
  const mkLlm = () => async (system: string, messages: any[], _s: any, opts: any) => {
    piCalls.push({ job: opts?.job, system: noChats(system), messages });
    return { role: "assistant", content: [{ type: "text", text: "sum" }], stopReason: "stop" };
  };
  const oracle = Session.open(ctx, "k", sdir, { model: "p/m", pinProvider: true, ...o.limits }, (() => mkLlm()) as any) as any;
  const home = mkdir("pygmy-home-");
  const myCalls: any[] = [];
  const r = await boot({ home, env: { PYGMY_HOME: home, PYGMY_AGENT_NAME: "Unii", PYGMY_HISTORY_SEARCH: await piUniiSearch(PI) }, limits: { tailBytes: o.limits.tailBytes, tailStep: o.limits.tailStep, viewHigh: o.limits.viewHigh, viewLow: o.limits.viewLow, concurrency: o.limits.concurrency }, llm: async (system, messages, _s, opts) => (myCalls.push({ job: opts?.job, system, messages }), { content: [{ type: "text", text: "sum" }], stopReason: "stop", usage: {} }) as any });
  const turns: { want: string[]; got: string[]; ctx: any; piOk: boolean; piStart?: number }[] = [];
  try {
    for (const [from, to] of o.turns) {
      const ms = piMsgs(from, to, o.big);
      const idle = () => oracle.tree.pendingLeaves() === 0 && oracle.tree.pendingMerges() === 0 && oracle.tree.busyCount() === 0;
      if (!o.perMessage) for (const m of ms) oracle.log(m);
      const items = (m: any) => toLogItems(m).map((x: any) => ({ kind: x.kind, text: x.text }));
      // pi logs and pumps once per message: with concurrency 1 the same job order needs one append per message
      // one message at a time on both sides, each settled before the next: the compactor's job order cannot depend on how fast either side appends
      if (o.perMessage)
        for (const m of ms) {
          oracle.log(m);
          await r.append("cc", items(m), repo);
          await until(idle);
          await settled(r.d.chat(repo));
        }
      else await r.append("cc", ms.flatMap(items), repo);
      const h = r.d.chat(repo);
      await settled(h);
      await until(() => oracle.tree.pendingLeaves() === 0 && oracle.tree.pendingMerges() === 0 && oracle.tree.busyCount() === 0);
      const ok = await oracle.beginTurn(ctx);
      const want: string[] = ok ? oracle.turn.viewMessage.content.map((b: any) => b.text) : [];
      const c = await r.post("/v1/context", { repo, ...ctxReq({ window: o.window, fixedBytes: o.fixedBytes ?? 20_000 }) });
      turns.push({ want, got: c.blocks, ctx: c, piOk: ok, piStart: oracle.tailState?.s });
    }
    return { turns, piCalls, myCalls, oracle, h: r.d.chat(repo) };
  } finally {
    await oracle.close();
  }
}

// the proxy has no `chats` tool: pi-unii's prompt with its cross-chat sentence in the old wording
const noChats = (p: string) => p.replace("For other repos' chats: `chats`, then zoom or date with chat.\n  For history before unii, repos without a chat,", "For history before this chat,\n  other repos,");
const body = (bs: string[]) => bs.slice(0, -1);

test("multi-turn parity with pi-unii: a tail jump, then a view merge, over 4 turns: the blocks and the summarizer's full requests are the same", { skip: SKIP }, async () => {
  const limits = { tailBytes: 3000, tailStep: 1500, turnBytes: 0, viewHigh: 2500, viewLow: 1200, concurrency: 4 };
  const x = await run({ limits, window: 1_000_000, turns: [[0, 3], [3, 4], [4, 14], [14, 30]] });
  const starts = x.turns.map((t) => t.ctx.tailStart);
  x.turns.forEach((t, i) => assert.deepEqual(body(t.got), body(t.want), `turn ${i + 1}: blocks`));
  assert.ok(starts[2] > starts[1], "a tail jump happened");
  assert.ok(x.turns.some((t) => t.ctx.viewChanged && t.ctx.viewEnd > 0), "the view was built and merged");
  const mine = normalize(x.myCalls);
  const pi = normalize(x.piCalls);
  assert.ok(pi.some((c) => c.startsWith('["leaf"')) && pi.some((c) => c.startsWith('["merge"')), "both leaf and merge calls were made");
  assert.deepEqual(mine, pi, "the summarizer's requests: system and messages, leaf and merge");
});

test("multi-turn parity with pi-unii: a budget that forces the tail to shrink: the same tail start, the same blocks and the same requests", { skip: SKIP }, async () => {
  const limits = { tailBytes: 120_000, tailStep: 4000, turnBytes: 0, viewHigh: 20_000, viewLow: 10_000, concurrency: 1 };
  const start = async (window: number) => {
    const x = await run({ limits, window, fixedBytes: TOOLS_ALLOWANCE, big: 400, perMessage: true, turns: [[0, 40], [40, 41], [41, 60]] });
    x.turns.forEach((t, i) => {
      assert.equal(t.ctx.fits, t.piOk, `window ${window} turn ${i + 1}: both fit`);
      assert.equal(t.ctx.tailStart, t.piStart, `window ${window} turn ${i + 1}: the same tail start`);
      assert.deepEqual(body(t.got), body(t.want), `window ${window} turn ${i + 1}: blocks`);
    });
    const m = normalize(x.myCalls), q = normalize(x.piCalls);
    // concurrency 1 and one append per message: the same job order as pi, so the compactor's own view in every request is the same too
    assert.ok(q.length > 50, "many requests were compared");
    assert.deepEqual(m, q, `window ${window}: the summarizer's requests, system, messages and the chat view inside them`);
    return x.turns.map((t) => t.ctx.tailStart as number);
  };
  const tight = await start(50_000);
  const roomy = await start(80_000);
  assert.ok(tight[0] > roomy[0], `the budget moved the tail start: ${tight[0]} vs ${roomy[0]}`);
  assert.ok(tight[2] > tight[0], "and it moved again when the chat grew");
  await start(62_000);
});
