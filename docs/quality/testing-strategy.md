# Offline validation

Run from this repository with Node 24 and pnpm 10:

```sh
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm check
```

The runtime does not need pnpm. Development uses TypeScript strict checking and `node --test`. The [controller suite](../../tests/skill.test.ts) calls the real script in disposable Git worktrees with synthetic identities and an isolated HOME. Test plan parsing and fenced examples, scoped edits, failure feedback, separate verifier evidence, stale tickets and trees, clean commits across restarts, lost receipts, ignored files and bounded retry replay. Check actual Git files, index and history, not just success messages. No test may require a provider, user account, persistent service, installed skill or remote write.

## Provisional evidence for the skill pivot

On the uncommitted conversion from `001c218`, Node 24.22.1 and pnpm 10.33.2 passed strict typechecking and five offline tests in a disposable copy after a frozen offline install. A separate discovery-only probe with Pi 1.12.0 in a disposable home, no extensions, tools, credentials or model prompt, listed `skill:looper` for the explicitly supplied `SKILL.md`. This checked registration, not a real task. No Claude Code session was tested.

Native tool availability, permission dialogs, whether an agent performed all checks and live completion behavior require separate manual validation in each supported harness. Passing the offline suite does not prove those claims. Historical service evidence is not transferable.
