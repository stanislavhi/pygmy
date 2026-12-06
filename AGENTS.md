# Agent instructions

## Project knowledge (Mina)
This project keeps its knowledge in `mina/`, maintained by the Mina method in `.agents/MINA.md`. Read `.agents/MINA.md` and follow it for every task: open `mina/mina-map.md` first, read the files whose "read when" matches the task before editing, and update Mina when the user confirms work or a decision.

## Project rules
- Rules for changes and tests: `CONTRIBUTING.md`; patterns and antipatterns: `mina/practices.md`.
- Real model calls (`npm run live-check`, `pygmy claude`, `claude -p`) only on the user's go, each time.
- Pushes, tags, releases, GitHub settings and `npm publish` only on the user's go, each time.
