# Daemon protocol, version 1

The daemon is the single writer of every chat. An adapter (Claude Code proxy, pi, Codex, OpenCode, ...) talks to it over HTTP on a Unix socket. This document is the contract; the reference implementation is `packages/daemon/src/daemon.ts`, the reference client is the proxy (`packages/daemon/src/proxy.ts`) and the CLI (`packages/daemon/src/cli.ts`).

## Transport and discovery

- Home: `$PYGMY_HOME` (default `~/.pygmy`), mode 0700.
- `$PYGMY_HOME/daemon.json`: `{"pid": n, "token": "<hex>"}`, mode 0600. The pid must be alive.
- `$PYGMY_HOME/daemon.sock`: the Unix socket (mode 0600). A client must check that it is a socket owned by its own user in a directory owned by its own user before it sends the token. The path is at most 100 bytes.
- Every request carries `Authorization: Bearer <token>`; otherwise the answer is 401. There is no TCP listener.
- Bodies are JSON (`content-type: application/json`), at most 16 MB. Answers are JSON. Status 200 is success.
- `pygmy ensure` starts a daemon if none answers (the daemon is `packages/daemon/src/daemon.ts`; a second daemon on one home refuses to start).

## Versioning

All endpoints live under `/v1/`. A client calls `GET /v1/hello` once per daemon (pid and token) before anything else and refuses to go on when `protocol` differs from the one it speaks (or when the answer is not a hello at all: a daemon older than the protocol answers 404). A client that cannot go on must say why in one line: `daemon 3.0.0 speaks protocol 2; this client speaks 1`. The proxy then fails open; the CLI exits with the message.

The protocol number is a major version: adding an endpoint or an optional field does not change it, removing or changing one does. Clients must ignore unknown fields in answers.

## Endpoints

`repo` is an absolute path of an existing directory (a subdirectory or a git worktree maps to the chat of its repository; a directory outside git is its own chat). `agent` is 1-64 characters of `A-Za-z0-9._-` and names the client in the stored messages. `session` (at most 200 characters) names one conversation of the client: turn state is kept per (agent, session).

| Request | Answer |
| --- | --- |
| `GET /v1/hello` | `{ok: true, protocol: 1, version, pid}` |
| `GET /v1/health` | `{ok: true, pid, version, protocol}` |
| `POST /v1/append {repo, agent, items}` | `{ids}`, one per item. Item: `{kind, text, key?}`. `kind` is one of `user`, `unii`, `tool`, `echo`, `work`, `note` (the labels are rendered as they are; see below). `text` is at most 30000 characters: split longer text into several items and clip echoes. At most 10000 items. A `key` (1-200 characters) that is already stored in this chat returns the stored id and stores nothing, so a client may resend its history. |
| `POST /v1/context {repo, agent, window?, maxOutput?, fixedBytes?, turnBytes?, deadline?, session?, turn?}` | a context result (below) |
| `POST /v1/usage {repo, agent, session?, input, cacheRead, cacheWrite, output, sentBytes}` | `{ok}`. One model call of the client: calibrates bytes per token, sets the anchor the next `/v1/context` budgets with, and adds to the turn's cache metric. |
| `POST /v1/begin {repo, agent, session?}`, `POST /v1/end {repo, agent, session?}` | `{ok}`. Turn gate: between them the compactor starts at most one job (a leaf of the last 64 messages, newest first). `/v1/end` resumes it and writes one `metrics.jsonl` line if `/v1/usage` calls came in. A turn left open is closed after 10 minutes. |
| `POST /v1/upstream {headers}` | `{ok}`. The client's upstream auth headers (at most 100, no `repo`). Memory only: never written, logged or shown; forgotten at restart. The compactor uses them when `PYGMY_UPSTREAM_HEADERS_FILE` is not set. |
| `POST /v1/zoom {repo, id, n, depth?, page?}` | `{text}`. `n` is a power of 2 and `id` a multiple of `n`; `depth` 1..4; a single message is paged in 20000 characters; the output is at most 64 KB. |
| `POST /v1/date {repo, id}` | `{text}` |
| `POST /v1/pin {repo, id}`, `POST /v1/unpin {repo, id}` | `{text}`. Refusals ("already pinned", over the cap of 20 pins or 8 KB) are text with status 200. |
| `GET /v1/pins?repo=` | `{text}` |
| `GET /v1/status?repo=` | `{text}`: chat facts, then the profile and each resolved value with its source |
| `GET /v1/settings?repo=` | `{settings}` (below) |
| `POST /v1/overrides {repo, flags?, env?}` | `{ok}`. Stores the launch-time overrides of a client for this chat (memory only, replaced by the next post, forgotten at restart). `flags` and `env` are objects with the setting keys below and optionally `profile`. Validated like a config file; on error nothing changes. |

`zoom`, `date`, `pin`, `unpin` and `pins` answer 404 for a repo that has no chat yet.

### Context

`blocks` are the text of the content blocks, in order: an optional `<docs-map>` (from `<repo>/mina/mina-map.md`), the `<chat>` blocks (the summary tree), an optional `<pinned>` block, the `<recent>` tail blocks; the last block is `</recent>` plus a `now:` line. The client sends them as consecutive content blocks of one user message.

Request fields: `window` (tokens of the model), `maxOutput` (tokens), `fixedBytes` (tools, the client's own system text and everything else the client sends besides these blocks and the pygmy prompt; the daemon adds the prompt it returns), `turnBytes` (upper bound of what the turn may add, 0 or absent: none), `deadline` (epoch ms: the client stopped waiting after it; the daemon abandons the request without changing state), `turn` (the client's key of this turn: asking again returns the same plan).

Answer:

```
{fits: true, blocks, viewClose, tailAt, tailStart, viewEnd, count, viewChanged, tailJumped, budget, window?, ignored?, prompt}
{fits: false, reason: "leaves" | "size" | "budget" | "deadline", count, budget?, window?}
```

- `viewClose`: index of the block that holds `</chat>`; the client puts a cache mark on the block before it. `tailAt`: the last tail block before `</recent>`; a second cache mark.
- `budget`: `{bytes, raw, fits, reserve, bytesPerToken, fixedBytes, viewBytes}`. `bytes` is what the client may add for its own turn (at least 64 KB when `fits`).
- `fits: false`: the client sends its own newest messages that fit. `leaves`: too many leaves are not summarized yet; `size`: the view would be over its limit; `budget`: the window cannot hold the fixed part plus a turn; `deadline`: see above.
- `prompt`: the system prompt for this chat (name, docs sentence and search line follow its settings and whether a docs map is loaded); the client sends it as it is.
- `window`: present when the profile sets `windowTokens`; it is the window the daemon budgeted with: the request's `window` lowered by the profile, or raised by it only when `windowTokens` comes from a flag or env (at most 1000000). The client uses it for its own checks and, on a "prompt is too long" answer, rebuilds with its own model window.
- `ignored`: names of repo-file settings that were dropped or clamped (`model`, `concurrency`, `agentName`, `historySearch`, `windowTokens`, or `<size key> (over cap N)`); absent when there are none.
- Blocks up to the previous turn's last tail block are byte-identical between two turns without a tail jump (`tailJumped: false`), so the client's prompt cache stays warm. The view, the frozen tail and the pins are kept per chat and survive restarts. When an upstream is configured the call waits (up to 60 s) for unbuilt leaves before the tail; appends are not held up meanwhile.

### Settings

```
{settings: {profile, profileSource, tailKb, tailStepKb, viewLowKb, viewHighKb, turnKb, windowTokens?, concurrency, model?, ignored,
            sources: {profile, tailKb, ..., model}}}
```

`profileSource` and every value of `sources` is one of `flag`, `env`, `repo`, `user`, `default`. The daemon resolves them per request from the overrides of `/v1/overrides` (or its own environment), `<repo>/.pygmy.json`, `$PYGMY_HOME/config.json` and the built-in profiles (see the README). A change of a file or an override applies to the next `/v1/context`; a smaller or larger tail or view behaves like the existing budget shrink or jump.

## Rendered text

Kind labels (`user`, `unii`, `tool`, `echo`, `work`, `note`), the tags (`<chat>`, `<pinned>`, `<recent>`, the `now:` line) and the summarizer prompt are those of pi-unii, byte for byte, so chats written by either side stay valid. The stored kind of the assistant's text stays `unii`; the label shown in the view, tail, pins and zoom is the lowercase `agentName` (`pygmy` by default, `unii` with `agentName: Unii`), and the summarizer prompt and tasks name the agent the same way. The default `agentName` is therefore not byte-identical to pi-unii; `Unii` with a docs map and `historySearch` set to pi-unii's search command is.

## Errors

`{error: "<message>"}` with 400 (bad request, bad zoom, invalid settings: the message names the file and the key), 401 (token), 404 (unknown route, or no chat yet), 413 (body over 16 MB), 500.

## Limits

Agent and session names, item counts and sizes are as above. The daemon is loopback-only (a Unix socket); the token file is the only access control.
