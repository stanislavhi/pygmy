// The adapter against pi-unii (the live, read-only reference) on the same scripted pi sessions: every context, request and file must be byte-identical.
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { ADAPTER, PI, PI_SKIP, fakeEnv, fakePi, tmpdir } from "./rig.ts";
import { drive, type Script } from "./drive.ts";

const REF = join(PI, "boundary", "index.ts");
const MINE = join(ADAPTER, "index.ts");
const strip = (f: Record<string, string>) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.replace(/"bashMark":\d+,?/g, "")]));

// pi-unii sends its history-search line; the adapter sends one only from PYGMY_HISTORY_SEARCH. Set it to pi-unii's
// command before the adapter is first imported (its prompt is fixed at import).
async function useReferenceSearch(): Promise<void> {
  if (process.env.PYGMY_HISTORY_SEARCH !== undefined) return;
  const m = /use `([^`]+)` via bash\./.exec((await import(join(PI, "core", "prompt.ts"))).UNII_PROMPT);
  process.env.PYGMY_HISTORY_SEARCH = m ? m[1].replace("<phrase>", "{q}") : "";
}

async function both(sc: Script) {
  await useReferenceSearch();
  const ref = await drive(REF, sc);
  const mine = await drive(MINE, sc);
  for (const r of [ref, mine]) fs.rmSync(r.home, { recursive: true, force: true }), fs.rmSync(r.repo, { recursive: true, force: true });
  return { ref, mine };
}

test("parity, scenario 1 (tail jump, view merges): contexts, provider payloads, summarizer requests, files, notices", { skip: PI_SKIP }, async () => {
  const { ref, mine } = await both({ tailBytes: 3000, tailStep: 1500, viewHigh: 2500, viewLow: 1200, window: 1_000_000, turns: [[0, 3], [3, 4], [4, 14], [14, 30]], extras: true });
  assert.deepEqual(mine.rec, ref.rec, "what the model is sent, turn by turn, and the tool results");
  assert.deepEqual(mine.sent, ref.sent, "every summarizer request, in order, cache marks included");
  assert.ok(ref.sent.some((s: any) => JSON.stringify(s.payload).includes("cache_control") && s.payload.messages[0].content[0].text.startsWith("<chat>") && s.payload.messages[0].content.some((b: any) => b.cache_control)), "a summarizer request carried a mark on its chat view");
  assert.ok(ref.sent.some((s: any) => s.messages.at(-1).content.at(-1).text.startsWith("Compaction: merge")) && ref.sent.some((s: any) => s.messages.at(-1).content.at(-1).text.startsWith("Compaction: compress")), "leaf and merge calls were made");
  assert.deepEqual(mine.notes, ref.notes, "notices and /unii output");
  assert.deepEqual(mine.status, ref.status, "status line");
  assert.deepEqual(strip(mine.files), strip(ref.files), "view.json, pins.json, sessions.json");
  const views = mine.rec.filter((r: any) => r[0] === "context" && r[1]).map((r: any) => r[2][0].content.map((b: any) => b.text).join("").length);
  assert.ok(new Set(views).size > 2 && views.length === 4, "every turn was sent on the view, and the view changed between turns");
});

test("parity, scenario 2 (budget shrink): the same tail start, blocks and requests at three windows", { skip: PI_SKIP }, async () => {
  const starts: number[][] = [];
  for (const window of [50_000, 80_000, 62_000]) {
    const { ref, mine } = await both({ tailBytes: 120_000, tailStep: 4000, viewHigh: 20_000, viewLow: 10_000, window, big: 400, turns: [[0, 40], [40, 41], [41, 60]] });
    assert.deepEqual(mine.rec, ref.rec, `window ${window}: contexts and payloads`);
    assert.deepEqual(mine.sent, ref.sent, `window ${window}: summarizer requests`);
    assert.deepEqual(mine.notes, ref.notes, `window ${window}: notices`);
    assert.deepEqual(mine.status, ref.status, `window ${window}: status line`);
    assert.deepEqual(strip(mine.files), strip(ref.files));
    starts.push(mine.rec.filter((r: any) => r[0] === "context").map((r: any) => JSON.stringify(r[2][0]).length));
  }
  assert.notDeepEqual(starts[0], starts[1], "the window changed what is sent");
});

test("parity: the same flags, command, tools (name, description, parameters) and handlers as pi-unii; the same chat folder", { skip: PI_SKIP }, async () => {
  const reg = async (path: string) => {
    const env = fakeEnv({ cwd: "/x" });
    const fp = fakePi();
    (await import(path)).default(fp.pi);
    const saved = process.env.HOME;
    const home = tmpdir("pygmy-home-");
    process.env.HOME = home;
    delete process.env.PI_UNII_AUTO;
    delete process.env.PI_SUBAGENT_DEPTH;
    try {
      await fp.emit("session_start", {}, env.ctx); // the tools register on first activation
    } finally {
      await fp.emit("session_shutdown", {}, env.ctx);
      process.env.HOME = saved;
    }
    const dir = fs.readdirSync(join(home, ".pi", "agent", "unii"));
    fs.rmSync(home, { recursive: true, force: true });
    return { flags: [...fp.flags], commands: [...fp.commands].map(([k, v]: any) => [k, v.description]), tools: [...fp.tools].map(([k, v]: any) => [k, v.label, v.description, JSON.stringify(v.parameters)]), handlers: [...fp.handlers.keys()], dir };
  };
  const ref = await reg(REF);
  const mine = await reg(MINE);
  assert.deepEqual(mine, ref);
  assert.equal(ref.dir.length, 1);
  const repo = await import(join(PI, "boundary", "repo.ts"));
  const core = await import("../../../packages/core/src/io/repo.ts");
  for (const key of ["/Users/x/proj", "/tmp/a b/c", "/", "/x/.hidden", "/x/" + "y".repeat(80)]) assert.equal(core.slugOf(key), repo.slugOf(key), key);
});
