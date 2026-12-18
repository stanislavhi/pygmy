# pi adapter

The pi extension on top of `packages/core`, running in the pi process; no daemon. Full reference: `adapters/pi/README.md`. Related: [../core/engine.md](../core/engine.md), [../io/store.md](../io/store.md), [../io/summarizer.md](../io/summarizer.md).

## Contract with pi

| pygmy needs | pi hook |
| --- | --- |
| Replace the context sent to the model | `context` event |
| Prompt (and a read-only snapshot) in the system prompt | `before_agent_start`, `systemPromptOptions.appendSystemPrompt` |
| Cache marks on the provider body | `before_provider_request` |
| Stop pi's own compaction | cancel in `session_before_compact` (`limitCompaction` relies on pi passing the same `preparation` object, uncloned) |
| Raw history | session entries |

- Registers ten flags (`--pygmy`, `--pygmy-read`, `--pygmy-*` sizes, model, concurrency), the `/pygmy` command and the tools `zoom`, `date`, `pin`, `unpin`, `chats` (`zoom`/`date` take `chat` to read other repos' chats read-only).
- Store: `~/.pi/agent/pygmy/<slug>/`, the same layout as the daemon's chats.
- Prompt: `promptOf(process.env)` (`adapters/pi/src/session.ts`): `PI_SETTINGS` (agent `Pygmy`) plus a history-search line only from `PYGMY_HISTORY_SEARCH`.
- `package.json` lists pi's packages (`@earendil-works/pi-ai`, `pi-coding-agent`, `pi-agent-core`, `typebox`) as `peerDependencies` only; pi maps them to its own copies.
- Runs only in pi's TUI mode; turns on by itself, forward only; a resumed old session uses split mode.

## Read-only side sessions

A second pi on a chat that another live process holds (`liveLockPid`), or any pi with `--pygmy-read`, gets a `SideSession` (`adapters/pi/src/readonly.ts`) instead of a `Session`.

- Invariant: it never takes the lock and never writes to the chat dir; it reads only through `ChatReader` (tested by comparing every file's size, mtime and mode before and after).
- `takeSnapshot`: the owner's saved view (`view.json` `.view`), then `tileBuilt` (largest built aligned node first) for the messages after it, then `<pinned>`; no `<recent>`. Over `SNAPSHOT_MAX_BYTES` (256 KB) it falls back to `topNodes` of the whole chat.
- The snapshot is taken once at session start and appended after `PROMPT` in `before_agent_start`: byte-stable, so cached. `context`, `message_end` and `session_before_compact` do nothing for it: pi's own messages and compaction stay.
- Tools: `runZoom` / `runDate` take a `side` slug; without a writing session "this chat" is read through the reader. `pin` / `unpin` answer `READ_ONLY_PIN`.
- `/pygmy on` takes the chat only when `owner()` is gone; `/pygmy off` drops the side session.

## Code map

| File | Role |
| --- | --- |
| `adapters/pi/src/index.ts` | flags, command, events, import and import-all, side sessions |
| `adapters/pi/src/session.ts` | one open chat, pi's context, split mode, `limitCompaction`, status line |
| `adapters/pi/src/readonly.ts` | `SideSession`, `takeSnapshot`, `tileBuilt` |
| `adapters/pi/src/llm.ts` | pi's model registry behind the `Llm` port, summarizer cache marks |
| `adapters/pi/src/tools.ts` | tool definitions |
| `adapters/pi/src/recall.ts` | recall over the own chat and, read-only, other chats via `ChatReader` |
| `adapters/pi/src/history.ts` | past pi sessions for import-all |
| `adapters/pi/src/model.ts` | compactor model choice |

## Install and removal

Add `<worktree of a tag>/adapters/pi` to `packages` in `~/.pi/agent/settings.json`, between sessions. Removing the line leaves the chats in `~/.pi/agent/pygmy`. Loads in pi 1.5.2 and 1.6.1 (checked 2026-11-27).

## Gotchas

- When pygmy is off (rpc mode, non-TUI), `pi -c` on a large session sent the raw transcript over the window; no guard exists.
- Recheck `limitCompaction` after every pi update.
- Static imports of `tools.ts` in tests fail before `rig.ts` registers the `typebox` stub: import it dynamically after `rig.ts` (see `readonly.test.ts`).
