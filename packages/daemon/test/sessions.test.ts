// S8: turn state is kept per (agent, session).
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { boot, ctxReq, msgs } from "./helpers.ts";

const small = { tailBytes: 3000, tailStep: 6000, viewHigh: 100_000, viewLow: 50_000 };
const metrics = (dir: string) => (fs.existsSync(join(dir, "metrics.jsonl")) ? fs.readFileSync(join(dir, "metrics.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const use = (repo: string, session: string, cacheRead: number) => ({ repo, agent: "cc", session, input: 10, cacheRead, cacheWrite: 1, output: 1, sentBytes: 100_000 });

test("S8: one session's /end does not close the gate while another is open", async () => {
  const r = await boot();
  await r.append("cc", msgs(3));
  const h = r.d.chat(r.repo);
  await r.post("/v1/begin", { repo: r.repo, agent: "cc", session: "A" });
  await r.post("/v1/begin", { repo: r.repo, agent: "cc", session: "B" });
  assert.equal(h.compactor.streaming, true);
  await r.post("/v1/end", { repo: r.repo, agent: "cc", session: "B" });
  assert.equal(h.compactor.streaming, true, "A is still open");
  await r.post("/v1/end", { repo: r.repo, agent: "cc", session: "A" });
  assert.equal(h.compactor.streaming, false);
});

test("S8: each session's turn writes its own metric with its own usage and flags", async () => {
  const r = await boot({ limits: small });
  await r.append("cc", msgs(40, 0, 200));
  const h = r.d.chat(r.repo);
  const ctx = (session: string) => r.post("/v1/context", { repo: r.repo, ...ctxReq(), session });
  await r.post("/v1/begin", { repo: r.repo, agent: "cc", session: "A" });
  const a1 = await ctx("A");
  await r.post("/v1/begin", { repo: r.repo, agent: "cc", session: "B" });
  const b1 = await ctx("B");
  assert.equal(a1.fits && b1.fits, true);
  await r.post("/v1/usage", use(r.repo, "A", 100));
  await r.post("/v1/usage", use(r.repo, "B", 200));
  await r.post("/v1/end", { repo: r.repo, agent: "cc", session: "A" });
  assert.deepEqual(metrics(h.dir).map((m) => m.cacheRead), [100], "A's end flushes A's usage only");
  await r.post("/v1/end", { repo: r.repo, agent: "cc", session: "B" });
  assert.deepEqual(metrics(h.dir).map((m) => m.cacheRead), [100, 200], "B's usage was not lost");
  assert.equal(metrics(h.dir)[1].viewChanged, false, "B's flags are B's: the view was already built for A");
});

test("S8: two sessions alternating over one growing chat cause no tail jump after the first", async () => {
  const r = await boot({ limits: small });
  await r.append("cc", msgs(40, 0, 200));
  const ctx = (session: string) => r.post("/v1/context", { repo: r.repo, ...ctxReq(), session });
  const first = await ctx("A");
  const jumps: boolean[] = [];
  for (let k = 0; k < 6; k++) {
    await r.append("cc", [{ kind: "user", text: `more ${k} ` + "z".repeat(150) }]);
    jumps.push((await ctx(k % 2 ? "A" : "B")).tailJumped);
  }
  assert.deepEqual(jumps, [false, false, false, false, false, false]);
  assert.equal(first.tailJumped, true);
});

test("S8: an invalid session is refused", async () => {
  const r = await boot();
  await r.append("cc", msgs(1));
  for (const session of [5, "x".repeat(201)]) assert.equal((await r.call("POST", "/v1/begin", { repo: r.repo, agent: "cc", session })).status, 400);
});

test("N3: a second /context for the same turn key returns the same plan and does not advance the turn, the tail or the flags", async () => {
  const r = await boot({ limits: small });
  await r.append("cc", msgs(40, 0, 200));
  const first = await r.post("/v1/context", { repo: r.repo, ...ctxReq(), session: "A", turn: "T1" });
  await r.append("cc", msgs(30, 100, 400)); // the late answer arrives after the chat has grown
  const again = await r.post("/v1/context", { repo: r.repo, ...ctxReq(), session: "A", turn: "T1" });
  assert.deepEqual(again, first);
  const next = await r.post("/v1/context", { repo: r.repo, ...ctxReq(), session: "A", turn: "T2" });
  assert.ok(next.count > first.count, "a new turn key builds a new plan");
  // B's turn between A's two calls does not disturb A's
  const b = await r.post("/v1/context", { repo: r.repo, ...ctxReq(), session: "B", turn: "U1" });
  assert.deepEqual(await r.post("/v1/context", { repo: r.repo, ...ctxReq(), session: "A", turn: "T2" }), next);
  assert.ok(b.fits);
  assert.equal((await r.call("POST", "/v1/context", { repo: r.repo, ...ctxReq(), turn: 5 })).status, 400);
});
