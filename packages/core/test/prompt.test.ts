import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { UNII_PROMPT, leafTask, mergeTask, promptFor, tooLong } from "../src/prompt.ts";

const h = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const SEARCH = 'notes search "{q}" --json';
const PARITY = { agentName: "Unii", docs: true, historySearch: "", crossChat: true };

// hashes of the texts as pi-unii has them (the prompt without pi-unii's history-search line; that line is checked against pi-unii itself in the parity tests)
test("with the parity settings the prompt and the task texts are byte-identical to pi-unii's", () => {
  assert.equal(h(promptFor(PARITY)), "58bf33617cb59ed3");
  assert.equal(promptFor(PARITY), UNII_PROMPT);
  assert.equal(h(leafTask(3, "unii", "hello")), "702f93076f4ab575");
  assert.equal(h(mergeTask("0+1", "1+1", "a", "b", 0, 1)), "4f95244875c10331");
  assert.equal(h(tooLong(600, "x".repeat(700))), "8ef272f21726e5a0");
});

test("the name replaces every Unii and unii; the label is the lowercase name", () => {
  const p = promptFor({ agentName: "Pygmy", docs: true, historySearch: SEARCH });
  assert.ok(!/unii/i.test(p));
  assert.match(p, /^You are Pygmy, an AI agent/);
  assert.match(p, /\nPygmy's memory: the chat between Pygmy and the user before/);
  assert.match(p, /\n- pygmy: Pygmy's replies\n- tool: Pygmy's tool calls\n/);
  assert.match(p, /\nGoal: let Pygmy work later/);
  assert.match(p, /3\. Then findings, open questions and Pygmy's replies\./);
  assert.ok(!/unii/i.test(leafTask(3, "pygmy", "hello") + mergeTask("0+1", "1+1", "a", "b", 0, 1) + tooLong(600, "x".repeat(700))));
});

test("the docs sentence is there only when a docs map is loaded; nothing else changes", () => {
  const on = promptFor({ ...PARITY, docs: true });
  const off = promptFor({ ...PARITY, docs: false });
  const sentence = "The repo's docs (mina/, its map is shown above the chat when present) are the current state:\nwhat is true now. ";
  assert.ok(on.includes(sentence));
  assert.ok(!off.includes("mina/") && !off.includes("The repo's docs"));
  assert.equal(off, on.replace(sentence, ""));
});

test("the history search line is a setting: the template with {q} as <phrase>, or omitted when empty", () => {
  const sentence = (cmd: string) => ` For history before this chat,\n  other repos, or an exact phrase zoom did not find, use \`${cmd}\` via bash.`;
  const plain = { ...PARITY, crossChat: false, historySearch: SEARCH };
  const base = promptFor({ ...plain, historySearch: "" });
  assert.ok(!base.includes("notes search") && !base.includes("For history before this chat"));
  assert.equal(promptFor(plain), base.replace("guess or ask.", "guess or ask." + sentence('notes search "<phrase>" --json')));
  assert.ok(promptFor({ ...plain, historySearch: "rg {q} ~/notes" }).includes(sentence("rg <phrase> ~/notes")));
  assert.equal(promptFor({ agentName: "Unii", docs: true, historySearch: SEARCH }), promptFor(plain), "crossChat is off by default");
});

test("crossChat is a setting: the chats sentence, and the search line reworded; the rest is unchanged", () => {
  const chats = " For other repos' chats: `chats`, then zoom or date with chat.";
  const off = promptFor({ ...PARITY, crossChat: false, historySearch: "" });
  const on = promptFor({ ...PARITY, historySearch: "" });
  assert.equal(on, off.replace("guess or ask.", "guess or ask." + chats));
  const withSearch = promptFor({ ...PARITY, historySearch: SEARCH });
  assert.ok(withSearch.includes(chats + '\n  For history before unii, repos without a chat, or an exact phrase zoom did not find, use `notes search "<phrase>" --json` via bash.'));
  assert.ok(!withSearch.includes("For history before this chat"));
  assert.ok(promptFor({ ...PARITY, historySearch: SEARCH, agentName: "Pygmy" }).includes("For history before pygmy, repos without a chat"));
});

test("PI_UNII_SETTINGS is frozen, has no history-search command, and gives UNII_PROMPT", async () => {
  const { PI_UNII_SETTINGS } = await import("../src/prompt.ts");
  assert.ok(Object.isFrozen(PI_UNII_SETTINGS));
  assert.deepEqual({ ...PI_UNII_SETTINGS }, { agentName: "Unii", docs: true, historySearch: "", crossChat: true });
  assert.equal(promptFor(PI_UNII_SETTINGS), UNII_PROMPT);
  assert.equal(createHash("sha256").update(promptFor(PI_UNII_SETTINGS)).digest("hex").slice(0, 16), createHash("sha256").update(UNII_PROMPT).digest("hex").slice(0, 16));
});
