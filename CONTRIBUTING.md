# Contributing

## Requirements

- Node 22.6 or newer (`--experimental-strip-types`); the version used for development is in `.nvmrc`.
- git. `jq` for `scripts/live-check.sh`.
- No npm dependencies: there is nothing to install.

## Tests

```
npm test
```

- The script unsets `NODE_OPTIONS`, because flags in it change how Node runs TypeScript files.
- The suite makes no model calls. It uses temp directories, a fake summarizer, a fake HTTP upstream on 127.0.0.1 and Unix sockets, and leaves no processes behind.
- The parity tests compare pygmy with pi-unii and read pi-unii from `~/.pi/agent/packages/pi-unii`, or from the path in `PYGMY_PARITY_PI_UNII`. Without it they are skipped with a message, so check the `# skipped` count. The reference must include cross-chat recall (pi-unii with `boundary/reader.ts`, 163 tests); an older pi-unii fails 4 parity tests.
- `npm run -s gate:phase-b` runs pi-unii's own test suite on a temp copy whose `core/*.ts` re-export `packages/core`.

## Rules for changes

- Write the test first and see it fail for the reason you expect, then make it pass.
- Rendered text is a compatibility surface: kind labels, tags, the `now:` line and the prompt with `agentName: Unii` must stay byte-identical to pi-unii (the parity tests check this). A change there breaks existing chats' prompt cache and goes under **Changed** in `CHANGELOG.md`.
- A change to the daemon protocol updates `docs/protocol.md`; an incompatible one raises the protocol version that `GET /v1/hello` reports.
- Settings read from a repository's `.pygmy.json` are untrusted input: a new key is repo-settable only if it is a size within a cap.
- Comments only for a reason the code cannot show (an invariant, a workaround, why a check is skipped).
- Add an entry under `## [Unreleased]` in `CHANGELOG.md`.

## Claude Code request format

The proxy parses Claude Code's requests, and that format changes between releases. `packages/daemon/test/fixtures/` holds a recorded request per checked release, with tool schemas, text and personal values redacted. For a new release:

1. Record a session with `PYGMY_PROXY_RECORD=/tmp/rec.jsonl`.
2. Redact it the same way (no user names, home paths, account ids or conversation text) and add it as a fixture.
3. Delete the recording; it holds full request bodies.

## Live check

`scripts/live-check.sh` runs four short turns through the proxy with the account `claude` is logged in to. It makes real model calls and costs money. It prints, per rewritten request, the status, cache read, cache write and message counts, and fails if a request is not 200, the codeword is not recalled, or a token-shaped string is found in the store or the recording. Set `KEEP=1` to keep its temp directory.
