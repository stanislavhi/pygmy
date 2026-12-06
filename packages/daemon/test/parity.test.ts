import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { boot, fakeLlm, mkdir, piUniiSearch, settled, until, ctxReq } from "./helpers.ts";
import { homedir } from "node:os";
import { promptFor } from "../src/core.ts";

// The reference is pi-unii, read-only and only here: the daemon and core never import it.
const PI = process.env.PYGMY_PARITY_PI_UNII || join(homedir(), ".pi", "agent", "packages", "pi-unii");
const SKIP = fs.existsSync(join(PI, "boundary", "session.ts")) ? false : `pi-unii not found at ${PI} (set PYGMY_PARITY_PI_UNII to its folder); parity with pi-unii's Session.buildTurn is not checked`;
type Limits = any;

const limits: Limits = { tailBytes: 3000, tailStep: 6000, turnBytes: 0, viewHigh: 100_000, viewLow: 50_000, model: "p/m", pinProvider: true, concurrency: 4 };
const long = (tag: string, n: number) => `${tag} ` + "word ".repeat(n);

function fixture(): any[] {
  const out: any[] = [];
  let t = 1000;
  for (let k = 0; k < 14; k++) {
    out.push({ role: "user", content: k % 3 === 0 ? long(`user${k}`, 150) : `user ${k} asks about table_${k} in src/a${k}.ts`, timestamp: t++ });
    out.push({ role: "assistant", content: [{ type: "text", text: `reply ${k} ` + "ok ".repeat(k) }, { type: "toolCall", id: `c${k}`, name: "bash", arguments: { cmd: `ls ${k}` } }], timestamp: t++ });
    out.push({ role: "toolResult", toolCallId: `c${k}`, toolName: "bash", content: [{ type: "text", text: k === 5 ? "e".repeat(25_000) : `out ${k}` }], timestamp: t++ });
  }
  return out;
}

test("parity with pi-unii on one fixture: context blocks, zoom, date, pins", { skip: SKIP }, async () => {
  const { Session } = await import(join(PI, "boundary", "session.ts"));
  const { toLogItems } = await import(join(PI, "boundary", "logger.ts"));
  const { capLines, zoomTargets } = await import(join(PI, "core", "zoom.ts"));
  const sdir = mkdir("pygmy-pi-");
  const repo = mkdir("pygmy-repo-");
  const ctx: any = { cwd: repo, model: { provider: "p", contextWindow: 1_000_000, maxTokens: 8000 }, sessionManager: { getSessionId: () => "sid", getBranch: () => [] }, ui: { setStatus() {} }, getSystemPrompt: () => "" };
  const oracle = Session.open(ctx, "k", sdir, limits, (() => async () => ({ role: "assistant", content: [{ type: "text", text: "sum" }], stopReason: "stop" })) as any) as any;
  const home = mkdir("pygmy-home-");
  const llmCalls: any[] = [];
  const search = await piUniiSearch(PI);
  const r = await boot({ home, env: { PYGMY_HOME: home, PYGMY_AGENT_NAME: "Unii", PYGMY_HISTORY_SEARCH: search }, limits: { tailBytes: 3000, tailStep: 6000, viewHigh: 100_000, viewLow: 50_000, concurrency: 4 }, llm: fakeLlm(llmCalls) });
  try {
    fs.mkdirSync(join(repo, "mina"));
    fs.writeFileSync(join(repo, "mina", "mina-map.md"), "# map\nA -> b.md\n");
    const items = fixture().flatMap((m) => toLogItems(m));
    for (const m of fixture()) oracle.log(m);
    await r.append("cc", items.map((x) => ({ kind: x.kind, text: x.text })), repo);
    const h = r.d.chat(repo);
    assert.equal(oracle.tree.count, h.count);
    await settled(h);
    await until(() => oracle.tree.pendingLeaves() === 0 && oracle.tree.pendingMerges() === 0 && oracle.tree.busyCount() === 0);
    assert.equal(oracle.tree.nodes.size, h.tree.nodes.size);

    assert.equal(await oracle.beginTurn(ctx), true);
    const want: string[] = (oracle as any).turn.viewMessage.content.map((b: any) => b.text);
    const got = (await r.post("/v1/context", { repo, ...ctxReq() })).blocks as string[];
    assert.ok(got.length > 4 && got[0].startsWith("<docs-map"));
    assert.deepEqual(got.slice(0, -1), want.slice(0, -1), "every block but the clock one is the same text");
    const pp = await import(join(PI, "core", "prompt.ts"));
    const ctx2 = await r.post("/v1/context", { repo, ...ctxReq() });
    // the proxy has no `chats` tool: pi-unii's prompt with its cross-chat sentence in the old wording
    const noChats = (p: string) => p.replace("For other repos' chats: `chats`, then zoom or date with chat.\n  For history before unii, repos without a chat,", "For history before this chat,\n  other repos,");
    assert.notEqual(noChats(pp.UNII_PROMPT), pp.UNII_PROMPT);
    assert.equal(ctx2.prompt, noChats(pp.UNII_PROMPT), "agentName Unii, a docs map and pi-unii's search line: pi-unii's prompt");
    assert.equal(promptFor({ agentName: "Unii", docs: true, historySearch: search }), noChats(pp.UNII_PROMPT));
    assert.equal(promptFor({ agentName: "Unii", docs: true, historySearch: search, crossChat: true }), pp.UNII_PROMPT);
    assert.ok(llmCalls.length > 0 && llmCalls.every((c) => c.system === noChats(pp.UNII_PROMPT)), "the summarizer gets the same system text");
    const mine = await import("../../core/src/prompt.ts");
    assert.equal(mine.leafTask(3, "unii", "x"), pp.leafTask(3, "unii", "x"));
    assert.equal(mine.mergeTask("0+1", "1+1", "a", "b", 0, 1), pp.mergeTask("0+1", "1+1", "a", "b", 0, 1));
    assert.equal(mine.tooLong(600, "z".repeat(700)), pp.tooLong(600, "z".repeat(700)));
    assert.equal(got.at(-1)!.split("\nnow:")[0], want.at(-1)!.split("\nnow:")[0]);

    const zoom = async (id: number, n: number, page?: number, depth?: number) => (await r.post("/v1/zoom", { repo, id, n, ...(page && { page }), ...(depth && { depth }) })).text;
    const piZoom = (id: number, n: number, depth = 1) => {
      const l = Math.log2(n);
      return capLines(zoomTargets(l, id / n, depth).map(([a, b]) => oracle.line(a, b)));
    };
    for (const [id, n, d] of [[0, 8, 1], [0, 8, 2], [0, 8, 3], [8, 8, 1], [0, 16, 4], [32, 2, 1]] as const) assert.equal(await zoom(id, n, undefined, d), piZoom(id, n, d), `zoom ${id}+${n} depth ${d}`);
    const eid = items.findIndex((x) => x.text.startsWith("eeee"));
    assert.equal(await zoom(eid, 1), `message ${eid} (echo), page 1 of 2; zoom(${eid}, 1, page 2) for the next:\n${"e".repeat(20_000)}`);
    assert.equal(await zoom(eid, 1, 2), `message ${eid} (echo), page 2 of 2; zoom(${eid}, 1, page 3) for the next:\n${"e".repeat(5_000)}`);
    assert.equal(await zoom(1, 1), `message 1 (unii):\n${oracle.store.readMessage(1)!.text}`);
    for (const bad of [{ id: 3, n: 2 }, { id: 0, n: 3 }, { id: 0, n: 1024 }, { id: 0, n: 1, page: 9 }, { id: 0, n: 4, depth: 5 }]) {
      const x = await r.call("POST", "/v1/zoom", { repo, ...bad });
      assert.equal(x.status, 400);
      assert.ok(x.body.error.length > 0);
    }
    assert.match((await r.call("POST", "/v1/zoom", { repo, id: 0, n: 2048 })).body.error, /beyond the chat/);

    const m = h.readMessage(4)!;
    assert.equal((await r.post("/v1/date", { repo, id: 4 })).text, `${m.date} (local: ${new Date(m.date).toString()})`);
    assert.match((await r.call("POST", "/v1/date", { repo, id: 9999 })).body.error, /message 9999 not found/);

    for (const id of [3, 10, 3, 9999]) assert.equal((await r.post("/v1/pin", { repo, id })).text, oracle.pin(id), `pin ${id}`);
    assert.equal((await r.post("/v1/unpin", { repo, id: 10 })).text, oracle.unpin(10));
    assert.equal((await r.post("/v1/unpin", { repo, id: 10 })).text, oracle.unpin(10));
    assert.equal((await r.call("GET", `/v1/pins?repo=${encodeURIComponent(repo)}`)).body.text, oracle.pinList());
    assert.deepEqual(h.pins, oracle.pins);
    await r.post("/v1/pin", { repo, id: 7 });
    oracle.pin(7);
    for (let id = 20; id < 40; id++) assert.equal((await r.post("/v1/pin", { repo, id })).text, oracle.pin(id), `pin cap ${id}`);
  } finally {
    await oracle.close();
  }
});
