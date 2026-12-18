# pi adapter

The pi extension of pygmy: the engine of `packages/core` inside the pi process, with `--pygmy*` flags, a `/pygmy` command, the recall tools (`zoom`, `date`, `pin`, `unpin`, and `chats`, with `chat` on zoom and date, to read the other repos' chats), activation rules, split mode, a status line, and metrics and error files. It does not use the daemon and imports nothing from `packages/daemon`.

## What is where

| In `packages/core` (shared with the daemon) | In `adapters/pi/src` (pi only) |
| --- | --- |
| `planTurn` (view, tail, budget, wait, retry), tree, view, tail, pins, zoom, prompt | `index.ts`: flags, command, events, import and import-all |
| `io/store`, `io/compactor`, `io/logger`, `io/docs`, `io/repo`, `io/cache`, `io/reader` | `session.ts`: one open chat, pi's context, split mode, `limitCompaction`, status line |
| `io/llm` (the `Llm` type: text blocks in, text out) | `llm.ts`: pi's model registry behind that type, cache marks on the summarizer request |
| | `readonly.ts`: read-only side sessions; `tools.ts`, `recall.ts`; `history.ts` (past pi sessions for import-all); `model.ts` (compactor model choice) |

The adapter imports core by relative path (`../../../packages/core/src/...`). There is no `npm install`. `package.json` lists pi's own packages (`@earendil-works/pi-ai`, `pi-coding-agent`, `pi-agent-core`, `typebox`) as `peerDependencies` only: pi maps those imports to its own copies, and a local package is not installed. pi loads the file through jiti and resolves the relative imports outside the package folder.

The prompt is `promptFor(PI_SETTINGS)`: agent name `Pygmy`, the docs sentence, and the cross-chat line (`chats` and `zoom`/`date` with `chat` for other repos' chats). A history-search line is added only when `PYGMY_HISTORY_SEARCH` holds a command with `{q}` (for example `notes search "{q}" --json`); an invalid value is ignored.

## Flags and environment

| Flag | Default | Meaning |
| --- | --- | --- |
| `--pygmy` | off | force pygmy on, importing this session (it is on automatically in interactive sessions, forward only) |
| `--pygmy-read` | off | start this session read-only (see below), also when the chat is free |
| `--pygmy-model` | `claude-haiku-5-5` on the session's provider | compactor model, `provider/id` |
| `--pygmy-tail-kb`, `--pygmy-tail-step-kb` | 256, 64 | verbatim tail size and how far it may grow before it jumps |
| `--pygmy-view-low-kb`, `--pygmy-view-high-kb` | 64, 128 | view size after a merge batch, and the size that starts one |
| `--pygmy-turn-kb` | 0 (dynamic, at most 768) | in-turn context cap |
| `--pygmy-prefix-kb` | 256 | a resumed session with more earlier history is compacted once by pi before pygmy starts forward-only |
| `--pygmy-concurrency` | 4 | concurrent summarizer calls |

`PYGMY_PI_AUTO=0` turns off auto-on. `PYGMY_HISTORY_SEARCH` adds the history-search line. `PYGMY_DEBUG_PAYLOAD_FILE` appends the byte size of each request (never content) to that file.

## Read-only side sessions

A chat has one writer: the pi process that holds its lock. A second pi started in the same repo while the first one runs starts **read-only** instead of turning pygmy off; `--pygmy-read` asks for the same mode on purpose.

- At session start it takes a **snapshot** of the chat: the owner's saved view (`view.json`), then the coarsest built lines for the messages after it, then `<pinned>`. There is no `<recent>`. Above 256 KB the snapshot falls back to the coarsest lines of the whole chat.
- The snapshot goes into the system prompt after the pygmy prompt and a short read-only note. It is frozen for the session, so the prompt stays byte-stable and cached.
- pi's own messages are sent as they are, and pi's own compaction runs as usual. Nothing of this session is logged to the chat.
- `zoom`, `date` and `chats` read the chat as it is now (through the read-only reader, which never writes, locks or truncates anything). `pin` and `unpin` answer that the owning session does them.
- `/pygmy` shows the owner's pid, the snapshot's size and age. `/pygmy on` takes the chat once its owner has ended; while it runs, the session stays read-only. `/pygmy off` ends the side session.

Not tried in a live pi session yet.

## Store

Chats are in `~/.pi/agent/pygmy/<slug>/` (`chatDir` of `packages/core/src/io/repo.ts`): `main/`, `tree/`, `view.json`, `pins.json`, `sessions.json`, `errors.jsonl`, `metrics.jsonl`, a lock file with the owner's pid.

## Install

In `~/.pi/agent/settings.json`, add the adapter in a checkout of this repository to `packages`:

```
"<path to pygmy>/adapters/pi",
```

pi loads the extension from its source on every session start, so point it at a checkout that is not being edited (for example a `git worktree` of a tag), not at the working copy you develop in. Do not load another extension that registers the same tools.

Check: start pi in a repo. `/pygmy status` shows `pygmy chat: <repo>` and `mode: normal` (or split, for a resumed session). Work one turn; from the second turn on the footer shows cache reads, and `/pygmy status` shows turn budget and metrics lines.

To remove it, delete the line. The chats stay in `~/.pi/agent/pygmy`.

## Tests

```
cd adapters/pi && npm test      # or: npm test at the repo root
```

| File | What it covers |
| --- | --- |
| `activation`, `boundary`, `core`, `recall`, `session`, `split` | activation, the boundary to pi, view and tail, recall, sessions, split mode |
| `xchat.test.ts` | cross-chat recall: reader render equal to `Store`'s, the other chat's files unchanged (contents, sizes, mtimes, modes), torn and corrupt lines, same-size rewrites, import in progress, chat resolution, top lines, the `chats` listing, headers, log pointers, prompt, tool shell |
| `readonly.test.ts` | read-only side sessions: the snapshot (view, coarse lines, pins, size fallback), nothing written to the chat, the frozen prompt, tools, `/pygmy` status, on and off |
| `phase-b.test.ts` | the wait and re-plan with the `pygmy: summarizing` status, the budget fallback (metric line, status), the prefix in the fixed bytes, the summarizer request and its cache marks |
| `adapter.test.ts` | the extension on a fake pi: activation, store folder, `session_before_compact`, split context, import-all refusal, what the adapter imports |

Tests use a temp `HOME`, a fake pi (`test/rig.ts`) with stubs for `typebox` and `@earendil-works/pi-ai` (`test/stubs`), and no model. They never open the real `~/.pi/agent/pygmy`.

## Only a live session shows

- That pi's real `ExtensionContext`, event objects and model registry match what the fake pi hands over.
- The real summarizer request on Anthropic: cache marks accepted, cache reads from the second turn.
- `buildSessionProjection` and `session_before_compact` on a resumed, compacted session (split mode).
- The timing of waits, the status line in the footer, and `/pygmy import-all` on real session files.
- Read-only side sessions next to a writing one.
