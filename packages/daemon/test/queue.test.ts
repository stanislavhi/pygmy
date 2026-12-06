import test from "node:test";
import assert from "node:assert/strict";
import { boot, ctxReq } from "./helpers.ts";

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

test("single-writer queue: two clients appending while a third reads never interleave or see half an append", async () => {
  let inFlight = 0;
  let overlap = 0;
  // a delay between the stores of one request's items: without the chain two appends run side by side
  const r = await boot({
    beforeWrite: async () => {
      inFlight++;
      overlap = Math.max(overlap, inFlight);
      await sleep(20);
      inFlight--;
    },
  });
  const it = (a: string) => Array.from({ length: 4 }, (_, i) => ({ kind: "user", text: `${a}${i}` }));
  const a = r.append("cc", it("a"));
  await sleep(30); // a is mid-write
  const b = r.append("pi", it("b"));
  const c = r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  const [ra, rb, rc] = await Promise.all([a, b, c]);
  assert.deepEqual(ra.ids, [0, 1, 2, 3]);
  assert.deepEqual(rb.ids, [4, 5, 6, 7], "no interleaving");
  assert.equal(overlap, 1, "never two writers at once");
  assert.equal(rc.count, 8, "the context ran after both appends, in arrival order, and saw whole requests");
  const h = r.d.chat(r.repo);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map((i) => h.readMessage(i)!.text), ["a0", "a1", "a2", "a3", "b0", "b1", "b2", "b3"]);
  assert.deepEqual([0, 4].map((i) => h.readMessage(i)!.agent), ["cc", "pi"]);
});

test("single-writer queue: a context started mid-append waits for it and reports its whole count", async () => {
  const r = await boot({ beforeWrite: () => sleep(25) });
  const a = r.append("cc", Array.from({ length: 3 }, (_, i) => ({ kind: "user", text: `m${i}` })));
  await sleep(35);
  const ctx = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  await a;
  assert.equal(ctx.count, 3);
});
