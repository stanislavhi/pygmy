# Settings and prompt

Related: [engine.md](engine.md), [../daemon/protocol.md](../daemon/protocol.md). User-facing reference: `README.md` ("Profiles"), `docs/prompt.md`.

## Settings

Resolved key by key, highest first: flag of `pygmy claude` > env (`PYGMY_*`) > repo `.pygmy.json` > user `~/.pygmy/config.json` > built-in profile. The profile name is chosen the same way.

```mermaid
flowchart LR
  flag --> env --> repo[".pygmy.json (untrusted, capped)"] --> user["~/.pygmy/config.json"] --> builtin[BUILTIN_PROFILES]
```

| Item | Pointer |
| --- | --- |
| Keys | `SETTING_KEYS` `packages/core/src/settings.ts:3` |
| Built-in profiles `default`, `lean`, `deep` | `BUILTIN_PROFILES` `packages/core/src/settings.ts:36` |
| Repo caps | `REPO_CAPS` `packages/core/src/settings.ts:76` (tail 1024, step 256, viewLow 256, viewHigh 512, turn 768 KB) |
| Parse a config file | `parseConfig` `packages/core/src/settings.ts:103` |
| Resolve layers | `resolveSettings` `packages/core/src/settings.ts:161` |
| Window | `windowFor` `:222`, `mayRaiseWindow` `:227`, `effectiveWindow` `:228`; `MAX_WINDOW_TOKENS` 1,000,000 |
| Read files (I/O) | `readConfig` `packages/core/src/io/config.ts:13` |
| Status text | `settingsText` `packages/daemon/src/settings-text.ts:5` |

Invariants:
- A repo file may only select a profile and set the five size keys within caps. `model`, `concurrency`, `agentName`, `historySearch`, `windowTokens` in a repo file are ignored and logged as `ignored-repo-setting` (`historySearch` is a command the model is told to run).
- A repo `.pygmy.json` that is a symlink, resolves outside the repo, or is over 64 KB is refused; errors never repeat its content.
- Validation errors name the file and the key; `pygmy claude` stops before claude starts.
- Settings are one frozen object inside; a change applies to the next turn.

## Prompt

`promptFor({ agentName, docs, historySearch, crossChat })` (`packages/core/src/prompt.ts:15`) builds the system prompt; the summarizer gets the same prompt plus `leafTask` (`:152`), `mergeTask` (`:162`), `tooLong` (`:175`).

- `agentName` (default `Pygmy`) replaces the name; the rendered assistant label is its lowercase. Stored kind stays `unii`.
- The docs sentence is present only when `<repo>/mina/mina-map.md` exists (`DOCS_MAP_PATH`, `packages/core/src/docs.ts:4`; cap 16 KB). This repository's own `mina/` therefore turns it on for pygmy's chat about itself.
- The history-search line is present only when `historySearch` is set; `crossChat` (pi only) adds the `chats` wording.
- `PI_UNII_SETTINGS` (`packages/core/src/prompt.ts:151`) is pi-unii's prompt without a history-search command; pygmy ships no third-party tool name. With pi-unii's command as `historySearch` the text is pi-unii's byte for byte: the parity tests and the phase B gate read that command from pi-unii at run time. Hashes in `packages/core/test/prompt.test.ts` guard the rest.
