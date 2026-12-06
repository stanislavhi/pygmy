# Chat store (file-system boundary)

Related: [summarizer.md](summarizer.md), [../core/engine.md](../core/engine.md), [../adapters/pi.md](../adapters/pi.md).

## Layout

One directory per chat, the same layout for the daemon (`$PYGMY_HOME/chats/<slug>/`) and pi (`~/.pi/agent/unii/<slug>/`): `main/` (verbatim message log, day files), `tree/` (node records), `view.json`, `pins.json`, `errors.jsonl`, `metrics.jsonl`, a lock file with the owner's pid. The slug comes from the repo key (`repoKey` `packages/core/src/io/repo.ts:6`, `slugOf` `:19`, `chatDir` `:25`).

## Contract

- Append-only: `appendMessage` (`packages/core/src/io/store.ts:250`) and `appendNode` (`:381`) only append lines. Store never shrinks (no size report or cap yet).
- One writer per chat: `acquire` (`:126`) takes the per-chat lock or returns the holder's pid; `release` (`:169`). The daemon is the single writer for its home; pi holds the lock for its process.
- Loading: `loadMessages` (`:199`) and `loadTree` (`:228`) rebuild state on open; a torn last line is cut by the owner.
- JSON state (`view.json`, `pins.json`) is written whole via `writeJson` (`:410`).
- Error and metric logs are capped at 1 MB each (`ERRORS_MAX_BYTES`, `METRICS_MAX_BYTES` `:46`, `:49`).
- `IMPORT_MARKER` (`:81`) marks a chat being rebuilt by pi's `/unii import-all --reset`.
- Compatibility: a chat written by pygmy opens in pi-unii and the other way round (`adapters/pi/test/store-compat.test.ts`). Changing the layout breaks this and is a **Changed** entry in `CHANGELOG.md`.

## Read-only reader

`ChatReader` (`packages/core/src/io/reader.ts:61`) reads other chats for cross-chat recall. It never writes, truncates, chmods, locks or creates anything; skips a torn last line and corrupt node lines in memory only; caches per chat on file names, sizes, mtimes and inodes; returns a message only when its stored id matches (`readMessage` `:153`). Do not use `Store` for this: it cuts a torn last line.

## Daemon specifics

`DaemonStore` (`packages/daemon/src/store.ts:11`) extends `Store`. Home is 0700, files 0600. Data is plaintext (see `SECURITY.md`).

## Failure modes

- Lock held by a live process: the second opener gets the pid and stays off (pi) or the daemon refuses.
- Crash: only pending leaves are lost; they are rebuilt from the verbatim log on open.
