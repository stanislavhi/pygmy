# Build & test

No build step and no `npm install`: Node runs the TypeScript directly with `--experimental-strip-types`.

## Prerequisites

- Node 22.6 or newer; development version in `.nvmrc` (22.19.0).
- git; `jq` and a logged-in `claude` only for the live check.
- Always unset `NODE_OPTIONS` when running TypeScript by hand: flags in it change how Node runs `.ts` files.
- For the parity tests: pi-unii with cross-chat recall (163 tests) at `~/.pi/agent/packages/pi-unii`, or `PYGMY_PARITY_PI_UNII=<path>`. Without it they skip with a message.

## Commands

| What | Command |
| --- | --- |
| All tests | `npm test` |
| All tests with parity | `PYGMY_PARITY_PI_UNII=<pi-unii> npm test` (expect `# skipped 0`) |
| One file | `env -u NODE_OPTIONS node --experimental-strip-types --test packages/core/test/turn-plan.test.ts` |
| One test by name | add `--test-name-pattern="is pure"` to the line above |
| Phase B gate | `PYGMY_PARITY_PI_UNII=<pi-unii> npm run -s gate:phase-b` (pi-unii's suite on a copy whose `core/*.ts` re-export `packages/core`) |
| Live check (real model calls, costs money, only on the user's go) | `npm run live-check` (`KEEP=1` keeps its temp dir) |
| Run the CLI | `env -u NODE_OPTIONS node --no-warnings --experimental-strip-types packages/daemon/src/cli.ts <command>` |
| Claude Code through pygmy | `pygmy claude [pygmy flags] [claude args]` |

Counts on 2026-11-27 with parity: 466 tests pass, 0 skipped; gate 163 pass.

## Test strategy

- Unit and integration tests with `node:test`, next to each package: `packages/core/test`, `packages/daemon/test`, `adapters/pi/test`.
- No model calls: a fake summarizer, a fake HTTP upstream on 127.0.0.1, Unix sockets, temp directories; tests never touch `~/.pygmy` or the real `~/.pi/agent/unii`.
- Parity: `packages/daemon/test/parity*.test.ts` and `adapters/pi/test/parity.test.ts`, `store-compat.test.ts` compare with pi-unii read-only.
- Request-shape fixtures: `packages/daemon/test/fixtures/cc-<version>-recorded.jsonl`, one redacted recording per checked Claude Code release (procedure in `CONTRIBUTING.md`).
- The pi adapter is tested on a fake pi (`adapters/pi/test/rig.ts`) with stubs in `adapters/pi/test/stubs`.
- CI: `.github/workflows/test.yml`, `npm test` on Ubuntu and macOS (Node from `.nvmrc`) on every push and pull request, green on both since 2026-11-27; parity tests skip there (no pi-unii checkout).
- Tests first: see a new test fail for the expected reason, then make it pass.
