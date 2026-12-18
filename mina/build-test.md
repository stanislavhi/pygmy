# Build & test

No build step and no `npm install`: Node runs the TypeScript directly with `--experimental-strip-types`.

## Prerequisites

- Node 22.6 or newer; development version in `.nvmrc` (22.19.0).
- git; `jq` and a logged-in `claude` only for the live check.
- Always unset `NODE_OPTIONS` when running TypeScript by hand: flags in it change how Node runs `.ts` files.

## Commands

| What | Command |
| --- | --- |
| All tests | `npm test` |
| One file | `env -u NODE_OPTIONS node --experimental-strip-types --test packages/core/test/turn-plan.test.ts` |
| One test by name | add `--test-name-pattern="is pure"` to the line above |
| Live check (real model calls, costs money, only on the user's go) | `npm run live-check` (`KEEP=1` keeps its temp dir) |
| Run the CLI | `env -u NODE_OPTIONS node --no-warnings --experimental-strip-types packages/daemon/src/cli.ts <command>` |
| Claude Code through pygmy | `pygmy claude [pygmy flags] [claude args]` |

Count on 2026-12-18: 457 tests pass, 0 skipped.

## Test strategy

- Unit and integration tests with `node:test`, next to each package: `packages/core/test`, `packages/daemon/test`, `adapters/pi/test`.
- No model calls: a fake summarizer, a fake HTTP upstream on 127.0.0.1, Unix sockets, temp directories; tests never touch `~/.pygmy` or the real `~/.pi/agent/pygmy`.
- Request-shape fixtures: `packages/daemon/test/fixtures/cc-<version>-recorded.jsonl`, one redacted recording per checked Claude Code release (procedure in `CONTRIBUTING.md`).
- The pi adapter is tested on a fake pi (`adapters/pi/test/rig.ts`) with stubs in `adapters/pi/test/stubs`.
- CI: `.github/workflows/test.yml`, `npm test` on Ubuntu and macOS (Node from `.nvmrc`) on every push and pull request, green on both since 2026-11-27.
- Tests first: see a new test fail for the expected reason, then make it pass.
