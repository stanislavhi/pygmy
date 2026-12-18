import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { boot, ctxReq, fakeLlm, settled } from "./helpers.ts";
import { promptFor } from "../src/core.ts";

const SEARCH = 'notes search "{q}" --json';
const cfg = (r: { repo: string }, o: unknown) => fs.writeFileSync(join(r.home, "config.json"), JSON.stringify(o));
const items = [
  { kind: "user", text: "please check table_a" },
  { kind: "pygmy", text: "short reply from the agent" },
  { kind: "pygmy", text: "long reply " + "word ".repeat(200) },
  { kind: "tool", text: "bash ls" },
  { kind: "echo", text: "out" },
];

async function run(settings: Record<string, unknown>, docs: boolean) {
  const calls: any[] = [];
  const r = await boot({ llm: fakeLlm(calls) });
  cfg(r, { profiles: { default: settings } });
  if (docs) {
    fs.mkdirSync(join(r.repo, "mina"));
    fs.writeFileSync(join(r.repo, "mina", "mina-map.md"), "# map\nA -> b.md\n");
  }
  await r.append("cc", items);
  await settled(r.d.chat(r.repo));
  await r.post("/v1/pin", { repo: r.repo, id: 1 });
  const ctx = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  return { r, calls, ctx, text: (ctx.blocks as string[]).join("") };
}

test("default agentName Pygmy: prompt, labels, pins, zoom and leaf tasks say pygmy; the stored kind is pygmy", async () => {
  const { r, calls, ctx, text } = await run({}, true);
  assert.match(ctx.prompt, /^You are Pygmy,/);
  assert.match(text, /\n1 pygmy: short reply/, "tail line");
  assert.match(text, /<pinned>\n1 pygmy: short reply from the agent\n<\/pinned>/, "pin line");
  assert.ok(calls.length > 0);
  assert.match(JSON.stringify(calls.map((c) => c.messages.at(-1))), /pygmy: long reply/);
  assert.match((await r.post("/v1/zoom", { repo: r.repo, id: 1, n: 1 })).text, /^message 1 \(pygmy\):/);
  const files = fs.readdirSync(join(r.home, "chats"), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  assert.ok(files.some((f) => fs.readFileSync(f, "utf8").includes('"kind":"pygmy"')), "the store keeps the kind");
});

test("agentName Tamarin: no pygmy anywhere the model reads; the stored kind stays pygmy", async () => {
  const { r, calls, ctx, text } = await run({ agentName: "Tamarin", historySearch: SEARCH }, true);
  assert.equal(ctx.prompt, promptFor({ agentName: "Tamarin", docs: true, historySearch: SEARCH }));
  assert.ok(!/pygmy/i.test(ctx.prompt), "prompt");
  assert.ok(!/pygmy/i.test(text), "rendered blocks: " + text);
  assert.match(text, /\n1 tamarin: short reply/);
  assert.match(text, /<pinned>\n1 tamarin: /);
  for (const c of calls) assert.ok(!/pygmy/i.test(c.system + JSON.stringify(c.messages)), "summarizer request");
  assert.ok(calls.every((c) => c.system === ctx.prompt));
  assert.match((await r.post("/v1/zoom", { repo: r.repo, id: 1, n: 1 })).text, /^message 1 \(tamarin\):/);
  const files = fs.readdirSync(join(r.home, "chats"), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  assert.ok(files.some((f) => fs.readFileSync(f, "utf8").includes('"kind":"pygmy"')), "the store keeps the kind");
});

test("the prompt follows the chat: no docs map, no docs sentence; no historySearch, no search line", async () => {
  const none = await run({}, false);
  assert.ok(!none.ctx.prompt.includes("mina/") && !none.ctx.prompt.includes("notes search") && !none.ctx.prompt.includes("For history before this chat"));
  const withDocs = await run({ historySearch: "rg {q}" }, true);
  assert.ok(withDocs.ctx.prompt.includes("mina/") && withDocs.ctx.prompt.includes("`rg <phrase>`"));
});

test("the name set mid-chat applies to the next context request; the budget counts the prompt of that chat", async () => {
  const { r, ctx } = await run({}, false);
  assert.ok(ctx.budget.viewBytes > Buffer.byteLength(ctx.prompt, "utf8"), "the prompt is part of the fixed bytes the budget sees");
  cfg(r, { profiles: { default: { agentName: "Marmoset" } } });
  const again = await r.post("/v1/context", { repo: r.repo, ...ctxReq() });
  assert.match(again.prompt, /^You are Marmoset,/);
  assert.match((again.blocks as string[]).join(""), /\n1 marmoset: short reply/);
  const st = (await r.call("GET", `/v1/status?repo=${encodeURIComponent(r.repo)}`)).body.text as string;
  assert.match(st, /agentName Marmoset \(user\)/);
  assert.match(st, /historySearch none \(default\)/);
});

test("an agent name that is not one word is a 400 naming the key", async () => {
  const r = await boot({ llm: fakeLlm() });
  cfg(r, { profiles: { default: { agentName: "two words" } } });
  const x = await r.call("POST", "/v1/context", { repo: r.repo, ...ctxReq() });
  assert.equal(x.status, 400);
  assert.match(x.body.error, /agentName/);
});

test("through the proxy: the system prompt Claude Code sends is the daemon's prompt for that repo, name included", async () => {
  const { fakeAnthropic, proxyOn, ccPost } = await import("./proxy-helpers.ts");
  const { ccReq, user } = await import("./fixtures.ts");
  const r = await boot({ llm: fakeLlm() });
  cfg(r, { profiles: { default: { agentName: "Zed", historySearch: "rg {q}" } } });
  const up = await fakeAnthropic({ stops: ["end_turn"] });
  const p = await proxyOn({ PYGMY_PROXY_UPSTREAM: up.url, PYGMY_REPO: r.repo }, r.home);
  assert.equal((await ccPost(p.port, ccReq([user("a question")], r.repo))).status, 200);
  const sys = up.messages()[0].json.system.map((b: any) => b.text) as string[];
  const prompt = sys.find((t) => t.startsWith("You are Zed,"))!;
  assert.ok(prompt && prompt.includes("`rg <phrase>`") && !/pygmy/i.test(prompt));
  assert.ok(!sys.some((t) => t.startsWith("You are Pygmy")));
});
