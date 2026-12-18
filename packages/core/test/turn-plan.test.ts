import test from "node:test";
import assert from "node:assert/strict";
import { Tree } from "../src/tree.ts";
import { View } from "../src/view.ts";
import { planTurn, type BudgetInfo, type TurnPlanInput } from "../src/turn-plan.ts";
import { frozenTailBytes } from "../src/tail.ts";

const KB = 1024;
const fit: BudgetInfo = { bytes: 500 * KB, raw: 500 * KB, fits: true, reserve: 0, bytesPerToken: 3, fixedBytes: 0, viewBytes: 0 };

function rig(n: number, size: number, over: Partial<TurnPlanInput> = {}): TurnPlanInput {
  const tree = new Tree();
  const texts: string[] = [];
  for (let i = 0; i < n; i++) {
    tree.addMessage();
    texts.push(`m${i} ${"x".repeat(size)}`);
  }
  return {
    total: n, prevTurn: n, forceTb: undefined, canShrink: true, allowWait: true,
    tailBytes: 8 * KB, tailStep: 2 * KB,
    view: new View(100 * KB, 50 * KB), tailState: undefined, tree,
    kinds: texts.map(() => "user"), sizes: texts.map((t) => t.length), readMessage: (i) => ({ kind: "user", text: texts[i] }),
    pinned: "", docsBlock: "", extraFixed: 0, refused: undefined, hasUpstream: false, nowMs: Date.UTC(2026, 0, 2, 3, 4),
    lastViewHash: undefined, lastTailStart: undefined,
    budget: () => fit,
    ...over,
  };
}

test("planTurn: a chat that fits in the tail is one ok plan with the tail blocks and the clock after the last", () => {
  const p = planTurn(rig(5, 100));
  assert.equal(p.kind, "ok");
  if (p.kind !== "ok") return;
  assert.equal(p.s, 0);
  assert.ok(p.blocks.some((b) => /^<recent>\n0 user: m0 /.test(b)));
  assert.match(p.blocks.at(-1)!, /\nnow: 2026-01-02 /);
  assert.equal(p.tailJumped, true);
  assert.equal(p.tailState.end, 5);
  assert.equal(p.budget.fits, true);
});

test("planTurn is pure: the view and the tail state it was given stay as they were", () => {
  const a = rig(5, 100);
  const before = JSON.stringify(a.view.state());
  planTurn(a);
  assert.equal(JSON.stringify(a.view.state()), before);
  assert.equal(a.tailState, undefined);
});

test("planTurn: unbuilt leaves before the tail make it wait only when an upstream can build them and waiting is allowed", () => {
  const w = (o: Partial<TurnPlanInput>) => planTurn(rig(60, 1000, { tailBytes: 4 * KB, ...o }));
  assert.deepEqual(w({ hasUpstream: true }), { kind: "wait", s: (w({ hasUpstream: true }) as any).s });
  assert.equal(w({ hasUpstream: true, allowWait: false }).kind, "ok");
  assert.equal(w({ hasUpstream: false }).kind, "ok");
});

test("planTurn: more than 64 unbuilt leaves before the tail is the 'leaves' fallback", () => {
  const p = planTurn(rig(200, 1000, { tailBytes: 4 * KB }));
  assert.deepEqual(p, { kind: "fallback", reason: "leaves" });
});

test("planTurn: a budget that does not fit asks for a smaller tail while it may, then reports the budget", () => {
  const tight: BudgetInfo = { ...fit, bytes: 0, raw: 10 * KB, fits: false };
  const big = (o: Partial<TurnPlanInput>) => planTurn(rig(80, 1000, { tailBytes: 64 * KB, tailStep: 0, budget: () => tight, ...o }));
  const r = big({});
  assert.equal(r.kind, "retry");
  if (r.kind === "retry") assert.ok(r.tb >= 32 * KB && r.tb < 64 * KB);
  assert.deepEqual(big({ canShrink: false }), { kind: "budget", budget: tight });
});

test("planTurn: a frozen tail is kept while it fits, and appended messages get a block of their own", () => {
  const first = planTurn(rig(10, 500));
  assert.equal(first.kind, "ok");
  if (first.kind !== "ok") return;
  const more = rig(12, 500, { tailState: first.tailState, lastTailStart: first.s, lastViewHash: first.hash });
  const second = planTurn(more);
  assert.equal(second.kind, "ok");
  if (second.kind !== "ok") return;
  assert.equal(second.s, first.s);
  assert.equal(second.tailJumped, false);
  assert.equal(second.tailState.bounds.length, 2);
  assert.deepEqual(second.blocks.slice(0, first.blocks.length - 1), first.blocks.slice(0, -1));
});

test("planTurn: the label of a kind shows in the tail and counts in the sizes; the stored kind is only read", () => {
  const big = (i: number) => (i === 1 ? "y".repeat(40 * KB) : `short ${i}`);
  const mk = (label?: (k: string) => string) => {
    const a = rig(4, 10, { tailBytes: 8 * KB, readMessage: (i) => ({ kind: i % 2 ? "pygmy" : "user", text: big(i) }), kinds: [0, 1, 2, 3].map((i) => (i % 2 ? "pygmy" : "user")), sizes: [0, 1, 2, 3].map((i) => big(i).length), ...(label && { label }) });
    const p = planTurn(a);
    assert.equal(p.kind, "ok");
    return p.kind === "ok" ? p : (undefined as never);
  };
  const plain = mk();
  const named = mk((k) => (k === "pygmy" ? "tamarin" : k));
  const text = named.blocks.join("");
  assert.match(text, /\n1 tamarin: /);
  assert.ok(!/pygmy/.test(text));
  assert.match(plain.blocks.join(""), /\n1 pygmy: /);
  const [id, bytes] = named.tailState.clips.find((c) => c[0] === 1)!;
  const line = /(?:^|\n)(1 tamarin: [\s\S]*?\n)(?=2 user: )/.exec(text)![1];
  assert.equal(id, 1);
  assert.equal(bytes, Buffer.byteLength(line, "utf8"), "the recorded clip size is the rendered line, label included");
  assert.equal(named.tailState.clips[0][1], plain.tailState.clips[0][1] + 2);
});

test("planTurn: whether a frozen tail still fits is measured with the label of each kind, not the stored kind", () => {
  const n = 4;
  const kinds = Array.from({ length: n }, () => "pygmy");
  const text = (i: number) => `m${i} ${"x".repeat(100)}`;
  const sizes = kinds.map((_, i) => text(i).length);
  const long = "L".repeat(40);
  const raw = frozenTailBytes({ s: 0, clips: [], bounds: [0], end: n }, n, () => "pygmy", (i) => sizes[i]);
  const st = { s: 0, clips: [], bounds: [0], end: n };
  const mk = (label?: (k: string) => string) => planTurn(rig(n, 100, { tailBytes: raw + 10, tailStep: 20, tailState: st, kinds, sizes, readMessage: (i) => ({ kind: "pygmy", text: text(i) }), ...(label && { label }) }));
  const same = mk();
  assert.equal(same.kind, "ok");
  assert.equal(same.kind === "ok" && same.tailState, st, "by the stored kind the frozen tail fits and is kept");
  const named = mk((k) => (k === "pygmy" ? long : k));
  assert.equal(named.kind, "ok");
  assert.notEqual(named.kind === "ok" && named.tailState, st, "by the label it no longer fits: the tail jumps");
});
