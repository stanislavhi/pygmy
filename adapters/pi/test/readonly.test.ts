// Read-only side sessions: a second pi on a chat another live process holds (or --pygmy-read). No model calls.
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { Store } from "../../../packages/core/src/io/store.ts";
import { ChatReader } from "../../../packages/core/src/io/reader.ts";
import { repoKey, slugOf } from "../../../packages/core/src/io/repo.ts";
import { PLACEHOLDER } from "../../../packages/core/src/render.ts";
import { READ_ONLY_NOTE, SNAPSHOT_MAX_BYTES, SideSession, takeSnapshot, tileBuilt } from "../src/readonly.ts";
import { ADAPTER, fakeEnv, fakePi, tmpdir } from "./rig.ts";

const day = (i: number) => Date.UTC(2026, 0, 1 + i, 12);

/** A chat as its owner writes it: n messages; leaves 0..n-2 built; merges 1:0 and 1:1 when n >= 4. */
function mkChat(dir: string, n: number, o: { view?: unknown; pins?: unknown; leafText?: (i: number) => string } = {}): void {
  fs.mkdirSync(dir, { recursive: true });
  const st = new Store(dir);
  for (let i = 0; i < n; i++) st.appendMessage(i % 2 ? "pygmy" : "user", `msg ${i}`, day(i));
  const node = (l: number, i: number, text: string) => st.appendNode({ l, i, text, size: Buffer.byteLength(text) });
  for (let i = 0; i < n - 1; i++) node(0, i, o.leafText ? o.leafText(i) : `sum ${i}`);
  if (n >= 4) {
    node(1, 0, "pair zero");
    node(1, 1, "pair one");
  }
  fs.writeFileSync(join(dir, "view.json"), JSON.stringify({ view: o.view ?? { lines: [[1, 0]], end: 2, draining: false }, curTurn: 0 }));
  fs.writeFileSync(join(dir, "pins.json"), JSON.stringify(o.pins ?? { pins: [1] }));
}

function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    const st = fs.statSync(d);
    out.push(`${d} ${st.size} ${st.mtimeMs} ${st.mode}`);
    if (st.isDirectory()) for (const f of fs.readdirSync(d).sort()) walk(join(d, f));
  };
  walk(dir);
  return out;
}

test("tileBuilt: the largest built aligned node first at each position, leaves (or their placeholder) otherwise", () => {
  const root = tmpdir("pygmy-ro-");
  mkChat(join(root, "c"), 6);
  const t = new ChatReader(root).tree("c");
  assert.deepEqual(tileBuilt(t, 2, 6), [[1, 1], [0, 4], [0, 5]]);
  assert.deepEqual(tileBuilt(t, 0, 6), [[1, 0], [1, 1], [0, 4], [0, 5]]);
  assert.deepEqual(tileBuilt(t, 6, 6), []);
  fs.rmSync(root, { recursive: true });
});

test("takeSnapshot: the owner's view, coarse lines for what follows it, the pins; nothing in the chat changes", () => {
  const root = tmpdir("pygmy-ro-");
  const dir = join(root, "shop-0123456789ab");
  mkChat(dir, 6);
  const before = tree(dir);
  const s = takeSnapshot(new ChatReader(root), "shop-0123456789ab", new Date(day(9)));
  assert.equal(s.count, 6);
  assert.equal(s.fromView, true);
  assert.ok(s.text.startsWith(READ_ONLY_NOTE + "\n\nsnapshot of chat shop-0123456789ab: 6 messages, taken 2026-01-10 "));
  const chat = /<chat>\n([\s\S]*?)<\/chat>\n/.exec(s.text)![1].trimEnd().split("\n");
  assert.deepEqual(chat.map((l) => l.replace(/\|.*\b(pair zero|pair one|sum 4)$/, "|$1")), ["0+2|pair zero", "2+2|pair one", "4+1|sum 4", `5+1|${PLACEHOLDER}`]);
  assert.match(chat[0], /^0\+2\|\[Jan 1-2\] pair zero$/, "date prefix as in the owner's view");
  assert.equal(s.lines, 4);
  assert.match(s.text, /<pinned>\n1 pygmy: msg 1\n<\/pinned>\n$/);
  assert.ok(!s.text.includes("<recent>\n"));
  assert.deepEqual(tree(dir), before, "read-only: no file written, truncated or touched");
  fs.rmSync(root, { recursive: true });
});

test("takeSnapshot: a broken view.json or no pins still gives a snapshot; an empty chat gives empty sections", () => {
  const root = tmpdir("pygmy-ro-");
  mkChat(join(root, "a"), 6, { view: { lines: [[0, 3]], end: 1 }, pins: [] });
  const a = takeSnapshot(new ChatReader(root), "a");
  assert.deepEqual(/<chat>\n([\s\S]*?)<\/chat>/.exec(a.text)![1].trimEnd().split("\n").map((l) => l.split("|")[0]), ["0+2", "2+2", "4+1", "5+1"]);
  assert.ok(!a.text.includes("<pinned>\n"));
  fs.mkdirSync(join(root, "empty"));
  const e = takeSnapshot(new ChatReader(root), "empty");
  assert.equal(e.count, 0);
  assert.match(e.text, /<chat>\n<\/chat>\n$/);
  fs.rmSync(root, { recursive: true });
});

test("takeSnapshot: over the size cap it falls back to the coarsest lines of the whole chat", () => {
  const root = tmpdir("pygmy-ro-");
  const n = 700;
  mkChat(join(root, "big"), n, { view: { lines: [], end: 0, draining: false }, pins: [], leafText: (i) => `leaf ${i} ` + "w".repeat(480) });
  const s = takeSnapshot(new ChatReader(root), "big");
  assert.ok(Buffer.byteLength(s.text) <= SNAPSHOT_MAX_BYTES);
  assert.equal(s.fromView, false);
  assert.deepEqual(/<chat>\n([\s\S]*?)<\/chat>/.exec(s.text)![1].trimEnd().split("\n").map((l) => l.split("|")[0]), ["0+512", "512+128", "640+32", "672+16", "688+8", "696+4"]);
  fs.rmSync(root, { recursive: true });
});

test("SideSession: owner pid from the live lock, describe() names it and the snapshot", () => {
  const root = tmpdir("pygmy-ro-");
  const dir = join(root, "shop-0123456789ab");
  mkChat(dir, 6);
  fs.writeFileSync(join(dir, "lock"), String(process.ppid));
  const s = new SideSession(new ChatReader(root), "/w/shop", dir, false);
  assert.equal(s.owner(), process.ppid);
  assert.match(s.describe(), /^pygmy chat: \/w\/shop \(read-only side session\)\nheld by pid \d+\nsnapshot: 6 messages, 4 lines, \d+ KB, the owner's view, taken /);
  fs.rmSync(join(dir, "lock"));
  assert.equal(s.owner(), undefined);
  assert.match(new SideSession(new ChatReader(root), "/w/shop", dir, true).describe(), /--pygmy-read\)\nno live owner: \/pygmy on takes the chat/);
  fs.rmSync(root, { recursive: true });
});

async function boot(o: { flags?: Record<string, unknown>; held?: boolean } = {}) {
  const home = tmpdir("pygmy-home-");
  const cwd = tmpdir("pygmy-repo-");
  const keep = { ...process.env };
  process.env.HOME = home;
  for (const k of ["PI_SUBAGENT_DEPTH", "PYGMY_PI_AUTO", "PYGMY_HISTORY_SEARCH"]) delete process.env[k];
  const chat = join(home, ".pi", "agent", "pygmy", slugOf(repoKey(cwd)));
  mkChat(chat, 6);
  if (o.held !== false) fs.writeFileSync(join(chat, "lock"), String(process.ppid)); // a live pid that is not ours
  const env = fakeEnv({ cwd, branch: () => [], projection: () => [] });
  const fp = fakePi(o.flags);
  (await import(join(ADAPTER, "index.ts"))).default(fp.pi);
  await fp.emit("session_start", {}, env.ctx);
  const stop = async () => {
    await fp.emit("session_shutdown", {}, env.ctx);
    for (const k of ["HOME"]) keep[k] === undefined ? delete process.env[k] : (process.env[k] = keep[k]);
    for (const d of [home, cwd]) fs.rmSync(d, { recursive: true, force: true });
  };
  return { fp, env, chat, stop, notes: () => env.notes.map((n) => n[0]).join("\n") };
}
const turn = async (b: Awaited<ReturnType<typeof boot>>) => {
  const ev: any = { systemPromptOptions: { appendSystemPrompt: "" } };
  await b.fp.emit("before_agent_start", ev, b.env.ctx);
  return ev.systemPromptOptions.appendSystemPrompt as string;
};
const tool = async (b: Awaited<ReturnType<typeof boot>>, name: string, p: any) => (await b.fp.tools.get(name).execute("t", p)).content[0].text as string;

test("a held chat: the second pi starts read-only, sends the frozen snapshot, reads through the tools, writes nothing", async () => {
  const b = await boot();
  const { READ_ONLY_PIN } = await import(join(ADAPTER, "tools.ts")); // after rig.ts registered the stubs
  try {
    const before = tree(b.chat);
    assert.match(b.notes(), /pygmy: read-only \(chat held by pid \d+\): snapshot of 6 messages in the prompt/);
    assert.deepEqual([...b.fp.tools.keys()].sort(), ["chats", "date", "pin", "unpin", "zoom"]);
    const { PROMPT } = await import(join(ADAPTER, "session.ts"));
    const p1 = await turn(b);
    assert.ok(p1.startsWith(PROMPT + "\n\n" + READ_ONLY_NOTE), "the pygmy prompt, then the note and the snapshot");
    assert.match(p1, /<chat>\n0\+2\|\[Jan 1-2\] pair zero\n/);
    assert.match(p1, /<pinned>\n1 pygmy: msg 1\n/);
    assert.equal(await turn(b), p1, "frozen: byte-identical on the next turn");
    assert.equal(await b.fp.emit("context", { messages: [{ role: "user", content: "x", timestamp: 1 }] }, b.env.ctx), undefined, "pi's own messages are sent");
    await b.fp.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "side answer" }], timestamp: day(20) } }, b.env.ctx);
    assert.equal(await b.fp.emit("session_before_compact", { reason: "threshold", preparation: {} }, b.env.ctx), undefined, "pi compacts its own context as usual");
    const slug = slugOf(repoKey(b.env.ctx.cwd));
    assert.match(await tool(b, "zoom", { id: 0, n: 2 }), new RegExp(`^chat ${slug}:\\n0\\+1\\|sum 0\\n1\\+1\\|sum 1$`));
    assert.match(await tool(b, "zoom", { id: 3, n: 1 }), /msg 3$/);
    assert.match(await tool(b, "date", { id: 2 }), /2026-01-03T12:00:00/);
    assert.match(await tool(b, "chats", {}), /6 messages.*\(this chat\)/);
    assert.equal(await tool(b, "pin", { id: 2 }), READ_ONLY_PIN);
    assert.equal(await tool(b, "unpin", { id: 1 }), READ_ONLY_PIN);
    await b.fp.command("", b.env.ctx);
    assert.match(b.notes(), /pygmy chat: .* \(read-only side session\)\nheld by pid \d+\nsnapshot: 6 messages, 4 lines/);
    await b.fp.command("pin 2", b.env.ctx);
    await b.fp.command("import-all", b.env.ctx);
    assert.match(b.notes(), /read-only side session: pin is done by the session that holds the chat/);
    assert.match(b.notes(), /read-only side session: import-all is done by the session that holds the chat/);
    await b.fp.command("on", b.env.ctx);
    assert.match(b.notes(), /still held by pid \d+; this session stays read-only/);
    assert.deepEqual(tree(b.chat), before, "nothing in the chat was written or touched");
  } finally {
    await b.stop();
  }
});

test("--pygmy-read on a free chat: read-only without a lock; /pygmy on then takes the chat; /pygmy off ends a side session", async () => {
  const b = await boot({ held: false, flags: { "pygmy-read": true } });
  try {
    assert.match(b.notes(), /pygmy: read-only: snapshot of 6 messages/);
    assert.equal(fs.existsSync(join(b.chat, "lock")), false);
    await b.fp.command("status", b.env.ctx);
    assert.match(b.notes(), /--pygmy-read\)\nno live owner: \/pygmy on takes the chat/);
    await b.fp.command("on --no-import", b.env.ctx);
    assert.match(b.notes(), /pygmy: on, chat /);
    assert.equal(fs.readFileSync(join(b.chat, "lock"), "utf8"), String(process.pid));
    assert.ok(!(await turn(b)).includes(READ_ONLY_NOTE), "a writing session sends no snapshot");
  } finally {
    await b.stop();
  }
  const c = await boot({ held: false, flags: { "pygmy-read": true } });
  try {
    await c.fp.command("off", c.env.ctx);
    assert.match(c.notes(), /read-only side session ended/);
    const after = await turn(c);
    assert.equal(after, "", "nothing is added after off: " + c.notes() + "\n---\n" + after.slice(0, 300));
  } finally {
    await c.stop();
  }
});
