import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { boot, fakeLlm, mkdir, msgs, settled, rawCall } from "./helpers.ts";

test("append: ids are contiguous across requests and batches", async () => {
  const r = await boot();
  assert.deepEqual((await r.append("pi", msgs(3))).ids, [0, 1, 2]);
  assert.deepEqual((await r.append("pi", msgs(2))).ids, [3, 4]);
  assert.deepEqual((await r.append("cc", [{ kind: "echo", text: "e" }])).ids, [5]);
  assert.equal(r.d.chat(r.repo).count, 6);
});

test("append: two clients, 2 x 200 items interleaved: no lost or duplicate ids, per-client order kept, one leaf per message", async () => {
  const r = await boot({ llm: fakeLlm() });
  const send = async (agent: string) => {
    const ids: number[] = [];
    for (let k = 0; k < 200; k++) ids.push(...(await r.append(agent, [{ kind: "user", text: `${agent}-${k} ` + "y".repeat(40) }])).ids);
    return ids;
  };
  const [a, b] = await Promise.all([send("pi"), send("cc")]);
  const all = [...a, ...b].sort((x, y) => x - y);
  assert.deepEqual(all, Array.from({ length: 400 }, (_, i) => i), "ids are exactly 0..399, none twice");
  assert.deepEqual(a, [...a].sort((x, y) => x - y), "client pi: ids rise in send order");
  assert.deepEqual(b, [...b].sort((x, y) => x - y));
  const h = r.d.chat(r.repo);
  for (const [agent, ids] of [["pi", a], ["cc", b]] as const)
    ids.forEach((id, k) => {
      const m = h.readMessage(id)!;
      assert.equal(m.agent, agent);
      assert.ok(m.text.startsWith(`${agent}-${k} `), "store order equals the order the daemon received each client's items");
    });
  await settled(h);
  const leaves = new Map<number, number>();
  for (const f of fs.readdirSync(join(h.dir, "tree")))
    for (const line of fs.readFileSync(join(h.dir, "tree", f), "utf8").split("\n").filter(Boolean)) {
      const n = JSON.parse(line);
      if (n.l === 0) leaves.set(n.i, (leaves.get(n.i) ?? 0) + 1);
    }
  assert.equal(leaves.size, 400);
  assert.ok([...leaves.values()].every((c) => c === 1), "no duplicate leaf records");
});

test("append: calls made without awaiting run in call order on the chat's queue", async () => {
  const r = await boot();
  const h = r.d.chat(r.repo);
  const calls = Array.from({ length: 50 }, (_, k) => h.append("pi", [{ kind: "user", text: `q${k}` }, { kind: "user", text: `q${k}b` }]));
  const ids = (await Promise.all(calls)).flat();
  assert.deepEqual(ids, Array.from({ length: 100 }, (_, i) => i));
  assert.equal(h.readMessage(98)?.text, "q49");
});

test("append: a client key makes a resend idempotent, also inside one request and after a restart", async () => {
  const r = await boot();
  const first = await r.append("cc", [{ kind: "user", text: "a", key: "k1" }, { kind: "user", text: "b", key: "k2" }]);
  assert.deepEqual(first.ids, [0, 1]);
  const again = await r.append("cc", [{ kind: "user", text: "a", key: "k1" }, { kind: "user", text: "c" }, { kind: "user", text: "d", key: "k3" }, { kind: "user", text: "d", key: "k3" }]);
  assert.deepEqual(again.ids, [0, 2, 3, 3]);
  assert.equal(r.d.chat(r.repo).count, 4, "the resent items stored nothing");
  await r.stop();
  const r2 = await boot({ home: r.home, repo: r.repo });
  assert.deepEqual((await r2.append("cc", [{ kind: "user", text: "b", key: "k2" }])).ids, [1]);
  assert.equal(r2.d.chat(r.repo).count, 4);
  assert.equal(r2.d.chat(r.repo).readMessage(3)?.key, "k3");
});

test("one repo from two agents is one chat and each message keeps its agent", async () => {
  const r = await boot();
  await r.append("pi", [{ kind: "user", text: "from pi" }]);
  await r.append("cc", [{ kind: "user", text: "from cc" }]);
  await r.append("other-agent_1.x", [{ kind: "note", text: "n" }]);
  assert.equal(fs.readdirSync(join(r.home, "chats")).length, 1);
  const h = r.d.chat(r.repo);
  assert.deepEqual([0, 1, 2].map((i) => h.readMessage(i)!.agent), ["pi", "cc", "other-agent_1.x"]);
  assert.ok(fs.readdirSync(join(h.dir, "main")).length >= 1);
});

test("a subdirectory of a git repo maps to the repo's chat, like pi-unii's repoKey", async () => {
  const r = await boot();
  const root = mkdir("pygmy-git-");
  execFileSync("git", ["init", "-q"], { cwd: root });
  fs.mkdirSync(join(root, "sub"));
  await r.append("pi", [{ kind: "user", text: "a" }], root);
  await r.append("cc", [{ kind: "user", text: "b" }], join(root, "sub"));
  assert.equal(fs.readdirSync(join(r.home, "chats")).length, 1);
  assert.equal(r.d.chat(root).count, 2);
});

test("bad requests get 4xx JSON errors and the server keeps serving", async () => {
  const r = await boot();
  const bad = async (path: string, body: unknown, status = 400) => {
    const x = await r.call("POST", path, body);
    assert.equal(x.status, status, `${path} ${JSON.stringify(body).slice(0, 60)}`);
    assert.equal(typeof x.body.error, "string");
  };
  await bad("/v1/append", { repo: r.repo, agent: "pi", items: [{ kind: "nope", text: "x" }] });
  await bad("/v1/append", { repo: r.repo, agent: "pi", items: [] });
  await bad("/v1/append", { repo: r.repo, agent: "pi", items: [{ kind: "user", text: 5 }] });
  await bad("/v1/append", { repo: r.repo, agent: "bad agent!", items: [{ kind: "user", text: "x" }] });
  await bad("/v1/append", { repo: "relative/path", agent: "pi", items: [{ kind: "user", text: "x" }] });
  await bad("/v1/append", { repo: join(r.repo, "missing"), agent: "pi", items: [{ kind: "user", text: "x" }] });
  await bad("/v1/append", { repo: r.repo, agent: "pi", items: [{ kind: "user", text: "x".repeat(30_001) }] });
  await bad("/v1/append", { repo: r.repo, agent: "pi", items: [{ kind: "user", text: "x", key: "" }] });
  await bad("/v1/zoom", { repo: r.repo, id: 0, n: 1 }, 404);
  await bad("/nope", { repo: r.repo }, 404);
  const raw = await rawCall(r.d.sock, "POST", "/v1/append", r.d.token, undefined, "{not json");
  assert.equal(raw.status, 400);
  assert.equal(r.d.chat(r.repo).count, 0, "a rejected request stores nothing");
  assert.equal((await r.call("GET", "/v1/health")).status, 200);
});

test("a chat that cannot open answers 500 JSON and the daemon survives", async () => {
  const r = await boot();
  await r.append("pi", msgs(3));
  const dir = r.d.chat(r.repo).dir;
  await r.stop();
  fs.rmSync(join(dir, "view.json"));
  const r2 = await boot({ home: r.home, repo: r.repo });
  const x = await r2.call("POST", "/v1/append", { repo: r.repo, agent: "pi", items: [{ kind: "user", text: "x" }] });
  assert.equal(x.status, 500);
  assert.match(x.body.error, /view\.json is missing/);
  assert.equal((await r2.call("GET", "/v1/health")).status, 200);
});
