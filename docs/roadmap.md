# pygmy: open work

Version 0.1.0 (`v0.1.0`), MIT. What is planned, what still needs checking, and the known gaps.

## 1. Planned

| Item | Why |
|---|---|
| `pygmy grep <regex>` (and a pi `grep` tool): verbatim search over the chat's whole log, newest first, results as `id kind: line` with zoom pointers, capped and paged like zoom; the default prompt points at it | Without it the only recall is walking the tree with zoom (no `historySearch` by default), which misses exact names and errors buried in coarse summaries |
| `pygmy forget <id> <n>`: drop a wrong summary node and every merge above it; the compactor rebuilds them from the log | Today a bad leaf stays and every merge above inherits it. Costs one view change (one cache write) |
| Subagent line in the prompt: when the agent spawns a subagent, it tells it not to run `pygmy` commands | Lowers the cost of the proxy's heuristic subagent skip (it does not replace it: the proxy still sees the calls) |
| `pygmy doctor`: records one call and checks it against the fixture (`packages/daemon/test/fixtures/cc-2.1.329-recorded.jsonl`) | Detects a Claude Code request-format change before history stops being logged |

## 2. Needs a live check

- On the current Claude Code release (only 2.1.329 is recorded): `agentName`, the system-first message order from turn 1, the prompt with and without a docs map and `historySearch`. `npm run live-check` covers these.
- Interactive `pygmy claude` over days in one repo, which headless runs do not cover: tail jumps and summarizer merges (from about 256 KB of history), subagent (`Agent`) calls, and whether interactive mode sends the same request shape as `-p`.
- pi adapter in a real pi session: first turn, `/unii status`, cache reads from turn 2; cross-chat recall on large chats (the first `chats` call, and whether the model passes `chat` on every follow-up).
- A recall evaluation against plain compaction: questions about details 1-2 days old, answers checked against the raw transcript. Recall evidence so far is spot checks only.

## 3. Release blockers

- `package.json`: `"private": true`.
- `SECURITY.md` points to GitHub private vulnerability reporting; the repository setting "Private vulnerability reporting" (Settings, Security) must be on, or the link does not work.
- Install path that has been run. The README line `ln -s ... ~/.local/bin/pygmy` is untested. `npm i -g pygmy-marmoset` does not work with the current `bin` (`packages/daemon/src/cli.ts`): Node refuses type stripping under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`, checked on Node 22, 2026-12-06). npm publishing needs a build step to `.js` or a `.js` launcher that runs the sources from outside `node_modules`; until then, git install only.
- Image rights: `assets/pygmy-marmoset-photo.png` is git-ignored (unknown license). Committable: `pygmy-app-icon.*` (512-16 px), `pygmy-project-icon.*` (512, 256 px).

## 4. Portability and distribution

### Other agents

| Agent | Integration | Wire format | Verified |
|---|---|---|---|
| pi | native extension | none (pi hands over messages) | yes |
| Claude Code | API proxy via `ANTHROPIC_BASE_URL` | Anthropic Messages | yes, headless |
| OpenCode | TS plugin, or provider `baseURL` to the proxy | Anthropic or OpenAI | no |
| Codex CLI | proxy via custom provider `base_url` in `config.toml` | OpenAI Responses API | no |
| OMP | unknown tool; if a pi fork, the pi adapter may work as is | - | no |
| any MCP client | MCP server exposing `zoom` / `date` / `pin` | MCP | no |

Adapter kinds:
1. Native plugin: only where the agent lets an extension replace the context.
2. API proxy: any agent that accepts a base URL; one module per wire format (Anthropic Messages, OpenAI Responses / Chat Completions).
3. MCP server: recall tools only; cannot replace history, so the agent still compacts.

Code changes needed for more formats:
- Neutral message model: parsing and rewriting is Anthropic-shaped today (`packages/daemon/src/anthropic.ts`).
- Cache handling per provider: Anthropic needs explicit `cache_control` marks; OpenAI caches the longest matching prefix automatically, so block order and the stepped tail still apply, marking code does not.
- Per-agent side-call detection (classifiers, title generation) and recorded fixtures per release.
- Agent tag in rendered lines when several agents share one chat (e.g. `user[cc]`).

### Packaging

- npm package with the `pygmy` binary (Node users).
- Node 22 single executable application (SEA): one binary without a rewrite; not tried on this repo.
- Separate small adapter packages: pi package, OpenCode plugin, thin Claude Code plugin.
- Claude Code plugin scope: ships the `Bash(pygmy:*)` permission and a skill for `pygmy zoom/date/pin`. Plugins (commands, agents, hooks, skills, MCP) cannot replace the message history, so the proxy stays required. Checked against hooks, not against the 2.1.329 plugin system.

### Pluggable summarizer

- Anthropic-only today; Haiku runs on the user's forwarded Claude credentials.
- An OpenAI-compatible client would allow use without Anthropic.

## 5. Language: TypeScript vs Rust

| | TypeScript (current) | Rust |
|---|---|---|
| Core shared with pi | one implementation; pi extensions must be TS | second core, every fix twice; `buildTurn` copy already needed a parity test |
| Tests | all in TS | rewrite needed |
| Bottleneck | network: Opus calls of seconds, Haiku p50 ~1.7 s, p95 ~10 s; proxy parses a few hundred KB of JSON per call | same network bound |
| Bugs found so far | API rules, cache order, keys, auth; not memory or type errors | would not have prevented them |
| Runtime | needs Node (pi users have it) | one static binary, no runtime |
| Idle memory | higher (estimate, not measured) | lower (estimate) |
| Proxy guarantees | as tested | stronger guarantees for sockets, auth, headers |

- Middle path: Node SEA single binary.
- Rust becomes relevant if profiling shows a real CPU or memory problem, a client appears that cannot run Node, or SEA proves insufficient for a zero-runtime daemon.
- Scope if ported: the proxy or daemon only, behind the versioned `/v1` protocol, so adapters do not change.

## 6. Known gaps

- Profile flags from `pygmy claude` are stored per repo until the next launch; two launches in one repo overwrite each other.
- Fallback window: when the daemon does not answer, the proxy uses `PYGMY_PROXY_WINDOW` or the by-model window, not the profile's `windowTokens` (a lowering `windowTokens` is not applied then).
- **Before real use:** after the 64 KB compaction, the net deferred-tools notice is always the last block (`anthropic.ts:257-276`), so any deferred-state change or new hook text alters a block the previous cache entry contains. With Claude Code's system marks trimmed there is no earlier breakpoint, so tools, system, `messages[0]`, merged message, view and tail are all rewritten. A hook whose text changes every turn keeps it over 64 KB and misses every turn. Fix: freeze the snapshot and append after it (recompact at ~2x), or put the net notice first. Missing test: two turns after compaction with one deferred change between them.
- **Before real use:** with no `role:system` message before the turn, `messages[0]` still collects every reminder (`anthropic.ts:340` needs `pre.length > 0`, else `:389-391`). A new reminder at turn 2 lands before `<chat>`, so view and tail miss the cache. Likely common (no hooks, no MCP deferred tools). Fix: freeze first-message reminders and carry the rest after the tail on this path too.
- **Before real use:** one reminder over 16 KB drops all carried reminders: the loop at `anthropic.ts:291-297` `break`s at the first that doesn't fit. Reminders are never logged, so the model loses them. `continue` instead passes all 282 tests (untested case). Fix: skip or clip the oversized one and keep going.
- Deferred-tools list split on `/\s*,\s*/` (`anthropic.ts:270`) is unverified: the fixture's real notice is redacted. If names come one per line, removals never match and the compacted notice advertises gone tools. Mutating to `[n[2]]` passes all tests. Fix: split on `/[\s,]+/`, keep one unredacted real notice in the fixture.
- Carried reminders sit inside `<recent>` (before `</recent>\nnow:`); the model reads them as transcript. Clearer after `</recent>`.
- `proxy.ts:429`: the no-fit fallback uses a flag/env-raised window; a fallback has no alternatives, so a too-long 400 goes straight to Claude Code. Use `Math.min(window, modelWindow)` as at `:415`.
- `checkOverrides` (`settings.ts:211-214`) calls `checkValues` without `layer`/`ignored`; works only because repo-only branches never run there.
- Parity scenario 2 of the daemon compared loosely: fixed (concurrency 1, one append per message, each settled before the next; strict compare of every summarizer request, `m`/`q`). Budgets equal pi-unii's only when the client passes the same fixed bytes (`TOOLS_ALLOWANCE`) and pi has no prefix.
- The phase B gate re-exports only `core/*.ts`; the io, split mode, `prefixKb`, `limitCompaction`, the pi-ai types and pi's store paths are exercised by `adapters/pi/test` instead (which runs on `packages/core/src/io`).
- `ChatHandle` takes a `planTurn` test seam (used to test the budget callback).
- `turnKb` over 768 is rejected from a flag, env or user file, and clamped in the repo file.
- Proxy restart between an unanswered turn and its answered resume can store that user message twice (pending-to-real key map is in memory).
- If `ps` cannot report a command line, a stalled daemon with a full backlog (ECONNREFUSED on a live pid) looks stale.
- Two sessions with the same first text and the same text-only first answer are one conversation (documented, tested).
- `pygmy claude` does not forward SIGINT to the child (terminal process group handles it); SIGTERM and SIGHUP are forwarded.
- Store never shrinks; no size report or cap for long-lived chats.
- `packages/core/src/io/store.ts` still has pi-specific text ("/unii import-all").
- `prefixKb` not exposed (pi-only concept).
- In turn 1 the model cannot pin the user's message: it is stored only after the first answer exists, and the prompt does not say so (seen in every live run).
- With no docs map, `prompt.ts` lines 77, 79 and 81-84 still mention "the doc" / "the docs".
- Leaf summaries keep the agent label they were written with; changing `agentName` mid-chat mixes labels until they are rewritten.
- Summarizer flag is `--summarizer-model` (`--model` is claude's own); env stays `PYGMY_MODEL`.
- Window detection for 1M context (`context-1m` beta or `[1m]` in the model) not verified against how Claude Code signals it.
- Too-long regex in the retry chain not verified against real API wording.
- Retry chain: a 400 on the first attempt can cost up to 2 extra upstream calls until the per-repo switch.
- Start lock can have two holders, so two daemons can race for `daemon.sock`: CI on macOS (2026-11-27) failed `S-3: concurrent takers in separate processes` (`packages/daemon/test/startup.test.ts:173`) with `holder 10 overlapped`; the same code passed 5 other runs. Likely path in `takeStartLock` (`packages/daemon/src/startlock.ts:40`): when the holder releases between a waiter's failed `linkSync` and its `pidIn`, the read fails, `young` is false (file gone), so the waiter treats the lock as stale and renames whatever lock is at the path by then, a new holder's; if a third process links in before the waiter links it back, the link-back fails with EEXIST and the new holder loses its lock without knowing. Fix direction: when the lock is gone, retry the link at once instead of the stale path; compare the inode before and after the rename.
- pi adapter loads straight from the working tree (`adapters/pi/src` imports `../../../packages/core/src`, pi loads with `moduleCache: false`): any core edit changes a pi that loads the adapter from that working copy on its next session. Load it from a worktree of a tag.
- `adapters/pi/test/parity.test.ts:20,33,47` and `store-compat.test.ts:144,149` skip silently when pi-unii is missing; add a `PYGMY_REQUIRE_PARITY=1` mode that fails instead.
- After a wait, `planTurn` re-runs the early budget check with real leaf sizes (`session.ts:698`, `turn-plan.ts:122`): stricter than pi-unii, never looser. No test covers "early check fails only after the wait".
- `io/llm.ts` `LlmReply` lacks `errorMessage`/`stopReason`; `adapters/pi/src/llm.ts:25,30` casts with `as any`.
- Cross-chat recall (pi adapter): when this repo's chat is locked by another pi, `zoom` with `chat` = the own slug returns the inactive text, though the read-only reader could serve it.
- Cross-chat recall: every signature change re-reads and parses all day files of that chat (no incremental append); a zoom into a live 10 MB chat can parse main and tree on each call.
- Cross-chat recall: an absolute `chat` path runs read-only `git rev-parse` in that directory; a non-git path with a trailing `/` hashes to another slug and gives "no chat".
- Cross-chat recall: the top-lines result counts messages twice (`details.n` may differ from the text shown; only "top lines" is logged).
- Once per Claude Code session, turn 2's first call writes about 4.2-4.6k tokens to the cache: the deferred-tools notice that arrives during turn 1 is appended to the merged system message.

## 7. pi adapter (inherited from pi-unii)

- Off-guard: when unii is off (rpc mode, non-TUI), `pi -c` on a large session sent the raw transcript (1,434,524 > 1,000,000 tokens, `prompt is too long`). No guard built.
- Runs only in TUI mode, not in rpc mode.
- `limitCompaction` relies on pi passing the same `preparation` object, uncloned; recheck after pi updates.
- Loads with `-e` in pi 1.5.2 and 1.6.1 (`pi -p "reply ok"`, 2026-11-27).

## 8. Deferred

- Thinking traces: keep the last 1-2 turns as real assistant messages with signed thinking; everything older stays text tail and summaries. Costs tail space (thinking 2.1 MB vs text 0.8 MB in one session) and one small cache rewrite per turn. Trigger: lost thread after "continue" / "do it".
- Connecting pi to the daemon (shared chat with Claude Code): a few socket calls (`append`, `context`, `zoom`), no request parsing; adds a process and the daemon failure modes. Trigger: using pi and Claude Code in the same repo.
- Three.js viewer of the tree as a `pygmy viz` command.
- Node SEA build, Rust port (section 5).
- Codex adapter, OpenCode adapter, MCP adapter (section 4).
- `adapters/pi-durable` (`@earendil-works/pi-durable`, checked at 1.6.1, 2026-11-25). Hook mapping:

  | pygmy needs | pi | pi-durable 1.6.1 |
  |---|---|---|
  | Replace the context sent to the model | `context` event | `beforeRequest` (messages of one request) |
  | Cache marks on the provider body | `before_provider_request` | `beforeProviderRequest` |
  | Stop the harness's own compaction | cancel in `session_before_compact` | `beforeCompact` -> `{ kind: "decline" }`, or `configure({ compaction: { enabled: false } })` |
  | Raw history | session entries | `api.entries()` (compaction never changes it) |
  | View, pins, tail state | JSON files in the chat dir | typed documents, committed with the entries |
  | Leaf and merge jobs | in memory, rebuilt on open | durable tasks, resumed after a crash |

  Size: small, `planTurn`, budget and prompt are already pure in `packages/core`. Costs: API marked experimental ("changes without notice"), 7 breaking changes in 1.6.1 alone, storage written by a newer Harness not readable by an older one; needs an exact version pin and a re-test per bump. SDK only, no TUI. pi 1.6.1 does not depend on it (only `pi-ai`, `pi-agent-core`). Trigger: pi itself moves onto pi-durable (then `adapters/pi` moves anyway), or someone building on pi-durable asks.
- pi-durable as the daemon's store: not planned. It has no cross-process locking ("one process writes a storage at a time"), so `start.lock`, socket checks and per-chat locks stay; its JSONL/SQLite format would end store compatibility with pi-unii and `adapters/pi`; a crash today only loses pending leaves, rebuilt from the verbatim log on open.
- pygmy as a standalone agent harness (on pi-durable): full control of context, durability and tools in one program. Costs: weeks of work (TUI, provider login, permission prompts, MCP, subagents); competes with pi and Claude Code instead of plugging into them. Trigger: long unattended agent runs where losing a turn to a crash costs real work.
