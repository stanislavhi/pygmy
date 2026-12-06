# Architecture

Style: **functional core, imperative shell**, with the shells as adapters to agent clients. Detected from the code, confirmed by the user when this file was merged.

Signals: `packages/core/src/*.ts` are pure functions and classes over plain data (only `turn-plan.ts` imports `node:crypto`, for hashing); all file, lock and model I/O is in `packages/core/src/io/`; `packages/core` imports nothing from `packages/daemon` or `adapters/`; `planTurn` (`packages/core/src/turn-plan.ts:72`) is one pure function both shells call. pi-unii named the same split `core/` and `boundary/`.

```mermaid
flowchart LR
  subgraph core[packages/core/src: pure]
    tree & view & tail & budget & plan[planTurn] & settings & prompt
  end
  subgraph io[packages/core/src/io: boundary]
    store[Store / ChatReader] & compactor[Compactor] & llmport[(Llm port)]
  end
  subgraph daemon[packages/daemon: shell]
    d[daemon.ts + chat.ts] & proxy[proxy.ts + anthropic.ts] & cli[cli.ts]
  end
  subgraph pi[adapters/pi: shell]
    ext[index.ts + session.ts]
  end
  io --> core
  daemon --> core
  daemon --> io
  pi --> core
  pi --> io
  proxy -- Unix socket /v1 --> d
  cli -- Unix socket /v1 --> d
  compactor --> llmport
  fetch[llm-fetch.ts] -. implements .-> llmport
  pillm[adapters/pi/src/llm.ts] -. implements .-> llmport
```

## Dependency rules

- `packages/core/src/*.ts` (outside `io/`): no `node:fs`, `node:net`, `node:http`, no process state, no clock reads except through arguments. A new engine rule goes here as a pure function with a unit test.
- `packages/core/src/io/`: may use the file system and locks; reaches a model only through the `Llm` type (`packages/core/src/io/llm.ts:7`).
- `packages/daemon` imports core only through `packages/daemon/src/core.ts` (`export * from "../../core/src/index.ts"`).
- `adapters/pi` imports core by relative path (`../../../packages/core/src/...`) and never imports `packages/daemon`.
- Proxy and CLI talk to the daemon only over the versioned socket protocol ([daemon/protocol.md](daemon/protocol.md)); the daemon is the single writer of every chat.

## Concept → Mina folder

| Concept | Code | Mina |
| --- | --- | --- |
| Pure engine | `packages/core/src/*.ts` | `core/` |
| Storage and summarizer boundary | `packages/core/src/io/` | `io/` |
| Daemon, proxy, CLI shell | `packages/daemon/src/` | `daemon/` |
| Agent adapters | `adapters/<agent>/` | `adapters/<agent>.md` |

Integration boundaries, one file each: daemon socket protocol ([daemon/protocol.md](daemon/protocol.md)), Claude Code request format and Anthropic API as seen by the proxy ([daemon/proxy.md](daemon/proxy.md)), summarizer API ([io/summarizer.md](io/summarizer.md)), chat files on disk ([io/store.md](io/store.md)), pi's extension API ([adapters/pi.md](adapters/pi.md)).
