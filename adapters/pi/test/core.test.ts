// Run: node --experimental-strip-types --test test/core.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { push, states } from "../../../packages/core/src/taelin.ts";
import { View, pickMerge, dueFirst, type Line } from "../../../packages/core/src/view.ts";
import { Tree, nameOf, fromName } from "../../../packages/core/src/tree.ts";
import { renderBlocks, lineText } from "../../../packages/core/src/render.ts";
import { chooseTail, fitTail, renderTail, tailMinSize, TAIL_WRAP } from "../../../packages/core/src/tail.ts";

const always = () => true;

// View lines as "id+n" starts.
const starts = (lines: Line[]) => lines.map(([l, i]) => i * 2 ** l);

test("due-order merges reproduce Taelin's push for t = 0..20000", () => {
  let list = null as ReturnType<typeof push> | null;
  let lines: Line[] = [];
  for (let t = 0; t <= 20000; t++) {
    list = push(t, list);
    lines.push([0, t]);
    const budget = states(list).length;
    const v = new View(Infinity, 0);
    v.lines = lines;
    v.end = t + 1;
    while (v.lines.length > budget) {
      const x = pickMerge(v.lines, v.end, always);
      assert.ok(x >= 0, `no merge at t=${t}`);
      v.mergeAt(x);
    }
    lines = v.lines;
    const want = states(list).reverse();
    assert.deepEqual(starts(lines), want, `first failing t = ${t}`);
  }
});

test("wrong variant (age from first message) diverges from push", () => {
  let list = null as ReturnType<typeof push> | null;
  let lines: Line[] = [];
  let matches = 0;
  for (let t = 0; t <= 2000; t++) {
    list = push(t, list);
    lines.push([0, t]);
    const budget = states(list).length;
    while (lines.length > budget) {
      const x = pickMerge(lines, t + 1, always, dueFirst);
      const [l, i] = lines[x];
      lines.splice(x, 2, [l + 1, i / 2]);
    }
    if (JSON.stringify(starts(lines)) === JSON.stringify(states(list).reverse())) matches++;
  }
  assert.ok(matches < 2001 * 0.5, `matched ${matches}/2001`);
});

// Fake builder: parent text = deterministic concat truncated to 512 bytes.
function buildParents(tree: Tree) {
  for (;;) {
    const jobs = tree.nextJobs(1000);
    if (jobs.length === 0) break;
    for (const j of jobs) {
      if (j.kind !== "merge") continue;
      const a = tree.get(j.l - 1, j.i * 2)!.text;
      const b = tree.get(j.l - 1, j.i * 2 + 1)!.text;
      const text = (a.slice(0, 300) + "|" + b.slice(0, 300)).slice(0, 512);
      tree.markBuilt(j.l, j.i, { text, size: Buffer.byteLength(text) });
    }
  }
}
const sizeOfTree = (tree: Tree) => (l: number, i: number) => {
  const { id, n } = nameOf(l, i);
  return Buffer.byteLength(`${id}+${n}|`) + (tree.get(l, i)?.size ?? 0) + 1;
};

test("sawtooth stays within 64000..128000 after warmup, covers 0..T-1 contiguously", () => {
  const view = new View(128000, 64000);
  const N = 3000;
  let warmed = false;
  const live = new Tree();
  const lsize = sizeOfTree(live);
  for (let i = 0; i < N; i++) {
    live.addMessage();
    const text = `m${i}:`.padEnd(400, "x");
    live.markBuilt(0, i, { text, size: Buffer.byteLength(text) });
    buildParents(live);
    view.append(i, lsize, (l, k) => live.isBuilt(l, k));
    const b = view.bytes(lsize);
    if (b > 64000 + 1000 && b <= 128000) warmed = true;
    if (warmed) assert.ok(b >= 63000 && b <= 128000 + 600, `bytes ${b} at ${i}`);
    // contiguous coverage, oldest first
    let next = 0;
    for (const [l, k] of view.lines) {
      assert.equal(nameOf(l, k).id, next);
      next += 2 ** l;
    }
    assert.equal(next, i + 1);
  }
  assert.ok(warmed);
});

test("render: blocks of 4 lines, newline->space, exact id+n|text", () => {
  assert.equal(lineText(40, 8, "a\nb\r\nc"), "40+8|a b c");
  const lines = Array.from({ length: 9 }, (_, i) => lineText(i, 1, `t${i}`));
  const { blocks, whole } = renderBlocks(lines);
  assert.equal(whole, 2);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0], "<chat>\n0+1|t0\n1+1|t1\n2+1|t2\n3+1|t3\n");
  assert.equal(blocks[1], "4+1|t4\n5+1|t5\n6+1|t6\n7+1|t7\n");
  assert.equal(blocks[2], "8+1|t8\n</chat>");
  assert.equal(renderBlocks(lines.slice(0, 4)).blocks[1], "</chat>");
  assert.equal(renderBlocks([]).blocks[0], "<chat>\n</chat>");
});

test("names: node(3,5) is 40+8; fromName inverts and rejects bad input", () => {
  assert.deepEqual(nameOf(3, 5), { id: 40, n: 8 });
  assert.deepEqual(fromName(40, 8), [3, 5]);
  assert.equal(fromName(40, 16), null);
  assert.equal(fromName(40, 6), null);
});

test("tail + view cover 0..T-1 exactly once at every turn", () => {
  const sizes: number[] = [];
  const kinds: string[] = [];
  const tree = new Tree();
  const view = new View(128000, 64000);
  const lsize = sizeOfTree(tree);
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let curTurn = 0;
  let tailStart = 0;
  let covered = 0;
  for (let turn = 0; turn < 400; turn++) {
    const prevTurn = curTurn;
    curTurn = tree.count;
    // the view/tail are computed before the new turn's messages are logged
    const total = tree.count;
    tailStart = chooseTail({
      total,
      prevTurnStart: prevTurn,
      viewEnd: view.end,
      budget: 64 * 1024,
      minSize: (i) => tailMinSize(i, kinds[i], sizes[i]),
    });
    for (let i = view.end; i < tailStart; i++) {
      buildParents(tree);
      view.append(i, lsize, (l, k) => tree.isBuilt(l, k));
    }
    let next = 0;
    for (const [l, k] of view.lines) {
      assert.equal(nameOf(l, k).id, next);
      next += 2 ** l;
    }
    assert.equal(next, tailStart, "view covers exactly [0,S)");
    assert.ok(tailStart <= total && tailStart <= Math.max(prevTurn, view.end));
    assert.ok(tailStart <= prevTurn || tailStart === view.end);
    // the turn logs messages: user, then tool/echo pairs, then reply
    const n = 2 + Math.floor(rnd() * 10);
    for (let k = 0; k < n; k++) {
      const i = tree.addMessage();
      kinds[i] = k === 0 ? "user" : k % 2 ? "tool" : "echo";
      sizes[i] = kinds[i] === "echo" ? Math.floor(rnd() * 30000) : 100 + Math.floor(rnd() * 800);
      const text = "x".repeat(Math.min(sizes[i], 400));
      tree.markBuilt(0, i, { text, size: text.length });
    }
    buildParents(tree);
    // tail [S,total) plus the view [0,S) = [0,total) once each
    const seen = new Array<number>(total).fill(0);
    for (const [l, k] of view.lines) for (let m = 0; m < 2 ** l; m++) seen[k * 2 ** l + m]++;
    for (let m = tailStart; m < total; m++) seen[m]++;
    assert.ok(seen.every((c) => c === 1), `turn ${turn}: every message covered exactly once`);
    covered += total - tailStart;
  }
  assert.ok(covered > 0 && view.end > 0, `tail ${covered}, view ${view.end}`);
});
