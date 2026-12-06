# Mina map

Index of all Mina files for pygmy. Read this first; load only what the task needs. Method: `.agents/MINA.md`.

## Root
- [summary.md](summary.md) — one-paragraph snapshot of pygmy — read when starting a session.
- [architecture.md](architecture.md) — functional core / imperative shell, dependency rules, concept→folder mapping — read when deciding where new code goes or adding a package or adapter.
- [terminology.md](terminology.md) — domain terms (chat, leaf, view, tail, pin, zoom, fallback, ...) — read when a term in code, docs or a request is unclear.
- [practices.md](practices.md) — patterns and antipatterns with rationale — read when writing or reviewing any change.
- [build-test.md](build-test.md) — test commands, parity setup, live check, test strategy, CI — read when running, adding or debugging tests.

## core/
- [core/engine.md](core/engine.md) — tree, view, tail, budget, planTurn, pins, zoom: invariants and helpers — read when changing what the model sees or how a turn is planned.
- [core/settings-prompt.md](core/settings-prompt.md) — settings layers, profiles, repo caps, window rule, prompt variables — read when adding a setting, changing the prompt or the summarizer task texts.

## io/
- [io/store.md](io/store.md) — chat directory layout, locks, append-only log, read-only reader — read when changing storage, locking or cross-chat recall.
- [io/summarizer.md](io/summarizer.md) — compactor, Llm port, upstream, retry and backoff — read when changing summarizing, the summarizer model or its error handling.

## daemon/
- [daemon/protocol.md](daemon/protocol.md) — socket protocol v1, auth, idempotency, routes, ChatHandle — read when adding or changing a daemon endpoint or writing a new client.
- [daemon/proxy.md](daemon/proxy.md) — Claude Code proxy: access checks, gate, rewrite shape, cache marks, fail open — read when changing request rewriting or supporting a new Claude Code release.
- [daemon/cli.md](daemon/cli.md) — `pygmy` commands, flags, launch overrides — read when adding or changing a CLI command or flag.

## adapters/
- [adapters/pi.md](adapters/pi.md) — pi extension contract, files, switch and rollback — read when changing `adapters/pi` or after a pi update.

## tmp/ (untracked, never authoritative)
Scratchpads, handovers, plans.
