# CLI `pygmy`

`packages/daemon/src/cli.ts`; entry `run` (`:184`). Repo defaults to the current directory (`--repo <dir>`). Output is the plain text of the daemon endpoints; errors go to stderr with exit 1. Related: [protocol.md](protocol.md), [proxy.md](proxy.md).

| Command | What | Pointer |
| --- | --- | --- |
| `ensure [--proxy]` | start the daemon if none answers; with `--proxy` also the proxy, verified, and print `url` | `ensure` `:79`, `ensureProxy` `:138` |
| `proxy [--port p]` | proxy in the foreground | `startProxy` `packages/daemon/src/proxy.ts:200` |
| `claude [pygmy flags] [claude args]` | ensure both, post this launch's overrides, run `claude` with `ANTHROPIC_BASE_URL` and `DISABLE_AUTO_COMPACT=1` | `runClaude` `:162`, `splitClaudeArgs` `:38` |
| `status [repo]` | chat facts, profile and each value's source | `/v1/status` |
| `zoom <id> <n> [--depth d] [--page p]`, `date <id>`, `pin <id>`, `unpin <id>`, `pins` | recall commands the model runs via Bash | `/v1/zoom` ... |

Invariants:
- pygmy flags are taken anywhere before a literal `--`; everything else is claude's. The summarizer flag is `--summarizer-model` (`--model` is claude's).
- An invalid flag, env value, profile or config file stops `pygmy claude` before claude starts. If only the daemon cannot start, claude still runs through the proxy, which fails open.
- SIGTERM and SIGHUP are forwarded to claude; SIGINT is not (the terminal already sent it).
- pygmy edits no settings or rc files. The user allows `Bash(pygmy:*)` in Claude Code.
- The overrides of a launch live in the daemon's memory for that repo until the next launch there (two launches in one repo: the later wins).
