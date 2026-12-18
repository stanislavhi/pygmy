# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0.0 a minor version may change the daemon protocol, the settings or the store layout; every such change is listed under **Changed** with what to do.

## [Unreleased]

### Added

- Project knowledge for coding agents: `mina/` (summary, architecture, terminology, practices, build-test, one file per boundary, `mina-map.md`), the Mina method in `.agents/MINA.md`, `AGENTS.md` and `CLAUDE.md`. `mina/tmp/` is git-ignored. With `mina/mina-map.md` present, pygmy's own chat about this repository shows the docs map and the docs sentence.
- **Cross-chat recall (pi adapter)**: a session can read the chats of other repos, read-only.
  - New tool `chats`: one line per chat under `~/.pi/agent/pygmy` with its message count, first and last date, a live owner pid and `(this chat)`.
  - `zoom` and `date` take an optional `chat` (a slug, a unique name without the 12 hex, or the absolute path of a repo or worktree). Without `id` and `n`, `zoom` returns the top lines of that chat (its message count split into the largest aligned nodes), the entry point for drilling down. Every result starts with `chat <slug>:`; a follow-up call must pass the same `chat`. They work without this process holding its own chat lock. `pin` and `unpin` stay own-chat only.
  - `packages/core/src/io/reader.ts`: a reader that never writes, truncates, chmods, locks or creates anything. A last line without a newline (an append in progress) and corrupt node lines are skipped in memory only. It caches per chat on file names, sizes, mtimes and inodes, and returns a message only when its stored id is the requested one (a file rewritten to the same size cannot hand back another message). The owner's `Store` is not used for this: it cuts a torn last line.
  - A chat being rebuilt (`/pygmy import-all --reset`, the `import-in-progress` marker) shows `import in progress (partial)` in the `chats` line and in every result header.
  - A corrupt line in the middle of another chat's log leaves a gap: that id is "not found", the count and its neighbours stay.
  - A recall result from another chat is logged as a pointer naming the chat, never as text.
  - `PromptOptions.crossChat` (default false; true in `PI_SETTINGS`) words the prompt line: `chats` for other repos' chats, the history search for history before pygmy, repos without a chat and exact phrases. The Claude Code proxy keeps the old wording.
  - `zoom`: `id` and `n` are optional in the pi tool schema (needed for the top lines); without `chat` they are still required and an error says so.
- **Read-only side sessions (pi adapter)**: a second pi in a repo whose chat another live process holds starts read-only instead of turning pygmy off; `--pygmy-read` asks for it on purpose. It sends a frozen snapshot of the chat (the owner's view, coarse lines for what follows, the pins; at most 256 KB) in the system prompt, keeps pi's own messages and compaction, writes nothing to the chat, and reads it through `zoom`, `date` and `chats`; `pin` and `unpin` are refused. `/pygmy` shows the owner's pid; `/pygmy on` takes the chat once the owner has ended. Not tried live yet.

### Changed

- **Standalone naming.** Everything is named pygmy: the pi flags (`--pygmy`, `--pygmy-*`), the pi command (`/pygmy`), the pi chat folder (`~/.pi/agent/pygmy`), `PYGMY_PI_AUTO`, `PYGMY_DEBUG_PAYLOAD_FILE`, `PI_SETTINGS` and `PI_PROMPT`, and the stored kind of the assistant's messages (`pygmy`). Chats in an earlier folder are not read or moved; a daemon chat written by 0.1.0 keeps the assistant kind it was written with and shows it under that name (no migration; 0.1.0 was not used in real sessions). The pi adapter's agent name is `Pygmy`.
- **Removed:** the external comparison tests and their gate script, and the start-up refusal of the earlier variable names. The suite tests pygmy alone.
- **pi adapter: no history-search line by default.** The prompt no longer names a third-party search tool. Set `PYGMY_HISTORY_SEARCH` to a command with `{q}` (for example `notes search "{q}" --json`) to get the line back. `PI_SETTINGS.historySearch` is empty.
- **pi adapter: worktree names come from git.** Session markers and the `/pygmy import-all` dry run name a worktree by the basename of the git worktree that holds the session's directory (`git worktree list`), instead of a fixed worktree folder layout. A session whose directory is gone and that git no longer lists is skipped as `unresolved`.

## [0.1.0] - 2026-11-27

First version. The engine, with a daemon, a Claude Code proxy, a CLI and a pi adapter around it.

### Added

- **Engine (`packages/core`)**
  - Append-only verbatim message log per repository.
  - Summary tree: one line of at most 512 bytes per message, merged pairwise into coarser lines by a summarizer model (`claude-haiku-5-5` by default). Identifiers (ticket keys, paths, dotted and snake_case names) are kept next to each line; token-shaped secrets are dropped from them.
  - View: the summary lines sent to the model, merged down to `viewLowKb` when it passes `viewHighKb`.
  - Stepped verbatim tail: the newest messages as they were, frozen in blocks between cuts so the prompt cache stays warm. Long tool output is clipped by kind, with a zoom pointer.
  - Recall: `zoom` (the children of a line, or a message in pages), `date`, `pin` / `unpin` (at most 20 pins, 8 KB).
  - Turn budget from the model's window and the last call's real token count. A turn that does not fit shrinks the tail, then falls back to the newest messages that fit; nothing is sent above the window.
  - Optional docs map: `<repo>/mina/mina-map.md` is shown above the chat when it exists.
  - Prompt built by `promptFor({ agentName, docs, historySearch })`, described in `docs/prompt.md`.
  - Settings and profiles (`default`, `lean`, `deep`), key by key: flag > env > repo `.pygmy.json` > user `~/.pygmy/config.json` > built-in.
- **Daemon (`packages/daemon`)**
  - One writer per `PYGMY_HOME`: Unix socket `daemon.sock` (0600) in a 0700 directory, bearer token in `daemon.json` (0600), start lock, per-chat lock.
  - Idempotent appends: a resumed or forked session does not log its history twice.
  - Protocol version 1 under `/v1/`, with a `GET /v1/hello` version check (`docs/protocol.md`).
- **Claude Code proxy**
  - Reached through `ANTHROPIC_BASE_URL` with a secret path prefix per install; credentials are kept in memory only.
  - Rewrites main-loop requests only; side calls (classifiers, titles) pass through unchanged.
  - `system-first` message order from turn 1, merged system message, reminders carried after the tail, at most 4 cache marks with a 1 h TTL.
  - Retry chain on a 400 (another placement, then the window-bounded fallback). Fails open when the daemon does not answer.
  - Request recorder (`PYGMY_PROXY_RECORD`).
- **CLI `pygmy`**: `ensure [--proxy]`, `proxy`, `claude` (starts the daemon and the proxy, then runs `claude` through it with auto-compaction off), `status`, `zoom`, `date`, `pin`, `unpin`, `pins`.
- **pi adapter (`adapters/pi`)**: the engine inside pi, with its own flags, command, recall tools and chat store.
- MIT license (`LICENSE`).
- Icons: `assets/pygmy-app-icon.*` (16 to 512 px) and `assets/pygmy-project-icon.*` (256 and 512 px).

### Security

- The proxy answers 403 to a request without the secret prefix, with a `Host` other than its own loopback address and port, with an `Origin` header, or (for POST) with a content type other than JSON.
- The CLI checks the proxy's identity (nonce, HMAC, pid) before it hands Claude Code a URL, so a stale `daemon.json` or a port taken by another process cannot receive credentials.
- A repository's `.pygmy.json` is untrusted: only allowlisted keys, with size caps. Symbolic links, files whose real path is outside the repository, and files over 64 KB are refused.

### Known limitations

- Tested with Claude Code 2.1.329 in headless mode only. Interactive mode, tail jumps and merges over a long Claude Code session are not verified yet.
- The full list is in the README ("Limits") and in `docs/roadmap.md`, section 6.

[Unreleased]: https://github.com/stanislavhi/pygmy/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/stanislavhi/pygmy/releases/tag/v0.1.0
