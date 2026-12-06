# Daemon and socket protocol

The daemon is the single writer of every chat in a `$PYGMY_HOME`. Clients (proxy, CLI, future adapters) talk to it over HTTP on a Unix socket. Full contract: `docs/protocol.md`. Related: [proxy.md](proxy.md), [cli.md](cli.md), [../io/store.md](../io/store.md).

```mermaid
sequenceDiagram
  participant P as proxy / CLI
  participant D as daemon (daemon.sock)
  participant C as ChatHandle (per repo)
  P->>D: GET /v1/hello (Bearer token)
  D-->>P: {protocol: 1, version, pid}
  P->>D: POST /v1/append {repo, agent, items[key]}
  D->>C: append (idempotent by key)
  P->>D: POST /v1/context {repo, window, fixedBytes, deadline, turn}
  D->>C: planTurn
  D-->>P: {fits, blocks, viewClose, tailAt, prompt, ...}
  P->>D: POST /v1/usage, /v1/begin, /v1/end
```

## Contract

- Discovery: `daemon.json` `{pid, token}` (0600), socket `daemon.sock` (0600) in the 0700 home, path at most 100 bytes. A client checks the socket's owner and directory before sending the token (`trustedSock` `packages/daemon/src/ipc.ts:21`). No TCP listener.
- Auth: `Authorization: Bearer <token>` or 401.
- Versioning: `GET /v1/hello` first; refuse another `protocol` (`helloCheck` `packages/daemon/src/protocol.ts:4`). Adding an endpoint or optional field keeps the version; removing or changing one raises it.
- Bodies JSON, at most 16 MB; text items at most 30000 characters, at most 10000 items per append.
- Idempotency: an append item with a stored `key` returns the stored id and stores nothing; keys live in memory per open chat, rebuilt from the log on open.
- `/v1/context` with the same `turn` key returns the same plan; a `deadline` in the past makes the daemon abandon it without changing state.
- Turn state is per `(agent, session)`; a turn left open is closed after 10 minutes.

## Code map

| Piece | Pointer |
| --- | --- |
| Routes | `packages/daemon/src/daemon.ts:310-382` |
| Start, single daemon per home | `startDaemon` `packages/daemon/src/daemon.ts:213`; start lock `takeStartLock` `packages/daemon/src/startlock.ts:40` |
| Health probe | `probe` `packages/daemon/src/daemon.ts:52`; `readDaemonFile` `:32` |
| Per-repo chat | `ChatHandle` `packages/daemon/src/chat.ts:103`; `append` `:213`, `context` `:366`, `zoom` `:317`, `status` `:474` |
| Socket client | `ucall` `packages/daemon/src/ipc.ts:31` |
| Legacy env refusal | `refuseLegacyEnv` `packages/daemon/src/legacy-env.ts:12` |

## Failure modes

- Daemon down or slow: clients fail open (proxy) or exit with one line (CLI).
- Two daemons started at once on one home can race for `daemon.sock`; the per-chat lock still stops both writing one chat.
- If `ps` cannot report a command line, a stalled daemon with a full backlog looks stale.
