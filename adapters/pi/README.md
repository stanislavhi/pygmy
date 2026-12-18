# pi adapter

The pi extension of pygmy. It started as pi-unii on top of `packages/core`, with pi-unii's flags, `/unii` commands, tools (`zoom`, `date`, `pin`, `unpin`, and `chats`, with `chat` on zoom and date, to read the other repos' chats), activation rules, split mode, status line, metrics and error files, and chat folders. pygmy no longer tracks pi-unii: later pi-unii changes are not in the adapter, and nothing tests that the two match. It runs in the pi process; it does not use the daemon and imports nothing from `packages/daemon`.

It replaces the pi-unii folder. Do not load both: they register the same flags and tools, and the second one finds the chat locked.

## What is where

| In `packages/core` (shared with the daemon) | In `adapters/pi/src` (pi only) |
| --- | --- |
| `planTurn` (view, tail, budget, wait, retry), tree, view, tail, pins, zoom, prompt | `index.ts`: flags, commands, events, import and import-all |
| `io/store`, `io/compactor`, `io/logger`, `io/docs`, `io/repo`, `io/cache` | `session.ts`: one open chat, pi's context, split mode, `limitCompaction`, status line |
| `io/llm` (the `Llm` type: text blocks in, text out) | `llm.ts`: pi's model registry behind that type, cache marks on the summarizer request |
| | `tools.ts`, `history.ts` (past pi sessions for import-all), `model.ts` (compactor model choice) |

The adapter imports core by relative path (`../../../packages/core/src/...`). There is no `npm install`. `package.json` lists pi's own packages (`@earendil-works/pi-ai`, `pi-coding-agent`, `pi-agent-core`, `typebox`) as `peerDependencies` only, as pi-unii does: pi maps those imports to its own copies, and a local package is not installed. Pi 1.5.2 loads the file through jiti and resolves the relative imports outside the package folder (checked: `pi --no-extensions -e adapters/pi/src/index.ts --help` lists the nine `--unii*` flags).

The prompt is `promptFor(PI_UNII_SETTINGS)`: agent name `Unii`, the docs sentence, and the cross-chat line (`chats` and `zoom`/`date` with `chat` for other repos' chats). A history-search line is added only when `PYGMY_HISTORY_SEARCH` holds a command with `{q}` (for example `notes search "{q}" --json`); an invalid value is ignored. It is never taken from the settings defaults (`Pygmy`).

## Store

Chats are in `~/.pi/agent/unii/<slug>/`, the slug and every file as pi-unii writes them (`chatDir("~/.pi/agent/unii" resolved when used, key)`). Nothing is migrated: the adapter opens chats that pi-unii wrote at the fork. Later pi-unii changes to the store are not followed, and compatibility in either direction is no longer tested.

## Install

In `~/.pi/agent/settings.json`, in `packages`, replace the pi-unii entry (absolute paths; `<home>` is your home directory)

```
"<home>/.pi/agent/packages/pi-unii",
```

with the adapter in a checkout of this repository

```
"<path to pygmy>/adapters/pi",
```

pi loads the extension from its source on every session start, so point it at a checkout that is not being edited (for example a `git worktree` of a tag), not at the working copy you develop in.

Leave the other entries as they are.

## Switch procedure

1. `cd <path to pygmy> && npm test` passes.
2. Change nothing in `~/.pi/agent/packages/pi-unii` and do not start pi or `/reload` while files of either folder are being edited.
3. Edit the one line above between sessions. A running pi keeps the extension it loaded; it holds the chat lock, so a new pi session in the same repo finds the chat busy ("open in another process", unii off for that session) until the old one ends. Switch when the pi sessions of the repos you care about are closed.
4. Start pi in a repo with an existing chat. `/unii status` should show `unii chat: <repo>`, `mode: normal` (or split, for a resumed session), the same message count as before, and no errors. `pi --help` lists the `--unii*` flags.
5. Work one turn. Check that the cache is read (the footer's cache read) from the second turn on, and that `/unii status` shows turn budget and metrics lines.

## Rollback

Restore the old line in `settings.json`:

```
"<home>/.pi/agent/packages/pi-unii",
```

Start a new pi session. The chat folders are the same; the chats continue as long as neither side has changed the store layout since the fork (not tested).

## Behaviour differences from pi-unii at the fork

- After a wait for leaves, the turn is planned again from the start. pi-unii only repeated the size plan: now the early budget check and the tail render (the `now:` line) are redone too. The result differs only if the budget check turns out differently after the leaves are built.
- The plan asks for the budget once more when it accepts (one extra pure call, no state).
- The compactor is `packages/core`'s and takes the prompt from the session; the labels are the stored kinds (`unii`, not `pygmy`).

## Tests

```
cd adapters/pi && npm test      # or: npm test at the repo root
```

| File | What it covers |
| --- | --- |
| `activation`, `boundary`, `core`, `recall`, `session`, `split` | pi-unii's tests as of the fork, imports changed only |
| `xchat.test.ts` | cross-chat recall: reader render equal to `Store`'s, the other chat's files unchanged (contents, sizes, mtimes, modes), torn and corrupt lines, same-size rewrites, import in progress, chat resolution, top lines, the `chats` listing, headers, log pointers, prompt, tool shell |
| `phase-b.test.ts` | the wait and re-plan with the `unii: summarizing` status, the budget fallback (metric line, status), the prefix in the fixed bytes, the summarizer request and its cache marks |
| `adapter.test.ts` | the extension on a fake pi: activation, store folder, `session_before_compact`, split context, import-all refusal, what the adapter imports |

Tests use a temp `HOME`, a fake pi (`test/rig.ts`) with stubs for `typebox` and `@earendil-works/pi-ai` (`test/stubs`), and no model. They never open the real `~/.pi/agent/unii`.

## Only a live session shows

- That pi's real `ExtensionContext`, event objects and model registry match what the fake pi hands over (the adapter code is pi-unii's, so only the loader and the new imports are new).
- The real summarizer request on Anthropic: cache marks accepted, cache reads from the second turn.
- `buildSessionProjection` and `session_before_compact` on a resumed, compacted session (split mode) in pi 1.5.2.
- The timing of waits, the status line in the footer, and `/unii import-all` on real session files.
