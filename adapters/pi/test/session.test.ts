// Session-level tests: turn fallback, threshold-compaction cancel, curTurn, exact coverage. No pi runtime needed.
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { Session, cancelThreshold, type Limits } from "../src/session.ts";

const tmp = () => fs.mkdtempSync(join(os.tmpdir(), "pygmy-sess-"));
const limits: Limits = { tailBytes: 3000, turnBytes: 100_000, viewHigh: 1500, viewLow: 800, model: "p/m", pinProvider: true, concurrency: 8 };
const until = async (f: () => boolean, ms = 5000) => {
  for (const t0 = Date.now(); !f() && Date.now() - t0 < ms; ) await new Promise((r) => setTimeout(r, 5));
};

function rig(llmGate: Promise<void>) {
  const dir = tmp();
  const status: (string | undefined)[] = [];
  const ctx: any = { cwd: "/x", model: { provider: "p" }, sessionManager: { getSessionId: () => "sid", getBranch: () => [] }, ui: { setStatus: (_k: string, t?: string) => void status.push(t) } };
  const mkLlm = () => async () => (await llmGate, { role: "assistant", content: [{ type: "text", text: "sum" }], stopReason: "stop" }) as any;
  const s = Session.open(ctx, "k", dir, limits, mkLlm as any);
  assert.equal(typeof s, "object");
  return { s: s as Session, ctx, dir, status };
}
const long = (i: number) => ({ role: "user", content: `m${i} ` + "x".repeat(700), timestamp: 1_000 + i });
const idle = (s: Session) => s.tree.pendingLeaves() + s.tree.pendingMerges() === 0 && s.tree.busyCount() === 0;

test("fallback turn: no view, no pygmy prompt context, threshold compaction NOT cancelled; switching back covers exactly", async () => {
  let open!: () => void;
  const { s, ctx, dir } = rig(new Promise<void>((r) => (open = r)));
  try {
    for (let i = 0; i < 300; i++) s.log(long(i));
    const t0 = Date.now();
    assert.equal(await s.beginTurn(ctx), false, "a backlog of 300 unbuilt leaves is a fallback");
    assert.ok(Date.now() - t0 < 1000, "no 60 s wait");
    assert.equal(s.usingView(), false);
    assert.equal(s.context([{ role: "user", content: "hi", timestamp: 5 }]), undefined, "pi's own context is sent");
    assert.equal(cancelThreshold(s, "threshold"), false, "pi may compact its own bounded-by-compaction transcript");
    assert.equal(cancelThreshold(s, "overflow"), false);
    assert.equal(cancelThreshold(undefined, "threshold"), false);
    assert.equal(s.tailStart, 0, "tailStart is untouched on a fallback turn");
    const saved = s.store.readJson<any>("view.json");
    assert.equal(saved.curTurn, 300, "curTurn kept across the fallback turn");
    assert.equal(saved.view.end, 0);

    open(); // the compactor catches up
    await until(() => idle(s));
    assert.ok(idle(s));
    s.log(long(300));
    s.log(long(301));
    await until(() => idle(s));
    assert.equal(await s.beginTurn(ctx), true);
    assert.equal(s.usingView(), true);
    assert.equal(cancelThreshold(s, "threshold"), true);
    assert.equal(cancelThreshold(s, "overflow"), false);
    const total = s.tree.count;
    const covered = s.view.lines.reduce((a, [l]) => a + 2 ** l, 0);
    assert.equal(s.view.end, s.tailStart);
    assert.equal(covered, s.tailStart, "view covers [0,s)");
    assert.ok(s.tailStart <= total && s.tailStart >= 295, "tail [s,total) is the recent part");
    const ctxMsgs = s.context([{ role: "user", content: "hi", timestamp: 9 }])!;
    assert.equal(ctxMsgs.length, 2);
    assert.match(JSON.stringify(ctxMsgs[0]), /<chat>/);
    assert.equal(s.store.readJson<any>("view.json").curTurn, total);
  } finally {
    open();
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a refused size plan is cached: the same inputs fall back at once; a turn that cannot plan never blocks", async () => {
  // all leaves built (short messages), no parents possible to build in time: size refusal
  let open!: () => void;
  const { s, ctx, dir } = rig(new Promise<void>((r) => (open = r)));
  try {
    for (let i = 0; i < 60; i++) s.log({ role: "user", content: `n${i} ` + "y".repeat(450), timestamp: 2_000 + i }); // short: built without a model call
    await until(() => s.tree.pendingLeaves() === 0);
    s.view.high = 600; // a view that cannot fit: the plan is refused for size
    assert.equal(await s.beginTurn(ctx), false);
    const t0 = Date.now();
    assert.equal(await s.beginTurn(ctx), false);
    assert.ok(Date.now() - t0 < 200);
    assert.equal(s.usingView(), false);
    assert.equal(cancelThreshold(s, "threshold"), false);
  } finally {
    open();
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
