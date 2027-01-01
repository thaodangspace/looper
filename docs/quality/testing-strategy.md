# Offline validation

Run from this repository with Node 24 and pnpm 10:

```sh
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm check
```

The runtime does not need pnpm. Development uses TypeScript strict checking and `node --test`. The [controller suite](../../tests/skill.test.ts) calls the real script in disposable Git worktrees with synthetic identities and an isolated HOME. Test plan parsing and fenced examples, scoped edits, failure feedback, separate verifier evidence, stale tickets and trees, clean commits across restarts, lost receipts, ignored files and bounded retry replay. Check actual Git files, index and history, not just success messages. No test may require a provider, user account, persistent service, installed skill or remote write.

## Authoring and execution compatibility

After changing templates or the parser, run this additional offline smoke check from the skill root. It checks the structure of the shipped template, not approval or semantic completeness:

```sh
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { phases } from './scripts/plan/index.ts';
const draft = readFileSync('templates/impl.md', 'utf8');
assert.throws(() => phases(draft), /inactive plan/);
const ready = draft.replace('status: draft', 'status: ready');
assert.deepEqual(phases(ready).map(p => p.number), [1, 2]);
assert.throws(() => phases(ready.replace('### Verification', '### Notes')), /Verification/);
assert.doesNotMatch(ready, /Locked at/i);
JS
```

For D58, a local offline exercise with Node 24.22.1 and pnpm 10.33.2 passed typechecking and the five controller tests. A separate disposable Git fixture used a copied skill and external documents derived from both templates. `init` rejected a draft and a missing verification heading, paired the ready plan with its spec, and `next` rejected spec drift. Two synthetic passing reviews left the index unstaged at `seal`. Two local fixture commits were reconciled through `next` and `record`, with unchanged documents. Pi 1.12.0's offline skill loader discovered `looper` without diagnostics. These are not live agent or human approval tests.

With separate authorization, validate in **each** harness: stop after research, spec and plan requests; reject an unapproved transition in `build`; request a correction before staging in interactive mode; verify a fresh worker and verifier; resume without assuming consent; check continuous execution stops on a missing gate; reconcile a revision without replaying completed work. Use disposable repositories and a trusted, independent skill copy. No live result is claimed here.

## Provisional evidence for the skill pivot

On the uncommitted conversion from `001c218`, Node 24.22.1 and pnpm 10.33.2 passed strict typechecking and five offline tests in a disposable copy after a frozen offline install. A separate discovery-only probe with Pi 1.12.0 in a disposable home, no extensions, tools, credentials or model prompt, listed `skill:looper` for the explicitly supplied `SKILL.md`. This checked registration, not a real task. No Claude Code session was tested.

Native tool availability, permission dialogs, whether an agent performed all checks and live completion behavior require separate manual validation in each supported harness. Passing the offline suite does not prove those claims. Historical service evidence is not transferable.
