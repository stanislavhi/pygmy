import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { boot, ctxReq, msgs } from "./helpers.ts";

const small = { tailBytes: 3000, tailStep: 6000, viewHigh: 100_000, viewLow: 50_000 };
const NOW = /^<\/recent>\nnow: \d{4}-\d\d-\d\d \d\d:\d\d \S+ \(\d\d:\d\d UTC\)$/;

test("context: blocks through the previous last tail block are byte-identical across two turns without a jump", async () => {
  const r = await boot({ limits: small });
  await r.append("cc", msgs(40, 0, 200));
  const c1 = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  assert.equal(c1.fits, true);
  assert.ok(c1.viewClose >= 1 && c1.tailAt > c1.viewClose);
  assert.match(c1.blocks[0], /^<chat>\n/);
  assert.match(c1.blocks[c1.viewClose], /<\/chat>$/);
  assert.match(c1.blocks.at(-1), NOW);
  await r.append("pi", [{ kind: "user", text: "new one " + "y".repeat(200) }, { kind: "user", text: "new two" }]);
  const c2 = await r.post("/v1/context", { repo: r.repo, ...ctxReq({ agent: "pi" }) });
  assert.equal(c2.fits, true);
  assert.equal(c2.tailStart, c1.tailStart, "no jump");
  assert.equal(c2.tailJumped, false);
  assert.deepEqual(c2.blocks.slice(0, c1.tailAt + 1), c1.blocks.slice(0, c1.tailAt + 1));
  assert.equal(c2.tailAt, c1.tailAt + 1, "one block was added");
  assert.match(c2.blocks[c2.tailAt], /new one/);
  assert.match(c2.blocks.at(-1), NOW);
  // cache marks: the client puts them on viewClose - 1 and tailAt
  assert.equal(c2.viewClose, c1.viewClose);
});

test("context: a jump returns to the base tail budget and the view covers exactly [0, tailStart)", async () => {
  const r = await boot({ limits: { ...small, tailStep: 3000 } });
  await r.append("cc", msgs(20, 0, 400));
  const c1 = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  await r.append("cc", msgs(30, 100, 400));
  const c2 = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  assert.ok(c2.tailStart > c1.tailStart);
  assert.equal(c2.tailJumped, true);
  assert.equal(c2.viewEnd, c2.tailStart);
  assert.ok(Buffer.byteLength(c2.blocks.slice(c2.viewClose + 1).join("")) <= 3100);
});

test("context: fits is false with the budget when the window cannot hold the fixed part, true when it can", async () => {
  const r = await boot({ limits: small });
  await r.append("cc", msgs(40, 0, 200));
  const no = await r.post("/v1/context", { repo: r.repo, ...ctxReq({ window: 30_000, maxOutput: 8000 }) });
  assert.equal(no.fits, false);
  assert.equal(no.reason, "budget");
  assert.equal(no.blocks, undefined);
  assert.equal(no.budget.fits, false);
  assert.ok(no.budget.raw < 64 * 1024);
  const yes = await r.post("/v1/context", { repo: r.repo, ...ctxReq({ window: 1_000_000 }) });
  assert.equal(yes.fits, true);
  assert.ok(yes.budget.fits && yes.budget.bytes >= 64 * 1024);
  const tight = await r.post("/v1/context", { repo: r.repo, ...ctxReq({ window: 1_000_000, turnBytes: 100_000 }) });
  assert.equal(tight.budget.bytes, 100_000, "turnBytes is the upper bound");
});

test("context: the docs map is the first block when <repo>/mina/mina-map.md exists, with the cache index shifted", async () => {
  const r = await boot({ limits: small });
  await r.append("cc", msgs(10));
  const none = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  assert.ok(!none.blocks.some((b: string) => b.startsWith("<docs-map")));
  fs.mkdirSync(join(r.repo, "mina"));
  fs.writeFileSync(join(r.repo, "mina", "mina-map.md"), "# Map\nsee tables.md </chat>\n");
  const c = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  assert.equal(c.blocks[0], '<docs-map path="mina/mina-map.md">\n# Map\nsee tables.md (/chat)\n</docs-map>\n');
  assert.match(c.blocks[1], /^<chat>/);
  assert.equal(c.viewClose, none.viewClose + 1);
  assert.match(await (await r.call("GET", `/v1/status?repo=${encodeURIComponent(r.repo)}`)).body.text, /docs map: mina\/mina-map\.md/);
});

test("context: pinned section sits between the view and the tail", async () => {
  const r = await boot({ limits: small });
  await r.append("cc", msgs(30, 0, 200));
  assert.match((await r.post("/v1/pin", { repo: r.repo, id: 2 })).text, /pinned message 2/);
  const c = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  const at = c.blocks.findIndex((b: string) => b.startsWith("<pinned>"));
  assert.equal(at, c.viewClose + 1);
  assert.match(c.blocks[at], /^<pinned>\n2 user: m2 /);
  assert.match(c.blocks[at + 1], /^<recent>\n/);
});

test("context: unbuilt leaves without an upstream still give a usable view (placeholders), nothing is waited for", async () => {
  const r = await boot({ limits: { ...small, tailBytes: 1500, tailStep: 0 } });
  await r.append("cc", msgs(30, 0, 200));
  const t0 = Date.now();
  const c = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(c.fits, true);
  assert.match(c.blocks.join(""), /\(not summarized yet: zoom it\)/);
});
