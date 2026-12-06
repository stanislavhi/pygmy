import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after } from "node:test";
import { boot, mkdir, msgs, settled } from "./helpers.ts";
import { DEFAULT_MODEL, UpstreamError, makeFetchLlm, messagesUrl, upstreamFromEnv } from "../src/llm-fetch.ts";

const SECRET = "SECRET-VALUE-123";
const servers: ReturnType<typeof createServer>[] = [];
after(() => servers.forEach((s) => (s.closeAllConnections(), s.close())));

async function upstream(answer: (n: number) => { status: number; body: unknown }) {
  const seen: { url: string; headers: Record<string, any>; body: any }[] = [];
  const s = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    seen.push({ url: req.url!, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
    const a = answer(seen.length);
    res.writeHead(a.status, { "content-type": "application/json" });
    res.end(JSON.stringify(a.body));
  });
  servers.push(s);
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, seen };
}
const ok = { status: 200, body: { content: [{ type: "thinking", thinking: "t" }, { type: "text", text: "S" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 1 } } };
const headersFile = () => {
  const f = join(mkdir("pygmy-hdr-"), "h.json");
  fs.writeFileSync(f, JSON.stringify({ "x-api-key": SECRET, "x-extra": "other-" + SECRET }), { mode: 0o600 });
  return f;
};
const view = (extra: string[] = []) => [{ role: "user" as const, content: ["<chat>\n0+1|a\n", "1+1|b\n</chat>", "Compaction: merge", ...extra].map((text) => ({ type: "text" as const, text })) }];

test("upstreamFromEnv: no URL means no upstream; model defaults to claude-haiku-5-5", () => {
  assert.equal(upstreamFromEnv({}), undefined);
  assert.equal(upstreamFromEnv({ PYGMY_UPSTREAM_URL: "  " }), undefined);
  assert.deepEqual(upstreamFromEnv({ PYGMY_UPSTREAM_URL: "http://x/", PYGMY_UPSTREAM_HEADERS_FILE: "/h" }), { url: "http://x/", headersFile: "/h", model: DEFAULT_MODEL });
  assert.equal(upstreamFromEnv({ PYGMY_UPSTREAM_URL: "http://x", PYGMY_MODEL: "m2" })!.model, "m2");
  assert.equal(DEFAULT_MODEL, "claude-haiku-5-5");
  assert.equal(messagesUrl("http://x:1///"), "http://x:1/v1/messages");
});

test("request shape: model, thinking per job, system and prefix cache marks, headers from the file, reply mapping", async () => {
  const up = await upstream(() => ok);
  const llm = makeFetchLlm({ url: up.url, headersFile: headersFile(), model: DEFAULT_MODEL });
  const reply = await llm("SYSTEM", view(), undefined, { job: "merge" });
  await llm("SYSTEM", view(), undefined, { job: "leaf" });
  const [a, b] = up.seen;
  assert.equal(a.url, "/v1/messages");
  assert.equal(a.headers["x-api-key"], SECRET);
  assert.equal(a.headers["anthropic-version"], "2023-06-01");
  assert.equal(a.body.model, "claude-haiku-5-5");
  assert.deepEqual(a.body.thinking, { type: "adaptive" });
  assert.equal(a.body.output_config.effort, "high", "merge: high");
  assert.equal(b.body.output_config.effort, "medium", "leaf: medium");
  assert.equal(a.body.max_tokens, 16000);
  assert.deepEqual(a.body.system, [{ type: "text", text: "SYSTEM", cache_control: { type: "ephemeral" } }]);
  const c = a.body.messages[0].content;
  assert.deepEqual(c[0], { type: "text", text: "<chat>\n0+1|a\n", cache_control: { type: "ephemeral" } }, "last whole <chat> block before the one holding </chat>");
  assert.equal(c[1].cache_control, undefined);
  assert.deepEqual(c[2].cache_control, { type: "ephemeral" }, "last block of the request");
  assert.deepEqual(reply, { content: [{ type: "text", text: "S" }], stopReason: "stop", usage: { input: 5, output: 2, cacheRead: 3, cacheWrite: 1 } });
});

test("upstream errors carry status and type only: header values and response text never appear", async () => {
  const up = await upstream(() => ({ status: 401, body: { error: { type: "authentication_error", message: `bad key ${SECRET}` } } }));
  const llm = makeFetchLlm({ url: up.url, headersFile: headersFile(), model: "m" });
  const e: any = await llm("S", view(), undefined, { job: "leaf" }).catch((x) => x);
  assert.ok(e instanceof UpstreamError);
  assert.equal(e.status, 401);
  assert.ok(!String(e.message).includes(SECRET) && !String(e.stack).includes(SECRET));
  const bad = makeFetchLlm({ url: up.url, headersFile: "/nonexistent/h.json", model: "m" });
  await assert.rejects(bad("S", view(), undefined), /headers file unreadable/);
});

test("daemon with PYGMY_UPSTREAM_* builds a long leaf through the upstream; on 401 errors.jsonl, status and every file under the home hold no header value", async () => {
  const good = await upstream(() => ok);
  const env = (url: string, home: string) => ({ PYGMY_HOME: home, PYGMY_UPSTREAM_URL: url, PYGMY_UPSTREAM_HEADERS_FILE: headersFile(), PYGMY_MODEL: "my-model" });
  const home1 = mkdir("pygmy-home-");
  const r1 = await boot({ home: home1, llm: undefined, env: env(good.url, home1) });
  await r1.append("cc", msgs(1, 0, 700));
  const h1 = r1.d.chat(r1.repo);
  await settled(h1);
  assert.equal(h1.tree.get(0, 0)?.text, "S");
  assert.equal(good.seen[0].body.model, "my-model");
  assert.match((await r1.call("GET", `/v1/status?repo=${encodeURIComponent(r1.repo)}`)).body.text, /compactor: upstream configured, model my-model/);

  const bad = await upstream(() => ({ status: 401, body: { error: { type: "authentication_error", message: `bad key ${SECRET}` } } }));
  const home2 = mkdir("pygmy-home-");
  const r2 = await boot({ home: home2, llm: undefined, env: env(bad.url, home2) });
  await r2.append("cc", msgs(1, 0, 700));
  const h2 = r2.d.chat(r2.repo);
  await settled(h2);
  const errs = fs.readFileSync(join(h2.dir, "errors.jsonl"), "utf8");
  assert.match(errs, /"cls":"auth","status":401,"type":"authentication_error"/);
  assert.ok(h2.tree.get(0, 0)?.text.endsWith("(auto-clipped)"), "after 3 failed tries the deterministic fallback is the node");
  const status = (await r2.call("GET", `/v1/status?repo=${encodeURIComponent(r2.repo)}`)).body.text as string;
  assert.match(status, /try 3: auth 401 authentication_error/);
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((x) => (x.isDirectory() ? walk(join(d, x.name)) : x.isFile() && !fs.lstatSync(join(d, x.name)).isSocket() ? [join(d, x.name)] : []));
  for (const f of walk(home2)) {
    if (f.includes("/main/") || f.includes("/tree/")) continue; // chat text itself, not diagnostics
    assert.ok(!fs.readFileSync(f, "utf8").includes(SECRET), `${f} holds no header value`);
  }
  assert.ok(!status.includes(SECRET));
});
