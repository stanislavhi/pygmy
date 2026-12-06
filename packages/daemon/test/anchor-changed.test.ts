import test from "node:test";
import assert from "node:assert/strict";
import { planTurn } from "../src/core.ts";
import { boot, ctxReq, fakeLlm, msgs, settled } from "./helpers.ts";

const usage = (repo: string, over: Record<string, unknown> = {}) => ({ repo, agent: "cc", input: 20_000, cacheRead: 0, cacheWrite: 0, output: 300, sentBytes: 200_000, ...over });

test("the budget callback passes `changed` on: a view merged by this plan drops the anchor of an earlier turn with the same tail and view end", async () => {
  let at: { s: number; viewEnd: number } | undefined;
  let turn = 0;
  const seen: { with: number; without: number }[] = [];
  const r = await boot({
    llm: fakeLlm(),
    planTurn: (a) =>
      planTurn({
        ...a,
        budget: (fixed, s, viewEnd, changed) => {
          at = { s, viewEnd };
          if (turn > 0) seen.push({ without: a.budget(fixed, s, viewEnd, false).raw, with: a.budget(fixed, s, viewEnd, true).raw });
          return a.budget(fixed, s, viewEnd, changed);
        },
      }),
  });
  await r.append("cc", msgs(5));
  const req = ctxReq({ window: 100_000, maxOutput: 8000, fixedBytes: 100_000 });
  await r.post("/v1/context", { repo: r.repo, ...req, session: "s", turn: "t0" });
  assert.ok(at);
  turn = 1;
  await r.append("cc", msgs(1, 5)); // a new turn id: the anchor of the earlier turn applies only with an unchanged view
  await r.post("/v1/usage", usage(r.repo, { session: "s", tail: undefined }));
  await r.post("/v1/context", { repo: r.repo, ...req, session: "s", turn: "t1" });
  assert.ok(seen.length > 0);
  for (const x of seen) assert.notEqual(x.with, x.without, "the anchor applies unless the view changed");
});
