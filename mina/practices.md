# Practices

## Patterns

- Tests first; the suite makes no model calls. Real calls (`npm run live-check`, `pygmy claude`, `claude -p`) only on the user's go, each time.
- No npm dependencies. pi's packages are `peerDependencies` of `adapters/pi` only.
- New engine logic is a pure function in `packages/core/src/` called by both shells; the turn is built only by `planTurn` (`packages/core/src/turn-plan.ts:72`).
- Rendered text is a compatibility surface: kind labels, tags (`<chat>`, `<pinned>`, `<recent>`), the `now:` line and the prompt are pinned by hashes in `packages/core/test/prompt.test.ts`; a change breaks existing chats' prompt cache and is a **Changed** entry in `CHANGELOG.md`.
- A daemon protocol change updates `docs/protocol.md`; an incompatible one raises `PROTOCOL` (`packages/daemon/src/protocol.ts:1`).
- Settings from a repository's `.pygmy.json` are untrusted: a new key is repo-settable only if it is a size within a cap (`REPO_CAPS`, `packages/core/src/settings.ts:76`).
- Every pygmy failure fails open: the client gets a valid request, and the reason goes to `proxy.log` without request content or headers.
- Cache stability first: a block before the last cache mark changes only on a tail jump, a view merge or a profile change.
- Comments only for a reason the code cannot show (an invariant, a workaround, why a check is skipped).
- Every user-visible change gets a line under `## [Unreleased]` in `CHANGELOG.md`.
- Docs hold facts, status, costs and triggers; recommendations stay in chat.
- Commit messages: one line, imperative, no ticket key, no body, no co-authored-by. Pushes, tags, releases and `npm publish` need the user's go each time.
- Agent work: a fresh implementer per milestone with a short brief, one review per milestone; start a fresh implementer after about 3 resumes.

## Antipatterns

- Don't run TypeScript with `NODE_OPTIONS` set: use `env -u NODE_OPTIONS` (`npm test` does it).
- Don't load another extension that registers the same tools as `adapters/pi` in one pi.
- Don't point pi's `settings.json` at a working copy: pi loads extensions from source on every session, so a core edit changes that pi on its next session. Use a worktree of a tag.
- Don't start pi or `/reload` while a loaded extension is being edited (a half-written file gave `ParseError` once).
- Don't commit request recordings (`PYGMY_PROXY_RECORD`), chat stores or `assets/pygmy-marmoset-photo.png`. Redact a recording before it becomes a fixture.
- Don't name a pygmy flag `--model`: it is claude's own; the summarizer flag is `--summarizer-model`.
- Don't let a profile or repo file raise the window: only a flag or env may raise it, at most 1,000,000 (`effectiveWindow`, `packages/core/src/settings.ts:228`).
- Don't rename the stored kind `pygmy`: only the rendered label follows `agentName`; a rename strands every existing chat's assistant messages.
- Don't name another project (an earlier extension, a third-party tool) in code, tests or docs: pygmy is standalone; credit for the idea is the one gist link in README and `docs/prompt.md`.
- Don't name the author's own tools (worktree managers, search CLIs, work systems) in code, prompt, tests or docs: pygmy is a standalone tool. Personal tooling is a setting (`historySearch`, `PYGMY_HISTORY_SEARCH`); tests use neutral values (`notes search "{q}" --json`).
- Don't ship a `.ts` entry point through npm: Node refuses type stripping under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), so a `bin` pointing at `cli.ts` fails after `npm i -g`.

Open defects are listed in `docs/roadmap.md` section 6, not here.
