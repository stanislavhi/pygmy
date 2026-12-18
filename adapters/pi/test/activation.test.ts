import test from "node:test";
import assert from "node:assert/strict";
import { decideActivation, type ActivationInput } from "../../../packages/core/src/activation.ts";

const base: ActivationInput = { depth: undefined, interactive: true, auto: undefined, unloggedHistory: false, hasBoundary: false, lockPid: undefined };
const d = (o: Partial<ActivationInput>) => decideActivation({ ...base, ...o });

test("all clear: on", () => assert.deepEqual(d({}), { on: true, reason: "ok", mode: "normal" }));
test("depth > 0: off, silent", () => {
  assert.deepEqual(d({ depth: "1" }), { on: false, reason: "subagent" });
  assert.equal(d({ depth: "3" }).reason, "subagent");
});
test("depth 0, empty or junk: not a subagent", () => {
  for (const depth of ["0", "", " ", "abc"]) assert.equal(d({ depth }).on, true, depth);
});
test("non-interactive: off, silent", () => assert.deepEqual(d({ interactive: false }), { on: false, reason: "non-interactive" }));
test("PYGMY_PI_AUTO=0: off, silent; other values stay on", () => {
  assert.deepEqual(d({ auto: "0" }), { on: false, reason: "env-off" });
  for (const auto of ["1", "", "off"]) assert.equal(d({ auto }).on, true, auto);
});
const SPLIT = "pygmy: on (forward only; earlier history of this session kept as pi has it)";
test("unlogged history: on in split mode with notice", () => {
  assert.deepEqual(d({ unloggedHistory: true }), { on: true, reason: "ok", mode: "split", notice: SPLIT });
});
test("existing boundary keeps split mode even when all history is logged", () => {
  assert.equal(d({ hasBoundary: true }).mode, "split");
});
test("live lock of another pid: off with notice", () => {
  const r = d({ lockPid: 4242 });
  assert.deepEqual(r, { on: false, reason: "locked", notice: "pygmy: read-only (chat in use by pid 4242)" });
});
test("precedence: guards beat split; lock beats split", () => {
  assert.equal(d({ depth: "1", unloggedHistory: true, lockPid: 1 }).reason, "subagent");
  assert.equal(d({ interactive: false, unloggedHistory: true, lockPid: 1 }).reason, "non-interactive");
  assert.equal(d({ auto: "0", unloggedHistory: true, lockPid: 1 }).reason, "env-off");
  assert.equal(d({ unloggedHistory: true, lockPid: 1 }).reason, "locked");
  assert.equal(d({ hasBoundary: true, lockPid: 1 }).on, false);
});
