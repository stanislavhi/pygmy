# Security

## What pygmy sees and stores

- The proxy receives every request Claude Code sends to the Anthropic API: the full message history and the authentication headers. Headers are kept in memory only, to forward the request and to run the summarizer; they are not written to the store or to logs.
- The daemon stores the chat in plaintext under `$PYGMY_HOME` (default `~/.pygmy`): every user message, model reply, tool call and tool result, and the summaries. The directory is 0700, the files 0600.
- The summarizer sends message text to the upstream model API.
- `PYGMY_PROXY_RECORD` writes full request bodies to the file it names. It is a debugging aid; delete the file after use.

## Threat model

In scope: other local users; processes that do not know the proxy's secret; web pages open in a browser on the same machine; the files of a cloned repository.

| Threat | Measure |
| --- | --- |
| A web page or a local process sends requests to the proxy | secret path prefix `/u/<32 hex>` per install; `Host` must be the proxy's own loopback address and port; any `Origin` header is refused; POST bodies must be JSON; otherwise 403 |
| A stale `daemon.json` or `proxy.json`, or another process on the proxy's port | the daemon listens only on a Unix socket in the 0700 home; the CLI checks the proxy (nonce, HMAC, pid) before it gives Claude Code a URL; a stale pid is detected by the socket and the process's command line |
| A cloned repository's `.pygmy.json` | only allowlisted keys (profile, tail, view and turn sizes) with caps; other keys are ignored and logged by name; symbolic links, a real path outside the repository and files over 64 KB are refused; error messages do not repeat the file's content |
| Secrets in chat history | identifiers extracted for summary lines drop token-shaped strings; the verbatim log keeps every message as it was sent |

Out of scope: root; processes of the same user that can read `$PYGMY_HOME` (they can read the proxy's secret and the daemon's token); the upstream API.

## Reporting a vulnerability

Report privately through GitHub: [Report a vulnerability](https://github.com/stanislavhi/pygmy/security/advisories/new) (repository Security tab, "Report a vulnerability"). Do not open a public issue for a vulnerability.

Include the pygmy version or commit, the client (Claude Code version, pi version), the steps to reproduce, and what an attacker gains. Do not include chat contents, request recordings or credentials.
