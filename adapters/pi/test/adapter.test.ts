// The extension as pi drives it (fake pi, temp HOME): activation, store location, compaction hooks, split mode, import-all, what it imports.
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { repoKey, slugOf } from "../../../packages/core/src/io/repo.ts";
import { ADAPTER, fakeEnv, fakePi, tmpdir } from "./rig.ts";

const T = Date.parse("2026-01-01T00:00:05.000Z");
const OLD = [
  { role: "user", content: "OLD-question", timestamp: T - 20 },
  { role: "assistant", content: [{ type: "text", text: "OLD-answer" }], timestamp: T - 10 },
];
const entry = (id: string, ts: string, message: any) => ({ type: "message", id, timestamp: ts, message });
const oldBranch = [entry("e1", "2026-01-01T00:00:00.000Z", OLD[0]), entry("e2", "2026-01-01T00:00:05.000Z", OLD[1])];
const proj = (entries: any[]) => entries.map((e) => ({ sourceEntry: e, messages: e.message ? [e.message] : [] }));

async function boot(o: { branch?: any[]; projection?: any[]; flags?: Record<string, unknown>; env?: Record<string, string | undefined>; mode?: string; start?: boolean } = {}) {
  const home = tmpdir("pygmy-home-");
  const cwd = tmpdir("pygmy-repo-");
  const keep = { ...process.env };
  process.env.HOME = home;
  for (const k of ["PI_SUBAGENT_DEPTH", "PYGMY_PI_AUTO"]) delete process.env[k];
  for (const [k, v] of Object.entries(o.env ?? {})) v === undefined ? delete process.env[k] : (process.env[k] = v);
  const env = fakeEnv({ cwd, branch: () => o.branch ?? [], projection: () => o.projection ?? proj(o.branch ?? []), mode: o.mode });
  const fp = fakePi(o.flags);
  const index = await import(join(ADAPTER, "index.ts"));
  index.default(fp.pi);
  if (o.start !== false) await fp.emit("session_start", {}, env.ctx);
  const root = join(home, ".pi", "agent", "pygmy");
  const stop = async () => {
    await fp.emit("session_shutdown", {}, env.ctx);
    for (const k of ["HOME", "PI_SUBAGENT_DEPTH", "PYGMY_PI_AUTO"]) keep[k] === undefined ? delete process.env[k] : (process.env[k] = keep[k]);
    for (const d of [home, cwd]) fs.rmSync(d, { recursive: true, force: true });
  };
  return { fp, env, home, cwd, root, stop, chat: join(root, slugOf(repoKey(cwd))) };
}
const turn = async (b: Awaited<ReturnType<typeof boot>>) => {
  const ev: any = { systemPromptOptions: { appendSystemPrompt: "" } };
  await b.fp.emit("before_agent_start", ev, b.env.ctx);
  return ev.systemPromptOptions.appendSystemPrompt as string;
};

test("registers the flags, command, tools and handlers", async () => {
  const b = await boot({ start: false });
  try {
    assert.deepEqual([...b.fp.flags.keys()].sort(), ["pygmy", "pygmy-concurrency", "pygmy-model", "pygmy-prefix-kb", "pygmy-read", "pygmy-tail-kb", "pygmy-tail-step-kb", "pygmy-turn-kb", "pygmy-view-high-kb", "pygmy-view-low-kb"]);
    assert.deepEqual([...b.fp.flags].map(([k, f]: any) => [k, f.type, f.default]).sort(), [["pygmy", "boolean", false], ["pygmy-concurrency", "string", "4"], ["pygmy-model", "string", ""], ["pygmy-prefix-kb", "string", "256"], ["pygmy-read", "boolean", false], ["pygmy-tail-kb", "string", "256"], ["pygmy-tail-step-kb", "string", "64"], ["pygmy-turn-kb", "string", "0"], ["pygmy-view-high-kb", "string", "128"], ["pygmy-view-low-kb", "string", "64"]]);
    assert.deepEqual([...b.fp.commands.keys()], ["pygmy"]);
    assert.deepEqual([...b.fp.handlers.keys()].sort(), ["agent_end", "agent_start", "before_agent_start", "before_provider_request", "context", "message_end", "session_before_compact", "session_shutdown", "session_start"]);
    assert.equal(b.fp.tools.size, 0, "tools appear on first activation");
  } finally {
    await b.stop();
  }
});

test("on in an interactive session: the chat is in ~/.pi/agent/pygmy/<slug>, the tools appear, the prompt is Pygmy's; nothing else is created", async () => {
  const b = await boot();
  try {
    assert.deepEqual(fs.readdirSync(b.root), [slugOf(repoKey(b.cwd))], "one chat folder, named by the slug");
    assert.ok(fs.existsSync(join(b.chat, "lock")) && fs.existsSync(join(b.chat, "view.json")));
    assert.deepEqual([...b.fp.tools.keys()].sort(), ["chats", "date", "pin", "unpin", "zoom"]);
    assert.deepEqual(fs.readdirSync(join(b.home, ".pi", "agent")), ["pygmy"], "nothing but the store under the agent folder");
    assert.ok(!fs.existsSync(join(b.home, ".pygmy")), "no daemon home is created");
    const { PROMPT } = await import(join(ADAPTER, "session.ts"));
    const added = await turn(b);
    assert.equal(added, PROMPT);
    assert.match(added, /^You are Pygmy, /);
    assert.equal(await turn(b), PROMPT, "a second turn does not stack it");
    const text = (name: string, p: any) => b.fp.tools.get(name).execute("id", p).then((r: any) => r.content[0].text);
    assert.match(await text("pin", { id: 0 }), /does not exist|pinned/);
  } finally {
    await b.stop();
  }
});

test("off: a subagent, PYGMY_PI_AUTO=0 or rpc mode leave pi plain and create nothing; a live lock of another process gives a read-only side session", async () => {
  for (const o of [{ env: { PI_SUBAGENT_DEPTH: "1" } }, { env: { PYGMY_PI_AUTO: "0" } }, { mode: "rpc" }]) {
    const b = await boot(o);
    try {
      assert.equal(fs.existsSync(b.root), false, JSON.stringify(o));
      assert.equal(b.fp.tools.size, 0);
      assert.equal(await b.fp.emit("context", { messages: [{ role: "user", content: "x", timestamp: 1 }] }, b.env.ctx), undefined);
    } finally {
      await b.stop();
    }
  }
  const b = await boot({ start: false });
  try {
    const dir = b.chat;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, "lock"), String(process.ppid)); // a live pid that is not ours
    await b.fp.emit("session_start", {}, b.env.ctx);
    assert.match(b.env.notes.map((n) => n[0]).join("\n"), /pygmy: read-only \(chat held by pid \d+\)/);
    assert.equal(b.fp.tools.size, 5, "the recall tools read the chat");
    assert.deepEqual(fs.readdirSync(dir), ["lock"], "nothing is written to the chat");
    fs.rmSync(join(dir, "lock"));
  } finally {
    await b.stop();
  }
});

test("session_before_compact: threshold is cancelled while the turn sends the view; overflow is not and limits pi's summarizer to the prefix (same object, edited in place)", async () => {
  // pi compacted before: the projection starts with a compaction entry that stands for e1; e2 is the boundary
  const summary = { role: "compactionSummary", summary: "S", timestamp: T - 5 };
  const projection = [{ sourceEntry: { id: "c1", type: "compaction" }, messages: [summary] }, { sourceEntry: oldBranch[1], messages: [OLD[1]] }];
  const b = await boot({ branch: oldBranch, projection });
  try {
    assert.match(b.env.notes.map((n) => n[0]).join("\n"), /forward only/);
    const prep = () => ({ messagesToSummarize: [summary, OLD[0], OLD[1], { role: "user", content: "post", timestamp: T - 5_000_000 }, { role: "user", content: "later", timestamp: T + 99 }] });
    const p0 = prep();
    assert.equal(await b.fp.emit("session_before_compact", { reason: "threshold", preparation: p0 }, b.env.ctx), undefined, "before the first turn the view is not in use: pi's own threshold compaction runs");
    assert.deepEqual(p0.messagesToSummarize.map((m: any) => m.timestamp), [T - 5, T - 10], "the prefix limit applies in split mode whether or not the view is in use");
    await turn(b);
    const p1 = prep();
    assert.deepEqual(await b.fp.emit("session_before_compact", { reason: "threshold", preparation: p1 }, b.env.ctx), { cancel: true });
    const p2 = prep();
    const same = p2.messagesToSummarize;
    assert.equal(await b.fp.emit("session_before_compact", { reason: "overflow", preparation: p2 }, b.env.ctx), undefined);
    assert.deepEqual(p2.messagesToSummarize.map((m: any) => m.timestamp), [T - 5, T - 10], "summary and the projected prefix message only: no pre-boundary message pi dropped, no post-boundary one");
    assert.notEqual(p2.messagesToSummarize, same);
  } finally {
    await b.stop();
  }
});

test("split mode through the extension: context = pi's projected prefix, the view, the new message; and import-all is refused without touching the chat", async () => {
  const summary = { role: "compactionSummary", summary: "S", timestamp: T - 5 };
  const projection = [{ sourceEntry: { id: "c1", type: "compaction" }, messages: [summary] }, { sourceEntry: oldBranch[1], messages: [OLD[1]] }];
  const b = await boot({ branch: oldBranch, projection });
  try {
    await turn(b);
    const u = { role: "user", content: "NEW", timestamp: T + 50 };
    await b.fp.emit("message_end", { message: u }, b.env.ctx);
    const out = await b.fp.emit("context", { messages: [summary, OLD[1], u] }, b.env.ctx);
    assert.equal(out.messages.length, 4);
    assert.equal(out.messages[0], summary, "pi's own prefix objects");
    assert.equal(out.messages[1], OLD[1]);
    assert.match(out.messages[2].content.map((x: any) => x.text).join(""), /<chat>[\s\S]*<recent>/);
    assert.equal(out.messages[3], u);
    const marks = fs.readFileSync(join(b.chat, "sessions.json"), "utf8");
    const count = fs.readFileSync(join(b.chat, "main", fs.readdirSync(join(b.chat, "main"))[0]), "utf8");
    b.env.notes.length = 0;
    for (const a of ["import-all", "import-all --reset"]) await b.fp.command(a, b.env.ctx);
    assert.deepEqual(b.env.notes.map((n) => n[1]), ["warning", "warning"]);
    for (const [m] of b.env.notes) assert.match(m, /import-all is not available in a split session/);
    assert.equal(fs.readFileSync(join(b.chat, "sessions.json"), "utf8"), marks, "boundary and marks untouched");
    assert.equal(fs.readFileSync(join(b.chat, "main", fs.readdirSync(join(b.chat, "main"))[0]), "utf8"), count, "the log untouched");
    assert.ok(!fs.existsSync(join(b.chat, "import-in-progress")));
    assert.match((await (async () => (b.env.notes.length = 0, await b.fp.command("status", b.env.ctx), b.env.notes[0][0]))()), /mode: split \(boundary 2026-01-01T00:00:05\.000Z, entry e2\)/);
  } finally {
    await b.stop();
  }
});

test("import-all in a normal session: the dry run only reports; a bad argument prints the usage", async () => {
  const b = await boot({ flags: { pygmy: true }, branch: [entry("m1", "2026-01-01T00:00:01.000Z", { role: "user", content: "hello there", timestamp: T - 4000 })] });
  try {
    b.env.notes.length = 0;
    await b.fp.command("import-all", b.env.ctx);
    assert.match(b.env.notes[0][0], /would rebuild chat .* from empty/);
    assert.equal(b.env.notes[0][1], "info");
    await b.fp.command("import-all --bogus", b.env.ctx);
    assert.match(b.env.notes[1][0], /^usage: \/pygmy/);
  } finally {
    await b.stop();
  }
});

test("pins and zoom through the tools and /pygmy pin: the same text", async () => {
  const b = await boot({ flags: { pygmy: true } });
  try {
    const ctx = b.env.ctx;
    for (const m of [{ role: "user", content: "remember the colour is teal", timestamp: 5_000 }, { role: "assistant", content: [{ type: "text", text: "noted" }], timestamp: 5_001 }]) await b.fp.emit("message_end", { message: m }, ctx);
    const call = async (n: string, p: any) => (await b.fp.tools.get(n).execute("id", p)).content[0].text;
    assert.match(await call("zoom", { id: 1, n: 1 }), /^message 1 \(user\):\nremember the colour is teal/);
    assert.equal(await call("pin", { id: 1 }), "pinned message 1; it shows in <pinned> from the next turn");
    assert.match(await call("pin", { id: 1 }), /already/);
    b.env.notes.length = 0;
    await b.fp.command("pins", ctx);
    assert.match(b.env.notes[0][0], /remember the colour is teal/);
    assert.equal(await call("unpin", { id: 1 }), "unpinned message 1; it leaves <pinned> from the next turn");
    await b.fp.command("pin", ctx); // no id: the newest pygmy message
    assert.match(b.env.notes.at(-1)![0], /pinned message 2/);
  } finally {
    await b.stop();
  }
});

// ---- what the adapter imports ---------------------------------------------------------------------------------------------------------------

const importsOf = (file: string): string[] => {
  const src = fs.readFileSync(file, "utf8");
  return [...src.matchAll(/(?:import|export)\s[^"';]*?from\s+"([^"]+)"|import\(\s*"([^"]+)"\s*\)/g)].map((m) => m[1] ?? m[2]).filter((s) => s.startsWith("."));
};
function closure(entry: string): Set<string> {
  const seen = new Set<string>();
  const walk = (f: string) => {
    if (seen.has(f)) return;
    seen.add(f);
    for (const i of importsOf(f)) walk(resolve(dirname(f), i));
  };
  walk(entry);
  return seen;
}

test("the adapter reaches packages/core and nothing from packages/daemon, and no npm package of its own", () => {
  const all = closure(join(ADAPTER, "index.ts"));
  const files = [...all];
  assert.ok(files.some((f) => f.includes("/packages/core/src/turn-plan.ts")), "planTurn is used");
  assert.ok(files.some((f) => f.includes("/packages/core/src/io/store.ts")) && files.some((f) => f.includes("/packages/core/src/io/compactor.ts")), "the io code is core's");
  assert.deepEqual(files.filter((f) => f.includes("/packages/daemon/")), []);
  assert.deepEqual(files.filter((f) => !f.includes("/packages/core/src/") && !f.startsWith(ADAPTER)), [], "every file is the adapter's or core's");
  const bare = new Set<string>();
  for (const f of files) for (const m of fs.readFileSync(f, "utf8").matchAll(/from\s+"([^".][^"]*)"/g)) bare.add(m[1]);
  assert.deepEqual([...bare].filter((s) => !s.startsWith("node:")).sort(), ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "typebox"], "only what pi supplies");
  const pkg = JSON.parse(fs.readFileSync(join(ADAPTER, "..", "package.json"), "utf8"));
  assert.deepEqual(Object.keys(pkg.peerDependencies).sort(), ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "typebox"]);
  assert.equal(pkg.dependencies, undefined, "host packages are not dependencies (pi would warn)");
  assert.deepEqual(pkg.pi.extensions, ["./src/index.ts"]);
  assert.ok(fs.existsSync(join(ADAPTER, "..", pkg.pi.extensions[0])));
});

