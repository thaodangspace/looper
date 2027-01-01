# Offline validation

Run from this repository with Node 24 and pnpm 10:

```sh
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm check
```

The runtime does not need pnpm. Development uses TypeScript strict checking and `node --test`. The [controller suite](../../tests/skill.test.ts) calls the real script in disposable Git worktrees with synthetic identities and an isolated HOME. Test plan parsing and fenced examples, scoped edits, failure feedback, separate verifier evidence, stale tickets and trees, clean commits across restarts, lost receipts, ignored files and bounded retry replay. Check actual Git files, index and history, not just success messages. No test may require a provider, user account, persistent service, installed skill or remote write.

## Adaptive protocol

`tests/adaptive.test.ts` exercises the opt-in runtime in disposable Git repositories: strict manifest rejection (missing, duplicate, malformed, unsupported, unknown references, last-phase suite/integrated-review), explicit-selection and legacy fallback rejection, atomic task batches and replacement closure, per-task/per-phase budgets with deterministic ledger replay, snapshot additions/deletions and drift with the real index untouched, holds with parent decisions and stale-resolution evidence, retry carry/invalidation with stale-claim fencing, and exact objective/check coverage with independence from every phase writer across two sealed phases. Regression cases additionally cover: exact-operation replay after a retry leaking no ticket/claim while a live-claim duplicate returns a bounded operation acknowledgement exposing checkpoint result/tree/changed; writer ops rejected (without appending) on wrong HEAD, staged or out-of-scope changes; carry-valid rejecting any changed path not declared by invalidated tasks and carry-none recovering a garbage-collected snapshot tree as a new inspected baseline; failed adaptive reviews invalidating all successes; pauses (including in `verify`) surviving retry and blocking approval/seal until a parent decision; one adaptation per finding observation; strict enum/null-body/duplicate-reference validation; retry recording the prior writer and consuming task-event/byte quota reflected in `status`; and pure replay rejecting mixed legacy/adaptive claim, review and retry events. Further regressions cover: retry never clearing a blocked task (direct invalidation, prerequisite closure and carry-`none` ready recovery) and a `repair` decision not clearing an open blocker (actor `parent` recorded); an open blocking finding gating claim/starts while the running task may still report and checkpoint; failed-review `ready` drift recovering only via inspected carry-`none` retry under the previous claim (rejecting out-of-scope, staged, no-drift, carry-`valid`, wrong-claim, first-claim and sealed-stage retries, preserving attempt/writers and `lastRejection`); and an exact duplicate FIRST checkpoint returning its original outcome after the same task restarted and succeeded. The first test demonstrates the riskiest assumption at the controller boundary: a checkpoint whose acknowledgement is lost is recovered by exact operation retry (or the claim task view) without duplicate effects or counter consumption. Pure reducer regressions also cover the reserved final task event and final 2048 bytes (ordinary operations, non-stop decisions and retries rejected without mutation while a `pause`/`propose-revision` stop fits at the hard caps) and clamped summary remainders for task events/bytes, findings and decisions. Native live checkpoint reporting per harness is not proven by these fixtures.

## Stable ids, amend, and extend (D60)

`tests/batch2.test.ts` exercises stable phase ids (`0, 1, 2, 2R, 3, 11, 11b` accepted in document order; duplicate case-insensitive, backward and title-less headings refused; gaps allowed), their appearance in `next`/`status`/receipts across real CLI processes, and number-only legacy replay through the pure reducer. `extend` coverage includes the ready-after-retry flow (earlier work kept, expanded claim succeeds, undeclared files still refused), working-stage extension, already-in-scope/duplicate/ignored/empty refusals, persistence in `status` after restart, refusal after `seal`, and adaptive refusal pointing to `amend`. `amend` coverage includes the read-only preview (new digest, changed/added phases), digest-mismatch refusal, unapproved edits stopping `next`, insertion of `2R` after completed phase 2 running before phase 3 with receipts preserved and ledger replay, completed-phase refusal naming the phase with the ledger untouched, current-phase amendment invalidating candidate/review while keeping the attempt count, refusal while `committing`, adaptive contract recalculation for pending manifests, and the pure adaptive current-manifest reset keeping attempts.

## Evidence/gate kinds, dependency handoffs, and larger handoffs (D61)

`tests/batch3.test.ts` exercises `Kind:`/`Depends on:` parsing (plain/list/bold/code forms, defaults, prose-compatible dependency lines, fenced examples ignored, invalid kind and duplicate fields, unknown/later/self/duplicate dependencies refused naming the phase) and the shipped templates. CLI fixtures cover: an evidence-first and evidence-last plan with a gate in the middle completing with no evidence/gate commits and an unbroken HEAD chain (evidence claim-with-no-files refusal, tree drift refused at submit/inspect/review, drift through `record`, seal refused for evidence); failed evidence reviews repairing within the four-claim budget then blocking; an 8 KiB handoff accepted and 8 KiB+1 refused with limit and size in the error and no ticket advance (review-field 2,000-byte limit separately); a gate returning `await-user` after repeated resumes and advancing only on an explicit approval record (missing approval, `approved:false` and plain denial text all refused with the ticket unchanged); dependency handoffs in `next` for a non-last phase alongside the last receipt; the 16 KiB total stopping inclusion with the omitted phase named and included handoffs byte-identical (never truncated); unknown/later dependencies refused at `init`; `amend` turning a pending change phase into an evidence phase (preview shows the kind); and `--adaptive` refusing evidence/gate kinds. Pure-replay cases cover old ledgers without kinds/dependencies, evidence/gate seal and record guards, gate approval enforced in the reducer and protocol event, amend kind-flip scope clearing with attempts kept, completed-phase immutability for kind edits, and declared-order handoff priority with named omission.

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
