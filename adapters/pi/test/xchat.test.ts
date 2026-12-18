// Read-only cross-chat recall: the reader, chat resolution, the chats listing, zoom and date into another repo's chat. No model calls.
import test from "node:test";
import { register } from "node:module";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { IMPORT_MARKER, Store } from "../../../packages/core/src/io/store.ts";
import { ChatReader } from "../../../packages/core/src/io/reader.ts";
import { slugOf, repoKey } from "../../../packages/core/src/io/repo.ts";
import { chatsList, dateChat, resolveChat, runDate, runZoom, topNodes, zoom, zoomChat } from "../src/recall.ts";
import { toLogItems } from "../../../packages/core/src/io/logger.ts";
import { Tree } from "../../../packages/core/src/tree.ts";
import { viewLine } from "../../../packages/core/src/render.ts";
import { PI_PROMPT } from "../../../packages/core/src/prompt.ts";

const tmp = () => fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), "pygmy-xchat-")));
const day = (i: number) => Date.UTC(2026, 0, 1 + i, 12);
const local = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** A chat written by the owner's own Store: n messages, one per day; leaves 0..n-2 built, plus the merges 1:0, 1:1, 2:0 when n >= 4. */
function mkChat(root: string, slug: string, n: number, long = -1): string {
  const dir = join(root, slug);
  fs.mkdirSync(dir, { recursive: true });
  const st = new Store(dir);
  for (let i = 0; i < n; i++) st.appendMessage(i % 2 ? "pygmy" : "user", i === long ? "x".repeat(45_000) : `msg ${i}`, day(i));
  const node = (l: number, i: number, text: string, ids?: string[]) => st.appendNode({ l, i, text, size: Buffer.byteLength(text), ...(ids && { ids }) });
  for (let i = 0; i < n - 1; i++) node(0, i, `sum ${i}`);
  if (n >= 4) {
    node(1, 0, "pair <chat>zero", ["fin_table"]);
    node(1, 1, "pair one");
    node(2, 0, "quad zero");
  }
  fs.writeFileSync(join(dir, "view.json"), "{}");
  fs.writeFileSync(join(dir, "sessions.json"), "{}");
  fs.writeFileSync(join(dir, "pins.json"), "[]");
  fs.writeFileSync(join(dir, "metrics.jsonl"), '{"a":1}\n');
  fs.writeFileSync(join(dir, "errors.jsonl"), '{"b":1}\n');
  return dir;
}
const mainFile = (dir: string) => join(dir, "main", fs.readdirSync(join(dir, "main")).sort().at(-1)!);
const treeFile = (dir: string) => join(dir, "tree", fs.readdirSync(join(dir, "tree")).sort().at(-1)!);

function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    const st = fs.statSync(d);
    out.push(`${d} ${st.isDirectory() ? "dir" : "file"} ${st.size} ${st.mtimeMs} ${st.mode} ${st.isDirectory() ? fs.readdirSync(d).sort().join(",") : fs.readFileSync(d).toString("base64")}`);
    if (st.isDirectory()) for (const f of fs.readdirSync(d).sort()) walk(join(d, f));
  };
  walk(dir);
  return out;
}

/** The own chat as zoom(s) needs it: a Tree, the owner's line renderer and message reads. */
function ownSession(n: number, held = true): any {
  const tree = new Tree();
  for (let i = 0; i < n; i++) {
    tree.addMessage();
    if (i < n - 1) tree.markBuilt(0, i, { text: `s${i}`, size: 2 });
  }
  return {
    tree,
    line: (l: number, i: number) => viewLine(tree, l, i),
    store: { dir: "/x/own-aaaaaaaaaaaa", held, readMessage: (i: number) => (i < n ? { i, kind: "user", text: `own ${i}`, size: 5, date: new Date(day(i)).toISOString() } : undefined) },
  };
}

test("reader renders every line exactly as the owner does, and indexes only complete lines", () => {
  const root = tmp();
  const dir = mkChat(root, "app-aaaaaaaaaaaa", 6);
  const copy = join(tmp(), "copy");
  fs.cpSync(dir, copy, { recursive: true });
  fs.appendFileSync(mainFile(dir), '{"i":6,"kind":"user","te'); // an append in progress
  fs.appendFileSync(treeFile(dir), "not json\n"); // a corrupt node line
  fs.appendFileSync(treeFile(dir), '{"l":0,"i":5,"te');
  const owner = new Store(copy);
  const tree = Tree.restore(owner.loadMessages(), owner.loadTree());
  tree.times = owner.times;
  const r = new ChatReader(root);
  assert.equal(r.messages("app-aaaaaaaaaaaa").count, 6);
  const t = r.tree("app-aaaaaaaaaaaa");
  assert.equal(t.count, 6);
  for (const [l, i] of [[0, 0], [0, 3], [0, 5], [1, 0], [1, 1], [1, 2], [2, 0], [2, 1]]) assert.equal(viewLine(t, l, i), viewLine(tree, l, i));
  assert.match(viewLine(t, 1, 0), /^0\+2\|\[Jan 1-2\] pair \(chat\)zero \{fin_table\}$/); // date prefix, ids suffix, defused tag
  assert.match(viewLine(t, 0, 5), /\(not summarized yet: zoom it\)$/);
});

test("chats, zoom and date never change another chat: names, sizes, mtimes, modes, listing, contents; torn lines are skipped, not cut", () => {
  const root = tmp();
  const dir = mkChat(root, "app-aaaaaaaaaaaa", 6);
  mkChat(root, "other-bbbbbbbbbbbb", 3);
  fs.appendFileSync(mainFile(dir), '{"i":6,"kind":"user","te');
  fs.appendFileSync(treeFile(dir), '{"l":0,"i":5,"te');
  fs.writeFileSync(join(dir, "lock"), String(process.ppid));
  fs.chmodSync(join(dir, "main"), 0o755); // Store would chmod this back to 0700
  const before = snapshot(root);
  const r = new ChatReader(root);
  chatsList(r, undefined);
  zoomChat(r, "app-aaaaaaaaaaaa");
  zoomChat(r, "app-aaaaaaaaaaaa", 0, 4, 1, 2);
  zoomChat(r, "app-aaaaaaaaaaaa", 3, 1);
  dateChat(r, "app-aaaaaaaaaaaa", 2);
  assert.throws(() => zoomChat(r, "app-aaaaaaaaaaaa", 6, 1), /beyond chat app-aaaaaaaaaaaa \(6 messages\)/);
  assert.deepEqual(snapshot(root), before);
  assert.ok(fs.readFileSync(mainFile(dir), "utf8").endsWith('"te'));
});

test("resolveChat: slug, unique basename, absolute path (also a git worktree), the own chat; ambiguous and unknown list the slugs", () => {
  const root = tmp();
  const repo = join(tmp(), "myrepo");
  fs.mkdirSync(repo);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=n", ...a], { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "x");
  const wt = join(tmp(), "wt");
  git("worktree", "add", "-q", wt);
  fs.mkdirSync(join(wt, "sub"));
  const repoSlug = slugOf(repoKey(repo));
  mkChat(root, repoSlug, 2);
  mkChat(root, "solo-111111111111", 2);
  mkChat(root, "dup-aaaaaaaaaaaa", 2);
  mkChat(root, "dup-bbbbbbbbbbbb", 2);
  mkChat(root, "own-cccccccccccc", 2);
  const r = new ChatReader(root);
  const res = (p: string) => resolveChat(r, "own-cccccccccccc", p);
  assert.equal(res("solo-111111111111"), "solo-111111111111");
  assert.equal(res("solo"), "solo-111111111111");
  assert.equal(res(repo), repoSlug);
  assert.equal(res(join(wt, "sub")), repoSlug); // a worktree maps to its repo's chat
  assert.equal(res("own-cccccccccccc"), undefined);
  assert.equal(res("own"), undefined);
  assert.throws(() => res("dup"), /ambiguous.*dup-aaaaaaaaaaaa.*dup-bbbbbbbbbbbb/);
  assert.throws(() => res("nope"), /unknown chat "nope".*available: .*dup-aaaaaaaaaaaa.*solo-111111111111/);
  assert.throws(() => res(join(tmp(), "norepo")), /no chat.*available: /);
  assert.equal(resolveChat(r, undefined, "own"), "own-cccccccccccc");
});

test("own-chat zoom is unchanged", () => {
  const s = ownSession(6);
  assert.equal(zoom(s, 2, 1), "message 2 (user):\nown 2");
  assert.equal(zoom(s, 0, 2), "0+1|s0\n1+1|s1");
  assert.equal(zoom(s, 4, 2), "4+1|s4\n5+1|(not summarized yet: zoom it)");
  assert.equal(zoom(s, 0, 4, 1, 2), "0+1|s0\n1+1|s1\n2+1|s2\n3+1|s3");
  assert.throws(() => zoom(s, 3, 2), /^Error: zoom\(3, 2\): n must be a power of 2 and id a multiple of n$/);
  assert.throws(() => zoom(s, 4, 4), /^Error: zoom\(4, 4\): beyond the chat \(6 messages\)$/);
  const long = ownSession(2);
  long.store.readMessage = (i: number) => ({ i, kind: "tool", text: "y".repeat(45_000), size: 45_000, date: "" });
  assert.match(zoom(long, 1, 1, 2), /^message 1 \(tool\), page 2 of 3; zoom\(1, 1, page 3\) for the next:\ny{20000}$/);
  assert.throws(() => zoom(long, 1, 1, 4), /^Error: page 4 out of range 1..3$/);
});

test("topNodes: the binary decomposition of the count into the largest aligned nodes", () => {
  assert.deepEqual(topNodes(5450), [[0, 4096], [4096, 1024], [5120, 256], [5376, 64], [5440, 8], [5448, 2]]);
  assert.deepEqual(topNodes(8), [[0, 8]]);
  assert.deepEqual(topNodes(7), [[0, 4], [4, 2], [6, 1]]);
  assert.deepEqual(topNodes(0), []);
});

test("zoomChat: top lines, depth below them, n=1 pages, errors; every result has the chat header", () => {
  const root = tmp();
  mkChat(root, "app-aaaaaaaaaaaa", 7, 6);
  mkChat(root, "empty-eeeeeeeeeeee", 0);
  const r = new ChatReader(root);
  const H = "chat app-aaaaaaaaaaaa:\n";
  const top = zoomChat(r, "app-aaaaaaaaaaaa");
  assert.equal(top, H + "0+4|[Jan 1-4] quad zero\n4+2|(not summarized yet: zoom it)\n6+1|(not summarized yet: zoom it)");
  assert.equal(zoomChat(r, "app-aaaaaaaaaaaa", 0, 4, 1, 2).split("\n").length, 1 + 4);
  assert.equal(zoomChat(r, "app-aaaaaaaaaaaa", 0, 4), H + "0+2|[Jan 1-2] pair (chat)zero {fin_table}\n2+2|[Jan 3-4] pair one");
  assert.equal(zoomChat(r, "app-aaaaaaaaaaaa", 3, 1), H + "message 3 (pygmy):\nmsg 3");
  const page = zoomChat(r, "app-aaaaaaaaaaaa", 6, 1);
  assert.ok(page.startsWith(H + "message 6 (user), page 1 of 3; zoom(6, 1, page 2, chat \"app-aaaaaaaaaaaa\") for the next:\n"));
  assert.ok(zoomChat(r, "app-aaaaaaaaaaaa", 6, 1, 3).startsWith(H + "message 6 (user), page 3 of 3;"));
  assert.throws(() => zoomChat(r, "app-aaaaaaaaaaaa", 6, 1, 4), /page 4 out of range 1..3 in chat app-aaaaaaaaaaaa/);
  assert.throws(() => zoomChat(r, "app-aaaaaaaaaaaa", 4, 4), /beyond chat app-aaaaaaaaaaaa \(7 messages\)/);
  assert.throws(() => zoomChat(r, "app-aaaaaaaaaaaa", 3, 2), /chat app-aaaaaaaaaaaa.*power of 2/);
  assert.throws(() => zoomChat(r, "app-aaaaaaaaaaaa", 4), /id and n/);
  assert.throws(() => zoomChat(r, "app-aaaaaaaaaaaa", 7, 1), /beyond chat app-aaaaaaaaaaaa \(7 messages\)/);
  assert.equal(zoomChat(r, "empty-eeeeeeeeeeee"), "chat empty-eeeeeeeeeeee:\n(empty chat)");
});

test("dateChat: header, date, and an error naming the chat and its count", () => {
  const root = tmp();
  mkChat(root, "app-aaaaaaaaaaaa", 3);
  const r = new ChatReader(root);
  const iso = new Date(day(1)).toISOString();
  assert.equal(dateChat(r, "app-aaaaaaaaaaaa", 1), `chat app-aaaaaaaaaaaa:\n${iso} (local: ${new Date(iso).toString()})`);
  assert.throws(() => dateChat(r, "app-aaaaaaaaaaaa", 3), /message 3 not found in chat app-aaaaaaaaaaaa \(3 messages\)/);
});

test("the cache is reused while the files are the same, and picks up what the owner appends", () => {
  const root = tmp();
  const dir = mkChat(root, "app-aaaaaaaaaaaa", 4);
  const r = new ChatReader(root);
  assert.equal(r.messages("app-aaaaaaaaaaaa").count, 4);
  r.tree("app-aaaaaaaaaaaa");
  const loads = r.loads;
  r.messages("app-aaaaaaaaaaaa");
  r.tree("app-aaaaaaaaaaaa");
  zoomChat(r, "app-aaaaaaaaaaaa");
  assert.equal(r.loads, loads);
  const owner = new Store(dir);
  owner.loadMessages();
  owner.appendMessage("user", "late news", day(4));
  owner.appendNode({ l: 0, i: 4, text: "sum late", size: 8 });
  assert.equal(r.messages("app-aaaaaaaaaaaa").count, 5);
  assert.match(zoomChat(r, "app-aaaaaaaaaaaa", 4, 1), /late news$/);
  assert.match(zoomChat(r, "app-aaaaaaaaaaaa"), /4\+1\|sum late$/);
  assert.ok(r.loads > loads);
});

test("chatsList: one line per chat with count, local first and last date, live pid, and the own chat", () => {
  const root = tmp();
  mkChat(root, "app-aaaaaaaaaaaa", 3);
  mkChat(root, "empty-eeeeeeeeeeee", 0);
  fs.writeFileSync(join(root, "app-aaaaaaaaaaaa", "lock"), String(process.ppid));
  fs.mkdirSync(join(root, "own-cccccccccccc"));
  mkChat(root, "own-cccccccccccc", 2);
  fs.writeFileSync(join(root, "own-cccccccccccc", "lock"), "2147483000"); // dead pid: no "live"
  fs.writeFileSync(join(root, "stray.txt"), "x");
  const r = new ChatReader(root);
  assert.equal(
    chatsList(r, "own-cccccccccccc"),
    [
      `app-aaaaaaaaaaaa: 3 messages, ${local(day(0))} to ${local(day(2))}, live pid ${process.ppid}`,
      `empty-eeeeeeeeeeee: 0 messages`,
      `own-cccccccccccc: 2 messages, ${local(day(0))} to ${local(day(1))} (this chat)`,
    ].join("\n"),
  );
  assert.equal(chatsList(new ChatReader(join(root, "missing")), undefined), "no chats");
});

test("runZoom and runDate: another chat works without any lock; own chat and no chat keep today's behaviour", () => {
  const root = tmp();
  mkChat(root, "app-aaaaaaaaaaaa", 4);
  const r = new ChatReader(root);
  const none = () => undefined;
  const unheld = () => ownSession(2, false);
  const held = () => ownSession(2, true);
  for (const get of [none, unheld, held]) {
    const z = runZoom(get, r, { chat: "app-aaaaaaaaaaaa" });
    assert.ok(z.text.startsWith("chat app-aaaaaaaaaaaa:\n0+4|"));
    assert.deepEqual(z.details, { chat: "app-aaaaaaaaaaaa", id: 0, n: 4, top: 1 });
    assert.deepEqual(runZoom(get, r, { chat: "app-aaaaaaaaaaaa", id: 2, n: 1 }).details, { chat: "app-aaaaaaaaaaaa", id: 2, n: 1, page: 1 });
    assert.deepEqual(runDate(get, r, { chat: "app-aaaaaaaaaaaa", id: 1 }).details, { chat: "app-aaaaaaaaaaaa", id: 1 });
  }
  assert.match(runZoom(none, r, { id: 0, n: 1 }).text, /^pygmy inactive/);
  assert.match(runDate(unheld, r, { id: 0 }).text, /^pygmy inactive/);
  assert.deepEqual(runZoom(held, r, { id: 1, n: 1 }), { text: "message 1 (user):\nown 1", details: { id: 1, n: 1, page: 1 } });
  assert.deepEqual(runZoom(held, r, { chat: "own-aaaaaaaaaaaa", id: 1, n: 1 }), runZoom(held, r, { id: 1, n: 1 })); // own slug = no chat
  assert.throws(() => runZoom(held, r, {}), /id and n/);
  assert.match(runDate(held, r, { id: 1 }).text, /^\d{4}-\d\d-\d\dT.* \(local: /);
});

test("the log keeps a pointer that names the chat, never the other chat's text", () => {
  const res = (toolName: string, details: any) => toLogItems({ role: "toolResult", toolName, toolCallId: "c1", content: [{ type: "text", text: "secret" }], details });
  assert.deepEqual(res("zoom", { chat: "app-aaaaaaaaaaaa", id: 192, n: 16, page: 1 }), [{ kind: "echo", text: "zoomed chat app-aaaaaaaaaaaa 192+16", toolCallId: "c1" }]);
  assert.deepEqual(res("zoom", { chat: "app-aaaaaaaaaaaa", id: 0, n: 5, top: 1 }), [{ kind: "echo", text: "zoomed chat app-aaaaaaaaaaaa top lines", toolCallId: "c1" }]);
  assert.deepEqual(res("date", { chat: "app-aaaaaaaaaaaa", id: 7 }), [{ kind: "echo", text: "date 7 of chat app-aaaaaaaaaaaa", toolCallId: "c1" }]);
  assert.deepEqual(res("zoom", { id: 192, n: 16 }), [{ kind: "echo", text: "zoomed 192+16", toolCallId: "c1" }]);
});

test("the prompt points at chats for other repos; a search line only when one is set", () => {
  assert.match(PI_PROMPT, /other repos' chats: `chats`, then zoom or date with chat/);
  assert.ok(!PI_PROMPT.includes("via bash"));
});

// pi hands `typebox` to extensions at run time; node cannot resolve it, so the tool shell is loaded with a stand-in.
const STUB = `const O = Symbol("o");
export const Type = { Integer: (o = {}) => ({ ...o, type: "integer" }), String: (o = {}) => ({ ...o, type: "string" }), Optional: (s) => ({ ...s, [O]: true }), Object: (p) => ({ type: "object", properties: p, required: Object.keys(p).filter((k) => !p[k][O]) }) };`;
register(`data:text/javascript,${encodeURIComponent(`export async function resolve(s, c, n) { return s === "typebox" ? { url: "data:text/javascript,${encodeURIComponent(STUB)}", shortCircuit: true } : n(s, c); }`)}`);

test("the tool shell: zoom, date and chats take chat, pin and unpin stay own-chat only, and a tool without a lock says so", async () => {
  const { registerTools } = await import("../src/tools.ts");
  const root = tmp();
  mkChat(root, "app-aaaaaaaaaaaa", 4);
  const tools = new Map<string, any>();
  const pins: string[] = [];
  const own: any = ownSession(2, false);
  own.pin = (id: number) => (pins.push(`pin ${id}`), "pinned");
  registerTools({ registerTool: (t: any) => tools.set(t.name, t) } as any, () => own, new ChatReader(root));
  assert.deepEqual([...tools.keys()].sort(), ["chats", "date", "pin", "unpin", "zoom"]);
  assert.deepEqual(tools.get("zoom").parameters.required, []);
  assert.deepEqual(tools.get("date").parameters.required, ["id"]);
  assert.deepEqual(Object.keys(tools.get("zoom").parameters.properties).sort(), ["chat", "depth", "id", "n", "page"]);
  for (const n of ["pin", "unpin"]) assert.deepEqual(Object.keys(tools.get(n).parameters.properties), ["id"]);
  for (const n of ["zoom", "date"]) assert.match(tools.get(n).description, /pass the same chat in every follow-up call/);
  const z = await tools.get("zoom").execute("c", { chat: "app" });
  assert.ok(z.content[0].text.startsWith("chat app-aaaaaaaaaaaa:\n0+4|"));
  assert.deepEqual(z.details, { chat: "app-aaaaaaaaaaaa", id: 0, n: 4, top: 1 });
  assert.match((await tools.get("chats").execute("c", {})).content[0].text, /^app-aaaaaaaaaaaa: 4 messages/);
  assert.match((await tools.get("zoom").execute("c", { id: 0, n: 1 })).content[0].text, /^pygmy inactive/); // own chat, no lock
  assert.match((await tools.get("pin").execute("c", { id: 0 })).content[0].text, /^pygmy inactive/);
  own.store.held = true;
  assert.equal((await tools.get("pin").execute("c", { id: 1 })).content[0].text, "pinned");
  assert.deepEqual(pins, ["pin 1"]);
});

test("a day file rewritten to the same names, sizes and mtime never yields another message under the requested id", () => {
  const root = tmp();
  const dir = join(root, "app-aaaaaaaaaaaa", "main");
  fs.mkdirSync(dir, { recursive: true });
  const line = (i: number, t: string) => JSON.stringify({ i, kind: "user", text: t, size: 2, date: new Date(day(0)).toISOString() }) + "\n";
  const f = join(dir, "2026-01-01.jsonl");
  const T = new Date(day(0));
  fs.writeFileSync(f, line(0, "aa") + line(1, "bb"));
  fs.utimesSync(f, T, T);
  const r = new ChatReader(root);
  assert.equal(r.readMessage("app-aaaaaaaaaaaa", 0)?.text, "aa");
  fs.writeFileSync(f, line(1, "bb") + line(0, "aa"));
  fs.utimesSync(f, T, T); // the signature cannot see this rewrite: only the id check can
  assert.equal(r.readMessage("app-aaaaaaaaaaaa", 0), undefined);
  const later = new Date(day(0) + 5000);
  fs.utimesSync(f, later, later);
  assert.equal(r.readMessage("app-aaaaaaaaaaaa", 0)?.text, "aa");
});

test("a chat being re-imported says so in the listing and in every header", () => {
  const root = tmp();
  const dir = mkChat(root, "app-aaaaaaaaaaaa", 4);
  fs.writeFileSync(join(dir, IMPORT_MARKER), "x");
  const r = new ChatReader(root);
  assert.match(chatsList(r, undefined), /^app-aaaaaaaaaaaa: 4 messages, \S+ to \S+, import in progress \(partial\)$/);
  const head = /^chat app-aaaaaaaaaaaa \(import in progress, partial\):\n/;
  assert.match(zoomChat(r, "app-aaaaaaaaaaaa"), head);
  assert.match(zoomChat(r, "app-aaaaaaaaaaaa", 0, 1), head);
  assert.match(dateChat(r, "app-aaaaaaaaaaaa", 0), head);
  fs.rmSync(join(dir, IMPORT_MARKER));
  assert.match(zoomChat(r, "app-aaaaaaaaaaaa", 0, 1), /^chat app-aaaaaaaaaaaa:\n/);
});

test("a corrupt middle line leaves a gap: that id is not found, the count and its neighbours stay", () => {
  const root = tmp();
  const dir = mkChat(root, "app-aaaaaaaaaaaa", 3);
  const f = join(dir, "main", fs.readdirSync(join(dir, "main")).sort()[1]);
  fs.writeFileSync(f, "not json\n");
  const r = new ChatReader(root);
  assert.equal(r.messages("app-aaaaaaaaaaaa").count, 3);
  assert.throws(() => zoomChat(r, "app-aaaaaaaaaaaa", 1, 1), /not found/);
  assert.throws(() => dateChat(r, "app-aaaaaaaaaaaa", 1), /not found in chat app-aaaaaaaaaaaa/);
  assert.match(zoomChat(r, "app-aaaaaaaaaaaa", 2, 1), /msg 2$/);
});
