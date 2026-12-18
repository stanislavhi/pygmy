# Summarizer (model boundary)

The compactor builds leaves and merges with a model through the `Llm` port. Related: [store.md](store.md), [../core/engine.md](../core/engine.md), [../daemon/proxy.md](../daemon/proxy.md).

```mermaid
sequenceDiagram
  participant T as Tree
  participant C as Compactor
  participant L as Llm (port)
  participant A as Anthropic API
  C->>T: nextJobs / nextLiveLeaves
  C->>L: prompt + leafTask or mergeTask
  L->>A: POST /v1/messages
  A-->>L: text
  L-->>C: LlmReply
  C->>T: markBuilt, then appendNode to the store
```

## Contract

- Port: `Llm` (`packages/core/src/io/llm.ts:7`), text blocks in, text out (`LlmReply` `:1`). Implementations: daemon `makeFetchLlm` (`packages/daemon/src/llm-fetch.ts:54`), pi `adapters/pi/src/llm.ts` (pi's model registry).
- Model: `claude-haiku-5-5` by default (`DEFAULT_MODEL` `packages/daemon/src/llm-fetch.ts:5`); setting `model`, flag `--summarizer-model`, env `PYGMY_MODEL`.
- Upstream (daemon): `PYGMY_UPSTREAM_URL`, headers from `PYGMY_UPSTREAM_HEADERS_FILE` or the client's headers posted to `/v1/upstream` (memory only). Unset: nothing is summarized. `pygmy claude` and `pygmy ensure --proxy` point it at the proxy upstream. For an OAuth `authorization` without `x-api-key` the Claude Code identity line goes first in `system`.
- Output: at most 512 bytes per line (`LIMIT` `packages/core/src/prompt.ts:2`); over it the `tooLong` task asks again.
- Concurrency: `MAX_CONCURRENT` 4 (`packages/core/src/io/compactor.ts:15`), setting `concurrency` 1-64.
- Turn gate: between `/v1/begin` and `/v1/end` the compactor starts at most one job, so summarizing does not compete with the user's turn.
- Waiting: `waitLeaves` (`packages/core/src/io/compactor.ts:189`) lets a turn wait (up to 60 s in the daemon) for unbuilt leaves before the tail.

## Failure modes and retry

- Classified by `describeError` (`packages/core/src/retry.ts:44`): `rate_limit`, `overloaded`, `timeout`, `context_length`, ... (`ERR_CLASSES` `:8`).
- Backoff from 1 s, capped at 60 s (`backoffMs` `:71`); rate limits are retried within `RATE_LIMIT_BUDGET_MS` (30 min, `:6`); while no call may start the compactor throws `PauseError` (`:21`, used at `packages/core/src/io/compactor.ts:117`).
- Errors are recorded with `appendError` (`packages/core/src/io/store.ts:281`) in `errors.jsonl`; unbuilt nodes render as a placeholder (`PLACEHOLDER` `packages/core/src/render.ts:8`).
- Idempotency: `Tree.markBuilt` (`packages/core/src/tree.ts:75`) keeps the first node for a `(level, index)` and returns false for a duplicate.

## Costs and numbers

Haiku p50 about 1.7 s, p95 about 10 s per call (measured before the fork of this repo).
