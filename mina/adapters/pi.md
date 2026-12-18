# pi adapter

The pi extension on top of `packages/core` (it started as pi-unii; no longer kept in step with it), running in the pi process; no daemon. Full reference: `adapters/pi/README.md`. Related: [../core/engine.md](../core/engine.md), [../io/store.md](../io/store.md), [../io/summarizer.md](../io/summarizer.md).

## Contract with pi

| pygmy needs | pi hook |
| --- | --- |
| Replace the context sent to the model | `context` event |
| Cache marks on the provider body | `before_provider_request` |
| Stop pi's own compaction | cancel in `session_before_compact` (`limitCompaction` relies on pi passing the same `preparation` object, uncloned) |
| Raw history | session entries |

- Registers the nine `--unii*` flags, `/unii` commands and the tools `zoom`, `date`, `pin`, `unpin`, `chats` (`zoom`/`date` take `chat` to read other repos' chats read-only).
- Store: `~/.pi/agent/unii/<slug>/`, the layout pi-unii had at the fork; compatibility with pi-unii is not tested.
- Prompt: `promptOf(process.env)` (`adapters/pi/src/session.ts`): `PI_UNII_SETTINGS` plus a history-search line only from `PYGMY_HISTORY_SEARCH`; never the settings defaults.
- `package.json` lists pi's packages (`@earendil-works/pi-ai`, `pi-coding-agent`, `pi-agent-core`, `typebox`) as `peerDependencies` only; pi maps them to its own copies.
- Runs only in pi's TUI mode; turns on by itself, forward only; a resumed old session uses split mode.

## Code map

| File | Role |
| --- | --- |
| `adapters/pi/src/index.ts` | flags, commands, events, import and import-all |
| `adapters/pi/src/session.ts` | one open chat, pi's context, split mode, `limitCompaction`, status line |
| `adapters/pi/src/llm.ts` | pi's model registry behind the `Llm` port, summarizer cache marks |
| `adapters/pi/src/tools.ts` | tool definitions |
| `adapters/pi/src/recall.ts` | cross-chat recall over `ChatReader` |
| `adapters/pi/src/history.ts` | past pi sessions for import-all |
| `adapters/pi/src/model.ts` | compactor model choice |

## Switching and rollback

Replace the pi-unii line in `~/.pi/agent/settings.json` `packages` with `<worktree of a tag>/adapters/pi`, between sessions, never both. Rollback: restore the pi-unii line; the chats continue. Status on 2026-11-27: built, reviewed (APPROVE), loads in pi 1.5.2 and 1.6.1, not switched on.

## Gotchas

- When unii is off (rpc mode, non-TUI), `pi -c` on a large session sent the raw transcript over the window; no guard exists.
- Recheck `limitCompaction` after every pi update.
