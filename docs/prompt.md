# The prompt

The text the model reads when Claude Code talks through the pygmy proxy, and the text the summarizer reads. Lines are `file:line` in this repo.

Credit: the idea and the algorithm are Victor Taelin's gist ["UniiChat: one chat that never ends"](https://gist.github.com/VictorTaelin/91837951a5ce5b38f341ec1ba1df6449); the prompt is the author's own, first written for pi-unii. The prompt here is that prompt with the changes listed under "Settings".

## Where it comes from

| Part | Defined in |
| --- | --- |
| Prompt text and its variables (name, docs sentence, search line, cross-chat line) | `packages/core/src/prompt.ts:15` (`promptFor`) |
| pi-unii's text without a history-search command (name `Unii`, docs sentence, chats line) | `packages/core/src/prompt.ts:151` (`PI_UNII_SETTINGS`), `:152` (`UNII_PROMPT`) |
| Prompt of a chat: name, docs map loaded or not, search line | `packages/daemon/src/chat.ts:404` (`#prompt`); returned as `prompt` by `/v1/context` (`chat.ts:464`) |
| Prompt used when the daemon sent none | `packages/daemon/src/anthropic.ts:16` (`DEFAULT_PROMPT`) |
| Place in the request: `system` = Claude Code's blocks, the prompt, `ZOOM_NOTE` | `packages/daemon/src/anthropic.ts:273` |
| Note that zoom/date/pin are Bash commands in this client | `packages/daemon/src/anthropic.ts:5` (`ZOOM_NOTE`) |
| Summarizer system text (same prompt) | `packages/daemon/src/chat.ts:150`, used in `packages/core/src/io/compactor.ts` |
| Leaf, merge and too-long task texts | `packages/core/src/prompt.ts:154` (`leafTask`), `:164` (`mergeTask`), `:177` (`tooLong`) |
| Docs map block and its path (`mina/mina-map.md`, cap 16 KB) | `packages/core/src/docs.ts:4`, `:8` |
| Fixed assistant text between the system message and the context | `packages/daemon/src/anthropic.ts:51` (`(context loaded)`), `:53` (`(earlier context follows)`) |
| Label of the assistant's messages | `packages/daemon/src/chat.ts:402` (`#label`) |

## Sections of the prompt

| Section | Lines in `prompt.ts` | What it tells the model |
| --- | --- | --- |
| Opening | 18-20 | It is the agent `agentName`, works for one user in one chat without end; each call is a turn or a compaction. |
| `# The view` | 22-67 | The memory is a `<chat>` of one-line summaries `id+n\|text`, oldest first, in a binary tree; date prefixes and `{ids}` are added automatically. |
| Kinds | 35-41 | Six message kinds: user, the agent's label, tool, echo, work, note. |
| Tree | 43-47 | Lines merge in pairs; unsummarized messages show as a placeholder; long texts are split. |
| `<pinned>` | 49-53 | Pinned messages, at most 20 and 8 KB, changed only by pin and unpin. |
| `<recent>` | 55-59 | The latest messages word for word; long ones may be clipped, so zoom before stating facts from the cut part. |
| Tools | 61-67 | `zoom(id, n, depth)`, `zoom(id, 1)` with pages, `date(id)`, `pin(id)`, `unpin(id)`. |
| `# Turns` | 69-94 | Do the user's tasks with the tools, use subagents only on request. Treat the view as history, not as evidence: re-read facts from the source before acting; zoom a one-message line for its details. Docs and view are used together (see below). Messages sent during work arrive between tool calls. |
| `# Compactions` | 96-136 | The agent also writes the memory: compress one message or merge two lines into at most 512 bytes. Priorities: the user's words, decisions, causes, numbers, actions, then findings; keep names and numbers exact; tag each item with its kind; no tools; output only the line. |

## Settings that change the text

| Setting | Lines it changes | Rule |
| --- | --- | --- |
| `agentName` (default `Pygmy`) | 18, 24, 32, 37, 38, 98, 100, 112, 123 (the name) and the label in line 37 (the name in lowercase) | The name replaces `Unii`; the label in the view, tail, pins, zoom output and leaf tasks is the lowercase name. The stored kind stays `unii`. |
| docs map loaded for the chat | 76 | The sentence "The repo's docs (mina/, its map is shown above the chat when present) are the current state: what is true now." is in the prompt only when `<repo>/mina/mina-map.md` exists. |
| `historySearch` (default empty) | 80 | The sentence "For history before this chat, other repos, or an exact phrase zoom did not find, use `<command>` via bash." is in the prompt only when the setting is not empty. `{q}` becomes `<phrase>`. |
| `crossChat` (`PromptOptions` only, default false) | 80 | Only the pi adapter sets it (it has the `chats` tool and `chat` on zoom/date). The sentence becomes "For other repos' chats: `chats`, then zoom or date with chat." followed by "For history before <name>, repos without a chat, or an exact phrase zoom did not find, use `<command>` via bash.". Claude Code has no `chats` tool: it keeps the default. |

`PI_UNII_SETTINGS` (`agentName: Unii`, a docs map, `crossChat: true`) has no history-search command: pygmy ships none. With `historySearch` set to pi-unii's own command, the prompt, the task texts and every rendered line are byte-identical to pi-unii's. The parity tests read that command from pi-unii's prompt at run time (`packages/daemon/test/helpers.ts`, `piUniiSearch`); `packages/core/test/prompt.test.ts` holds hashes of the texts without the search line.

The task texts (`leafTask`, `mergeTask`, `tooLong`) contain no agent name; `leafTask` carries the kind label of the message.

## Wording tied to a tool, vendor or user

Left as it is; listed here.

| Text | Where |
| --- | --- |
| `mina/` and `mina/mina-map.md` (the author's docs folder) | `prompt.ts:76`, `docs.ts:4` |
| "via bash" | `prompt.ts:17` (inside the search sentence) |
| "DAG", "tables, columns, DAGs, schedules" (data-engineering examples) | `prompt.ts:31`, `:77`, `:127` |
| "Use subagents only when the user asks for them" | `prompt.ts:73` |
| kind `work`: "an agent's report, starting [Name]" (agent-chat of pi-unii) | `prompt.ts:40` |
| kind `note`: "session markers and memories from before this chat" (pi-unii import) | `prompt.ts:41` |
| "following the user's instructions at the end of this prompt" (pi appends its prompt before the user's own; Claude Code puts the user's instructions before it) | `prompt.ts:71` |
| "Messages the user sends while you work reach you between tool calls" | `prompt.ts:94` |
| Tool names `zoom`, `date`, `pin`, `unpin` as function calls (Claude Code runs them as `pygmy` commands, see `ZOOM_NOTE`) | `prompt.ts:61-67`, `anthropic.ts:5` |
| Text of the `(clipped: …; zoom <id> 1 (pages) for full)` markers | `packages/core/src/tail.ts` |
| "/unii import-all" in store messages (shown to the user, not to the model) | `packages/core/src/io/store.ts` |

With no docs map, the sentence in line 76 is the only docs text removed: lines 77, 79, 81-84 still mention "the doc" and "the docs".

`agentName` and `historySearch` are read from the user file, env or a flag only. A repo `.pygmy.json` cannot set them: the value is ignored and `ignored-repo-setting` is logged, because `historySearch` is a command the model is told to run.
