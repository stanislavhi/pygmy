import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PI_PROMPT, leafTask, mergeTask, promptFor, tooLong } from "../src/prompt.ts";

const h = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const SEARCH = 'notes search "{q}" --json';
const PYGMY = { agentName: "Pygmy", docs: true, historySearch: "", crossChat: true };

// hashes pin the texts: a change to the prompt or the task texts must update them on purpose
test("the prompt (agent Pygmy) and the task texts match their pinned hashes", () => {
  assert.equal(h(promptFor(PYGMY)), "c37fd423604524af");
  assert.equal(promptFor(PYGMY), PI_PROMPT);
  assert.equal(h(leafTask(3, "pygmy", "hello")), "e590ef63dcc50c08");
  assert.equal(h(mergeTask("0+1", "1+1", "a", "b", 0, 1)), "4f95244875c10331");
  assert.equal(h(tooLong(600, "x".repeat(700))), "8ef272f21726e5a0");
});

test("the name replaces every Pygmy and pygmy; the label is the lowercase name", () => {
  const p = promptFor({ agentName: "Tamarin", docs: true, historySearch: SEARCH });
  assert.ok(!/pygmy/i.test(p));
  assert.match(p, /^You are Tamarin, an AI agent/);
  assert.match(p, /\nTamarin's memory: the chat between Tamarin and the user before/);
  assert.match(p, /\n- tamarin: Tamarin's replies\n- tool: Tamarin's tool calls\n/);
  assert.match(p, /\nGoal: let Tamarin work later/);
  assert.match(p, /3\. Then findings, open questions and Tamarin's replies\./);
  assert.ok(!/tamarin|pygmy/i.test(leafTask(3, "user", "hello") + mergeTask("0+1", "1+1", "a", "b", 0, 1) + tooLong(600, "x".repeat(700))), "the task texts name no agent");
});

test("the docs sentence is there only when a docs map is loaded; nothing else changes", () => {
  const on = promptFor({ ...PYGMY, docs: true });
  const off = promptFor({ ...PYGMY, docs: false });
  const sentence = "The repo's docs (mina/, its map is shown above the chat when present) are the current state:\nwhat is true now. ";
  assert.ok(on.includes(sentence));
  assert.ok(!off.includes("mina/") && !off.includes("The repo's docs"));
  assert.equal(off, on.replace(sentence, ""));
});

test("the history search line is a setting: the template with {q} as <phrase>, or omitted when empty", () => {
  const sentence = (cmd: string) => ` For history before this chat,\n  other repos, or an exact phrase zoom did not find, use \`${cmd}\` via bash.`;
  const plain = { ...PYGMY, crossChat: false, historySearch: SEARCH };
  const base = promptFor({ ...plain, historySearch: "" });
  assert.ok(!base.includes("notes search") && !base.includes("For history before this chat"));
  assert.equal(promptFor(plain), base.replace("guess or ask.", "guess or ask." + sentence('notes search "<phrase>" --json')));
  assert.ok(promptFor({ ...plain, historySearch: "rg {q} ~/notes" }).includes(sentence("rg <phrase> ~/notes")));
  assert.equal(promptFor({ agentName: "Pygmy", docs: true, historySearch: SEARCH }), promptFor(plain), "crossChat is off by default");
});

test("crossChat is a setting: the chats sentence, and the search line reworded; the rest is unchanged", () => {
  const chats = " For other repos' chats: `chats`, then zoom or date with chat.";
  const off = promptFor({ ...PYGMY, crossChat: false, historySearch: "" });
  const on = promptFor({ ...PYGMY, historySearch: "" });
  assert.equal(on, off.replace("guess or ask.", "guess or ask." + chats));
  const withSearch = promptFor({ ...PYGMY, historySearch: SEARCH });
  assert.ok(withSearch.includes(chats + '\n  For history before pygmy, repos without a chat, or an exact phrase zoom did not find, use `notes search "<phrase>" --json` via bash.'));
  assert.ok(!withSearch.includes("For history before this chat"));
  assert.ok(promptFor({ ...PYGMY, historySearch: SEARCH, agentName: "Pygmy" }).includes("For history before pygmy, repos without a chat"));
});

test("PI_SETTINGS is frozen, has no history-search command, and gives PI_PROMPT", async () => {
  const { PI_SETTINGS } = await import("../src/prompt.ts");
  assert.ok(Object.isFrozen(PI_SETTINGS));
  assert.deepEqual({ ...PI_SETTINGS }, { agentName: "Pygmy", docs: true, historySearch: "", crossChat: true });
  assert.equal(promptFor(PI_SETTINGS), PI_PROMPT);
  assert.equal(createHash("sha256").update(promptFor(PI_SETTINGS)).digest("hex").slice(0, 16), createHash("sha256").update(PI_PROMPT).digest("hex").slice(0, 16));
});
