# pygmy

![pygmy marmoset](assets/pygmy-project-icon-256.png)

Package `pygmy-marmoset`, command `pygmy`. The mascot is the pygmy marmoset, the smallest monkey.

Pygmy keeps **one chat per repository that never ends**. A local daemon stores every message of the chat and keeps two views of it:

- a **summary tree**: a binary tree over the messages, each node a model-written summary of its two children; the view sent to the model is a line per node, newest history in fine nodes and old history in coarse ones;
- a **verbatim tail**: the newest messages as they were, in a block that only grows until it is cut back in a step (so the prompt cache stays warm).

The model can **zoom** into any node (`pygmy zoom <id> <n>`) to see its children or the original message, ask the **date** of a message, and **pin** messages that must stay visible. Several Claude Code sessions on one repo share the chat through the proxy; the daemon is its only writer. The pi adapter keeps its own chat (it is not a daemon client).

**Status: 0.1.0, not yet used in real sessions.** Three cache gaps in the proxy are open before real use, and the live check has not run against the current Claude Code release: [docs/roadmap.md](docs/roadmap.md) sections 2 and 6.

## Credit

The idea and the algorithm are Victor Taelin's gist ["UniiChat: one chat that never ends"](https://gist.github.com/VictorTaelin/91837951a5ce5b38f341ec1ba1df6449). The prompt, the tree, view and tail rules and the recall tools are Stanislav Hiznicenco's own design and prompt on top of it, first built as the pi extension pi-unii. Pygmy is that engine as a standalone project; `adapters/pi` is pi-unii on top of it, not yet switched on (see `adapters/pi/README.md`).

The text the model reads, its sections and the settings that change it: [docs/prompt.md](docs/prompt.md).

## Install

Prerequisites: macOS or Linux (the daemon listens on a Unix socket; Windows is not supported), Node 22.6 or newer, git, and Claude Code with `claude` on the PATH and logged in (account or API key). No npm dependencies.

From git (this path has not been run end to end yet):

```
git clone https://github.com/stanislavhi/pygmy pygmy
cd pygmy
chmod +x packages/daemon/src/cli.ts
mkdir -p ~/.local/bin                                          # or any directory on the PATH
ln -s "$PWD/packages/daemon/src/cli.ts" ~/.local/bin/pygmy
# or: env -u NODE_OPTIONS node --no-warnings --experimental-strip-types packages/daemon/src/cli.ts <command>
```

The command runs the TypeScript sources directly. Keep `NODE_OPTIONS` unset in the shell that starts `pygmy`: flags in it change how Node runs `.ts` files. The root `package.json` declares the npm workspaces `packages/*`; nothing is installed. Installing from npm does not work yet: Node refuses to run TypeScript from files under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`).

## Use with Claude Code

```
pygmy claude                    # daemon, proxy, then claude through the proxy
pygmy claude --profile deep     # the profile of this launch
```

Allow the model's recall commands: add `"Bash(pygmy:*)"` to `permissions.allow` in Claude Code's settings (`.claude/settings.json` in the repo or `~/.claude/settings.json`). Without it every recall call asks for permission. Details, the proxy, and what happens when something fails: [adapters/claude-code/README.md](adapters/claude-code/README.md).

**Docs map.** When `<repo>/mina/mina-map.md` exists (at most 16 KB), it is shown above the chat and the prompt tells the model that the repo's docs are the current state. This repository ships one. Details: [docs/prompt.md](docs/prompt.md).

The summarizer needs an upstream: `pygmy claude` and `pygmy ensure --proxy` point the daemon's compactor at the proxy's upstream (`PYGMY_PROXY_UPSTREAM`, default `https://api.anthropic.com`) with the credentials Claude Code sends; without an upstream nothing is summarized.

## Profiles

A profile is a named set of settings. They are per chat (per repo).

| Setting | Meaning | `default` | `lean` | `deep` |
| --- | --- | --- | --- | --- |
| `tailKb` | verbatim tail budget | 256 | 128 | 512 |
| `tailStepKb` | how far the tail may grow past its budget before it is cut back (0: recompute every turn) | 64 | 64 | 128 |
| `viewLowKb` | the summary view is merged down to this size | 64 | 32 | 128 |
| `viewHighKb` | the summary view is merged when it passes this size | 128 | 64 | 256 |
| `turnKb` | upper bound of what one turn may add (0: dynamic, from the window; at most 768) | 0 | 0 | 0 |
| `windowTokens` | the context window used for budgeting (see **The window** below) | unset | unset | unset |
| `concurrency` | parallel summarizer calls (1-64) | 4 | 4 | 4 |
| `model` | summarizer model | `claude-haiku-5-5` | same | same |
| `agentName` | one word: the name in the prompt and, lowercase, the label of the assistant's messages in the view | `Pygmy` | same | same |
| `historySearch` | command template with `{q}` for history outside the chat; empty: the prompt has no such line | empty | same | same |

`prefixKb` of pi-unii (the size of pi's own prefix in split mode) has no meaning outside pi and is not a setting.

**Files.** `~/.pygmy/config.json` (user) and `<repo>/.pygmy.json` (repo) have one shape:

```json
{ "profile": "deep", "profiles": { "deep": { "tailKb": 600 }, "mine": { "viewHighKb": 200, "concurrency": 8 } } }
```

A profile in a file changes only the keys it names; the other keys come from the profile of the same name one layer down. A new name starts from `default`.

**The repo file is untrusted input** (a cloned repo can ship one). It may select a profile and set `tailKb`, `tailStepKb`, `viewLowKb`, `viewHighKb` and `turnKb`, each capped: `tailKb` 1024, `tailStepKb` 256, `viewLowKb` 256, `viewHighKb` 512, `turnKb` 768. A larger value is clamped to the cap. `model`, `concurrency`, `agentName`, `historySearch` and `windowTokens` in a repo file (also inside profiles it defines) are ignored, unvalidated; they come only from the user file, env or flag. Every ignored or clamped key is logged as `ignored-repo-setting` in `proxy.log` (names only) and shown by `pygmy status`. The user file has no caps except those of the setting itself. A repo `.pygmy.json` that is a symbolic link, whose real path is outside the repo, or that is over 64 KB is refused; the error names the file and never repeats its content. The file is looked up in the repo directory, then in the git root.

**The window.** A turn is budgeted with the model's window (`PYGMY_PROXY_WINDOW` or by model: 200000, or 1000000 for 1M-capable models with the `context-1m` beta), lowered by `windowTokens` of any layer. Only a flag or env value may raise it above the model's window, and the result is at most 1000000. On a "prompt is too long" answer the retry is built with the model's window.

**Precedence**, highest first, key by key: flag of `pygmy claude` (`--profile`, `--tail-kb`, `--tail-step-kb`, `--view-low-kb`, `--view-high-kb`, `--turn-kb`, `--window-tokens`, `--concurrency`, `--summarizer-model`, `--agent-name`, `--history-search`), environment (`PYGMY_PROFILE`, `PYGMY_TAIL_KB`, `PYGMY_TAIL_STEP_KB`, `PYGMY_VIEW_LOW_KB`, `PYGMY_VIEW_HIGH_KB`, `PYGMY_TURN_KB`, `PYGMY_WINDOW_TOKENS`, `PYGMY_CONCURRENCY`, `PYGMY_MODEL`, `PYGMY_AGENT_NAME`, `PYGMY_HISTORY_SEARCH`), repo file, user file, built-in. The profile name is chosen the same way (flag, env, repo file, user file, `default`).

Everything is validated when it is read: an unknown key, a negative or non-number value, `viewLowKb` above `viewHighKb`, or an unknown profile is an error that names the file and the key (or the flag or variable). `pygmy claude` stops before it starts claude; the daemon answers 400 to the requests that need the settings (the proxy then sends the window-bounded fallback) and keeps taking appends. Inside, the settings are one frozen object.

**Changing a profile in a chat** is allowed at any time and applies to the next turn. A smaller tail or view makes the next turn cut the tail forward or merge the view, a larger one keeps what is there and grows: the same paths as when the window budget forces a smaller tail. Messages are never lost or rewritten, but a change of the view or tail start costs one cache write.

`pygmy status` prints the chat's facts, then the active profile and each value with its source (`flag`, `env`, `repo`, `user`, `default`). The flags and variables of a `pygmy claude` launch are stored in the daemon for that repo until the next launch there; a daemon started by hand uses its own environment.

## CLI

Repo defaults to the current directory (`--repo <dir>`; `status` also takes it as an argument). Output is the plain text of the endpoints; errors go to stderr with exit 1.

```
pygmy ensure [--proxy]
pygmy proxy [--port p]
pygmy claude [pygmy flags] [claude args...]
pygmy status [repo]
pygmy zoom <id> <n> [--depth d] [--page p]
pygmy date <id>
pygmy pin <id>
pygmy unpin <id>
pygmy pins
```

## Environment

| Variable | Meaning | Default |
| --- | --- | --- |
| `PYGMY_HOME` | data dir | `~/.pygmy` |
| `PYGMY_UPSTREAM_URL` | Anthropic API base URL for the summarizer; unset = no summarizer | unset |
| `PYGMY_UPSTREAM_HEADERS_FILE` | path of a JSON object of request headers (read on every call) | none |
| `PYGMY_PROXY_PORT` | proxy port on 127.0.0.1 (0 = any) | 47822 |
| `PYGMY_PROXY_UPSTREAM` | where the proxy forwards to | `https://api.anthropic.com` |
| `PYGMY_PROXY_MODE` | `rewrite` or `pass` | `rewrite` |
| `PYGMY_PROXY_MERGE_SYSTEM` | `1`/`0`: merge adjacent `role:"system"` messages | `1` |
| `PYGMY_PROXY_SYSTEM_PLACEMENT` | `system-first`, `before-turn` or `after-turn` | `system-first` |
| `PYGMY_PROXY_RECORD` | JSONL file for request bodies, status, usage | none |
| `PYGMY_PROXY_WINDOW` | the model's window in tokens for the proxy's own checks and the fallback (see **The window** under Profiles) | by model |
| `PYGMY_PROXY_PLAN_MS` | deadline of the planning phase before the fallback | 3000 |
| `PYGMY_PROXY_TIMEOUT_MS` | daemon call timeout | 2000 |
| `PYGMY_REPO` | pins every session of the proxy to one repo (single-repo setups only) | unset: per request |
| `PYGMY_START_WAIT_MS` | how long a starting daemon waits for the start lock | 5000 |
| `PYGMY_PROFILE`, `PYGMY_TAIL_KB`, ... | see Profiles | |

**Old `UNII_*` variables are not read.** If one of these is set, the daemon, the proxy and the CLI refuse to start and name the `PYGMY_*` variable to use instead: `UNII_` + `HOME`, `REPO`, `MODEL`, `START_WAIT_MS`, `UPSTREAM_URL`, `UPSTREAM_HEADERS_FILE`, `PROXY_PORT`, `PROXY_UPSTREAM`, `PROXY_MODE`, `PROXY_MERGE_SYSTEM`, `PROXY_SYSTEM_PLACEMENT`, `PROXY_RECORD`, `PROXY_WINDOW`, `PROXY_PLAN_MS`, `PROXY_TIMEOUT_MS`, `TAIL_KB`, `TAIL_STEP_KB`, `VIEW_LOW_KB`, `VIEW_HIGH_KB`, `CONCURRENCY`. Other `UNII_*` variables, such as `UNII_DEBUG_PAYLOAD_FILE` and `UNII_PROMPT` of pi-unii, are not touched. Data of the old project in `~/.unii` is not read or moved.

## Layout

```
packages/core/       the engine: tree, view, tail, budget, compactor, store, turn planning, settings (no agent code)
packages/daemon/     daemon, proxy, ipc, start lock, summarizer client, the `pygmy` CLI
adapters/claude-code the Claude Code notes
adapters/pi          the pi extension: pi-unii's commands, flags and tools on packages/core (replaces the pi-unii folder)
docs/                the daemon protocol (version 1), the prompt, the roadmap
scripts/             the live check and the phase B gate
assets/              icons
mina/                project knowledge for coding agents (Mina); AGENTS.md and CLAUDE.md point agents to it
.github/             CI (tests on Ubuntu and macOS) and issue templates
```

`packages/core` is a copy of pi-unii's `core/` and of the storage and compactor parts of its `boundary/`, with the turn-building logic (`planTurn`) as one pure function that the daemon calls. Rendered text (kind labels `user`, `unii`, `tool`, `echo`, `work`, `note`; tags `<chat>`, `<pinned>`, `<recent>`; the `now:` line; the summarizer prompt) is unchanged, so chats stay compatible with pi-unii.

Data lives in `$PYGMY_HOME` (`daemon.json`, `daemon.sock`, `daemon.log`, `proxy.*`, `chats/<slug>/` with `main/`, `tree/`, `view.json`, `pins.json`, `errors.jsonl`, ...; the chat layout is pi-unii's). The daemon listens only on a Unix socket in a 0700 directory; the bearer token is in `daemon.json` (0600). A start lock is meant to keep one daemon per home (it has a known race, see Limits); each chat has a per-chat lock with the owner's pid, which stops two writers on one chat in any case.

## Protocol

All daemon endpoints are under `/v1/`; `GET /v1/hello` answers `{ok: true, protocol: 1, version, pid}` and a client refuses any other `protocol` number. Endpoints, shapes and errors: [docs/protocol.md](docs/protocol.md).

## Tests

```
npm test
# = env -u NODE_OPTIONS node --experimental-strip-types --test 'packages/*/test/*.test.ts' 'adapters/*/test/*.test.ts'
```

Tests use temp directories, a fake summarizer or a fake HTTP upstream on 127.0.0.1, and never touch `~/.pygmy`. The tests that compare with pi-unii (daemon parity, `adapters/pi` parity and store compatibility) read pi-unii read-only from `~/.pi/agent/packages/pi-unii` (or `PYGMY_PARITY_PI_UNII`) and are skipped with a message when that folder does not exist. `adapters/pi` tests set `HOME` to a temp directory, so the real `~/.pi/agent/unii` is never opened.

## Limits

- Tested only with Claude Code 2.1.329 (headless) and Anthropic models with prompt caching; newer releases are unchecked until the live check runs on them. Claude Code's request format changes between releases; an unknown shape fails open and is logged, it is not guaranteed to be rewritten.
- The message order of turn 1 is the same as of every later turn; whether the first cache write is gone has to be checked on a live session.
- `agentName` changes the prompt and the labels of messages summarized after the change; summaries written earlier keep the old label.
- The pi adapter runs the engine in process on `packages/core`; it is not a client of the daemon (a chat shared with Claude Code is deferred, roadmap section 8).
- Loopback only; the token file is the only access control.
- `/v1/context` budgets use calibrated bytes per token and the anchor from `/v1/usage` when the client sends it.
- Messages have no per-agent tag in rendered lines yet.
- The start lock can have two holders when daemons start at the same moment (seen once in CI, roadmap section 6), so two daemons can race for `daemon.sock`; the per-chat lock still stops both writing one chat.
- Idempotency keys are kept in memory per open chat (rebuilt from the log on open).
- The proxy's turn is the user's turn. Subagent calls are skipped by heuristics only (Claude Code's subagent identity line, no `Agent`/`Task` tool), unchecked against a recording; a subagent call they miss is logged into the chat.
- Claude Code's own history rewriting (compact, rewind) changes message positions: the resent history is logged again once. Keep its auto-compaction off (`pygmy claude` sets `DISABLE_AUTO_COMPACT=1`).
- Profile flags and variables of two launches in one repo overwrite each other (the later wins).
- A profile's `windowTokens` is applied to budgeting and to the proxy's checks only when the daemon answers; on a fallback the proxy uses `PYGMY_PROXY_WINDOW` or the model's window.
- Reminders that first appear after turn 1 ride in one block of the last user message, after the cached tail, at most 16 KB (newest kept). The merged system message is capped at 64 KB; over it, it is rebuilt once (one cache miss) and `system-compacted` is logged.

## Project

- Changes per version: [CHANGELOG.md](CHANGELOG.md)
- How to run the tests and the rules for changes: [CONTRIBUTING.md](CONTRIBUTING.md)
- What pygmy sees and stores, the threat model, reporting: [SECURITY.md](SECURITY.md)
- Open work and known gaps: [docs/roadmap.md](docs/roadmap.md)

## License

MIT, see [LICENSE](LICENSE).
