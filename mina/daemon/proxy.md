# Claude Code proxy

Claude Code reaches it through `ANTHROPIC_BASE_URL`; it rewrites main-loop `/v1/messages` calls with the chat's context and forwards everything to the Anthropic API. Full behaviour: `adapters/claude-code/README.md`. Related: [protocol.md](protocol.md), [cli.md](cli.md), [../io/summarizer.md](../io/summarizer.md).

```mermaid
flowchart TB
  cc[Claude Code] -->|/u/secret/v1/messages| gate{proxy gate}
  gate -->|side call: classifier, title| up[Anthropic API]
  gate -->|main loop| plan[append + /v1/context]
  plan -->|fits| rw[buildRewrite]
  plan -->|daemon down, unfit, deadline| fb[buildFallback]
  rw --> up
  fb --> up
  up -->|400| retry[after-turn shape, then fallback, at most 3 calls]
```

## Contracts

- Access: base URL `http://127.0.0.1:<port>/u/<32 hex>` (secret per install in `proxy-secret`, 0600, `packages/daemon/src/proxy.ts:236-247`). 403 with no upstream or daemon call for a wrong prefix, foreign `Host`, any `Origin`, or non-JSON POST (`:526`); each refusal is a `rejected` line (`:500`).
- Identity: the CLI checks the proxy (nonce, HMAC-SHA256 with the secret, pid) before handing Claude Code a URL.
- Credentials: kept in memory only, never logged or written; posted to the daemon's `/v1/upstream` only from requests that passed the access checks.
- Gate (`gateOf` `packages/daemon/src/anthropic.ts:181`): rewrite only when `stream` is true, `tools` is non-empty and the system text holds `Primary working directory:`. Logged skips: `subagent`, `no-agent-tool`, `no-repo`.
- Repo: `PYGMY_REPO` (pins all sessions), else header `x-pygmy-repo`, else the working-directory line (`detectRepo` `packages/daemon/src/proxy.ts:37`).
- Message order `system-first` (default): reminders before the turn, one merged system message, `assistant("(context loaded)")`, then docs map + view + pins + tail + turn start, then the turn's raw messages (`buildRewrite` `packages/daemon/src/anthropic.ts:318`). The API rejects a `role:system` message not followed by an assistant message or last.
- Cache marks: at most 4, all with Claude Code's TTL (`1h`): merged system message, last view block, last tail block, one of Claude Code's own.
- Logging to the chat follows pi-unii's `toLogItems`: no thinking, no `<system-reminder>`, no `role:system`; `pygmy zoom|date` results as pointers. Keys `tu:`/`tr:` for tool calls, else a sha1 chain from the session id (`chainSeed` `:86`, `turnId` `:106`).
- Fail open: daemon unreachable, slower than `PYGMY_PROXY_TIMEOUT_MS`, `fits:false`, over the window or past `PYGMY_PROXY_PLAN_MS` → `buildFallback` (`:403`), newest messages that fit; if even that does not fit, the request goes unchanged.

## Reusable helpers

`turnStart` `packages/daemon/src/anthropic.ts:31`, `isReminder` `:27`, `toItems` `:114`, `systemTexts` `:158`, `repoFromSystem` `:166`, `mergeSystem` `:274`, `compactSystems` `:249` (64 KB cap, `MAX_SYSTEM_BYTES` `:241`), `carriedReminders` `:285` (16 KB, `MAX_CARRIED_BYTES` `:242`), `windowOf` `packages/daemon/src/proxy.ts:26`, `usageSink` `:51`.

## Gotchas

- Claude Code's request format is undocumented and changes between releases; only 2.1.329 is recorded (`packages/daemon/test/fixtures/`). An unknown shape fails open and is logged.
- Keep Claude Code's auto-compaction off (`DISABLE_AUTO_COMPACT=1`, set by `pygmy claude`): its rewrites move message positions and re-log history once.
- The deferred-tools notice that arrives during turn 1 still costs about 4.2-4.6k cache-write tokens on turn 2's first call.
- Three cache gaps are open before real use (`docs/roadmap.md` section 6, "Before real use"), all in `anthropic.ts`.
