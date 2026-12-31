# M1 first loop evidence

Status: **M1 sign-off blocked by security review.** Candidate
`98dc09eea5f4bb0d878017ca3923d0a7c9ab9585` passed the existing offline suites
on 2026-12-31, but an independent offline probe confirmed that the effective
model endpoint can differ from the confirmed endpoint. **Do not use real
credentials or run live acceptance on this candidate.** A1.5 is pending, not
authorized or run. Level 0 only; self-hosting NOT EVALUATED. The review
findings below take precedence over the provisional test coverage tables.

No live provider, model account, real credential, user Pi home, external
network, service installation, remote publication, self-hosting or soak was
used. Offline fixtures use disposable homes, local Git repositories and
synthetic loopback HTTP servers only.

## Clean candidate results

The Pi plan-runner parent verified the exact SHA above in an independent
`git clone --no-local --no-checkout` detached at that commit, with origin
removed, no alternates, no initial `node_modules` or `dist`, and empty Git
status before and after. Neither the source tree nor the pending Phase 8 lock
was a test input. The verifier used `env -i`, disposable HOME, TMPDIR, Looper
home and Pi directories, disabled global/system Git configuration and package
lifecycle scripts, and the local offline pnpm store. Environment as listed
below; Git 2.54.0 (Apple Git-157). Timings are `/usr/bin/time -p` wall seconds,
13:22:15–13:23:48 UTC. The seed list below applies to this rerun.

| Command | Wall | Result |
|---|---:|---|
| `pnpm install --frozen-lockfile --offline --ignore-scripts` | 1.18 s | 168 reused, 0 downloaded |
| `pnpm build` | 14.84 s | Clean build and manifest |
| `pnpm typecheck` | 14.47 s | Strict checks passed |
| `pnpm test` | 0.81 s | 56 passed, 5 files |
| `pnpm test:simulation` | 0.67 s | 11 passed, 2 files |
| `pnpm test:integration` | 36.13 s | 115 passed, 8 files |
| `pnpm test:chaos` | 24.11 s | 33 passed, 4 files |

All seven commands exited 0; **215 offline tests passed, 0 skipped**. As in
M0, pnpm warned it could not link `looper` before `packages/cli/dist/main.js`
existed. The parent verified the executable and all eight package entries and
declarations after building. In a separate empty environment `env -u
LOOPER_LIVE pnpm test:e2e` exited 1: five synthetic guards passed and the live
case refused with `LIVE_CONSENT_REQUIRED`. This is not live evidence. A separate
provisional oracle rehearsal used three synthetic loopback requests only.

SHA-256: `pnpm-lock.yaml`
`12287664ffd53327ba74b20784596cb84f3c08a2d4f6b2d08ab18c5be7f50c76`;
`packages/cli/dist/build-manifest.json`
`3907f07d1622453b147a1272146d973067b5e72f15b7ba43c583c6db8b0714e9`.
Temporary external logs in `/private/tmp/lm1.gnwFNX/`:
`qualification.log` `9156e345f16624b137d08d6c2a4c1c9938db859ae3d05010b5b0765f79686dee`,
`negative.log` `46a56ed3e0a85714773d755aa84a361bb6046a4cb340e9f81a495fc2344f4811`,
`model-resolution.log` `b4c61c628c0e0ffa7cd549618b72dbfcc30f664199e20b2b5dbeae6322296615`.

## Blocking review and outstanding regressions

An independent read-only reviewer inspected candidate source, tests and the
pinned Pi SDK for the change from `079bf1d` to `98dc09e`. The reviewer had
read/search access, not a direct Git diff or test execution. The parent checked
the relevant paths and ran the first reproduction in the detached clone. The
other findings are inspection results, not claims of executed reproductions.

| Severity | Open finding | Required regression before sign-off |
|---|---|---|
| Critical | `daemon/src/runner.ts`, `worker/src/pi-adapter.ts`: Pi can fall back to a built-in endpoint on catalog error. | Reject SDK errors and any mismatch with the authorized model, endpoint, API, limits or pricing before a request. |
| High | `cli/src/loops.ts`: inline model, budget and other constraints can be silently discarded with `--contract`. | Reject mixed sources before confirmation or dispatch. |
| High | `daemon/src/verify.ts`: checks share a mutable worktree and identity is compared only after a batch. | A sequence that modifies, tests and restores a file must not certify the original. |
| High | `daemon/src/git/{snapshot,commit}.ts`: ignored files can make checks pass but be absent from the deliverable. | Verify the exact deliverable without extra ignored inputs. |
| High | `daemon/src/verify.ts`, `runner.ts`: inherited pipes can outlive a check leader; fallback signaling lacks group proof and uncertain timeouts can retry. | Bound drain and settlement, require proven ownership, quarantine uncertainty. |
| High | `worker/src/pi-adapter.ts`: SDK Bash starts a separate detached process group. | Supervise the actual Bash group through worker death or refuse Bash until contained. |
| High | `daemon/src/controls.ts`, `storage/database.ts`: raw YAML comments and sensitive mutation keys can persist in receipts or event correlations. | Test SQLite, WAL and subscriptions for canaries while preserving exact replay and conflict handling. |
| High | `daemon/src/verify.ts`: captured check output uses pattern redaction without the configured literal secrets. | Check both streams for opaque credentials before persistence, including truncation boundaries. |
| Medium | `daemon/src/git/commit.ts`: worker-created commits can move HEAD beyond the base and be reported as unchanged. | Reject unauthorized HEAD movement or verify and report the entire base-to-result change. |

**Parent reproduction (offline model resolution only):** with a synthetic key,
`refreshOnCreate: false`, `allowModelNetwork: false` and network calls disabled,
a valid `openai/gpt-4o` entry resolved to the configured `http://127.0.0.1:1/v1`.
Adding a second model with invalid input modality passed daemon resource
validation and worker pricing checks, but `runtime.getError()` became truthy and
`runtime.getModel()` returned `https://api.openai.com/v1`. The adapter did not
check that error before using the model. No prompt or provider request was
sent. This demonstrates endpoint selection, not transmission of credentials.

## Provisional candidate identity

- Base SHA: `7dbe11abb3d26511bc502c9dfef34cd1b0fe0fc9`
- Provisional changed-path digest (implementation, tests and root manifest,
  excluding this evidence file and the parent's untouched plan lock):
  `sha256:e8ede45046f9afd5443671ea474eb357f2b580485654db96a4e842b9bf67bf3c`
- Digest algorithm: sort the paths below; for each path update SHA-256 with
  `<path>\0<sha256(file bytes)>\n`; take the final hex digest. This file is not
  in its own digest.
- Changed Phase 8 paths:
  - `package.json` (added only `test:e2e`; offline scripts unchanged)
  - `tests/e2e/first-loop.test.ts` (opt-in live gate and synthetic guard tests)
  - `tests/support/live.ts` (consent/config guard, approved profiles, isolated
    resource writer, candidate identity validation and sanitization)
  - `docs/quality/m1-evidence.md` (this file, outside the digest)

These provisional checks predate the clean candidate results above. The parent
included the Phase 7 lock in the Phase 8 commit; the full five-path digest was
`sha256:7a2773c8a7e2b6782fbf22f694cc5e44a3093861528fc7b15855d2a9165b6668`.

## Measured environment

Measured on 2026-12-31 from the repository root with
`export PATH="/opt/homebrew/opt/node@24/bin:$PATH"`:

| Component | Actual value |
|---|---|
| OS | macOS 27.0.1 (build 26A434), Darwin 27.0.0 arm64, Apple M4 Pro |
| Node | v24.22.1 (Node 24 LTS baseline) |
| pnpm | 10.33.2 (`packageManager` pin `pnpm@10.33.2`) |
| TypeScript | 6.0.3 |
| `@types/node` | 24.19.5 |
| Vitest | 4.1.12 |
| `zod` | 4.6.7 |
| `yaml` | 2.9.1 |
| Pi SDK | `@earendil-works/pi-coding-agent` 1.12.0 in `@looper/worker` only |
| `node:sqlite` SQLite | 3.54.1 |
| Workspace version | `0.0.0` across all eight private `@looper/*` packages |
| Store schema | `STORE_SCHEMA_VERSION = 4` (config schema remains version 1) |

## Public interfaces and commands

Existing M0 paths and contracts were extended additively; M0 v1 status,
subscription, foreground launch, client reconnect and exit codes remain.
Offline verification scripts are still `test`, `test:simulation`,
`test:integration` and `test:chaos`; `test:e2e` is isolated at
`vitest run --dir tests/e2e` and is not part of any offline script.

- **CLI (`@looper/cli`)**: `looper start <goal> [--contract <file>] [--yes]
  [--json]`, `list [--limit <n>]`, `inspect <loopId>`, `logs <loopId> [--cursor
  <n>] [--limit <n>]`, `pause|resume <loopId> [--revision <n>]`, `stop <loopId>
  [--revision <n>] [--emergency]`, each with `--instance stable|dev|test` and
  `--home <path>`. Plain starts accept explicit `--acceptance <id=text>`,
  `--check <id=json-argv>`, `--model <provider>/<model>`, `--limits <json>`,
  `--review independent`, `--policy local`; nothing is defaulted.
  Noninteractive `start` requires `--yes`/`confirm: true` and a previewed
  content/configuration digest. Exit codes remain `0/2/10/11/12/13/14`.
- **Client (`@looper/client`)**: `previewLoop`, `startLoop` (with `confirm: true`
  and optional mutation `key`), `listLoops`, `inspectLoop`, `readLoopLogs`,
  `pauseLoop`, `resumeLoop`, `stopLoop` on `LooperClient`; loop commands open
  an opted-in connection and use `loop` capability hello. `ClientError` and
  `LooperClient` interfaces are additive to M0.
- **Protocol (`@looper/protocol`)**: loop methods `loop.preview`, `loop.start`,
  `loop.list`, `loop.inspect`, `loop.logs`, `loop.pause`, `loop.resume`,
  `loop.stop`; strict schemas and active codecs `encodeActiveFrame`,
  `decodeActiveFrame`, `ActiveFrameReader`; `LOOP_HELLO_OPT_IN = "loop"` is
  accepted only when explicitly listed in hello `capabilities`, while default
  hello still advertises only `daemon.status` and `events.subscribe`.
  `loopPreviewResult` carries `contentDigest`, optional additive `configDigest`,
  `confirmationRequired: true`, `executionStarted: false`; start requires
  both digests. `loopInspectResult` includes `workspace`, `commit`, `usage`,
  `latestEvidence`, bounded `pendingEffects` (max 64) and
  `pendingEffectsTruncated`. Worker messages remain protocol v1.
- **Core (`@looper/core`)**: `createGoalContract`, `amendGoalContract`,
  `ContractError`, `initialGoalState`, `transitionGoal` (`GoalState`, facts,
  effects, rejection reasons); `createBudgetAmounts`, `addBudgetAmounts`,
  `normalizeBudgetCaps`, `normalizeAdmissionCaps`, `checkBudgetFit`,
  `resolveCostReservation`, `adjustOutstanding`; `assembleContext` and bounded
  context types; `evaluateEvidence`, `parseReviewerResponse`,
  `checkInputDigest`, `verificationInputDigest`, `candidateSnapshotDigest`.
- **Preview/controls (`@looper/daemon`)**: `previewGoal`, `confirmGoalStart`,
  `toContractView`, `previewLoopCommand`, `startLoopCommand`, `listLoopCommand`,
  `inspectLoopCommand`, `readLoopLogsCommand`, `controlLoopCommand`,
  `controlLoopCommandWithOutcome`, `assertLoopResumeBinding`, `LoopControlError`.
  Preview binds project root, base SHA, exclusions, contract, model and
  configuration digest. The config binding includes daemon config digest plus
  `workerConfigDigest` over resources/model/endpoint/pricing and is checked
  before writer and reviewer dispatch and before commit/completion; drift is
  `STALE_CONFIRMATION`.
- **Runner/worker resources (`@looper/daemon`)**: `createLoopRunner`,
  `loadLoopWorkerResources`, `computeLoopConfigBinding`,
  `assertLoopConfigBinding`, `parseLoopBinding`, `loopBindingMetadataKey`,
  `redactWithWorkerSecrets`, `LoopModelError`, `LoopBindingError`,
  `LoopSecretError`. Dedicated resource files are exactly
  `<home>/worker/.looper/worker/resources.json`, `auth.json` (private 0600
  `api_key` map only) and `models.json` (strict explicit provider/model schema,
  explicit `baseUrl`, `api`, model `contextWindow`, `maxTokens` and cost rates;
  no interpolation, headers, compatibility overrides or per-model endpoints).
  Worker tools default in tests to `read`/`edit`; reviewer tools are read-only;
  unknown/unpriced models fail closed. A Pi SDK session is created fresh per
  attempt in the worktree; SDK 1.12.0 is worker-only.
- **Storage (`@looper/daemon`)**: schema 4 with append-only migrations
  `initial-storage-schema` (1), `goal-runs-admission-ledger` (2),
  `workspaces-checkpoints` (3), `verification-evidence-commits` (4). Added
  store readers/operations include `getLedgerTotals`, `listReservations`,
  `listUsageReceipts`, `listAttempts`, `listWorkspacesForLoopAfter`,
  `getLatestWorkspaceForLoop`, `getActiveCheckpoint`, `listEvidence`,
  `listCommitOperations`, `getLatestWorkerAttempt` and typed transaction
  operations for starts, reservations, settlements, leases, checkpoints,
  workspace transitions, evidence, commit journal and completion.
- **Git/verification (`@looper/daemon`)**: `readWorkspaceFacts`,
  `ensureWorkspace`, `reconcileWorkspace`, `captureWorkspaceSnapshot`,
  `writeCheckpoint`, `readCheckpoint`, `readActiveCheckpoint`,
  `assertCheckpointRestorable`, `verifyCandidate`, `runForkedReviewer`,
  `executeVerificationCheck`, `captureCandidateState`, `commitVerifiedTree`,
  `recheckVerifiedCommit`; safe Git argv/env helpers preserve the primary
  checkout, exclude dirty paths and never push.

## Live E2E opt-in gate

`pnpm test:e2e` runs the opt-in live suite. It is **not authorized or run** in
this phase and no provider proof is claimed. The gate parses and validates all
non-secret inputs before reading the dedicated credential, and fails closed
without setup or network when consent or required inputs are absent.

Required environment (no defaults; no ambient provider variables/profiles are
read; unknown `LOOPER_LIVE_*` variables are rejected):

- `LOOPER_LIVE`: must be exactly `1`.
- `LOOPER_LIVE_ACCOUNT`: explicit named non-production test account/project
  label, `^[A-Za-z0-9][A-Za-z0-9._:-]{2,63}$`; `prod`/`production` segments are
  rejected.
- `LOOPER_LIVE_PROVIDER`: fixed approved profile only: `openai` →
  `https://api.openai.com/v1` with `openai-completions`, or `anthropic` →
  `https://api.anthropic.com` with `anthropic-messages`. No URL/header/compat/
  override input is accepted.
- `LOOPER_LIVE_MODEL`: bounded model token
  `^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$`, explicit provider/model.
- `LOOPER_LIVE_API_KEY`: dedicated explicit test-account API key, 8–8192
  characters, no control characters, leading `!` or surrounding whitespace.
  Only this variable is read (after all non-secret checks); it is written only
  to the private `auth.json` and is never passed in argv/env to the daemon,
  client or worker, never hashed into wire fields, and never logged. Parsing
  fails closed if the raw key, its JSON-escaped form or its SHA-256 hex digest
  appears in any public metadata field (account, provider profile, model,
  candidate SHA, caps, model limits or pricing).
- `LOOPER_LIVE_CANDIDATE_SHA`: full lowercase 40/64-hex commit SHA. The gate
  requires a clean detached Git checkout at that SHA, verifies package
  identities and the built daemon/CLI/worker entries and build manifest, and
  rechecks before dispatch.
- `LOOPER_LIVE_MAX_ATTEMPTS`: integer `2..4` (contract attempts include worker
  and reviewer; use at least 3 for one retry plus reviewer).
- `LOOPER_LIVE_MAX_ITERATIONS`: integer `4..16`.
- `LOOPER_LIVE_MAX_TOOL_CALLS`: integer `4..32`.
- `LOOPER_LIVE_MAX_DURATION_MS`: integer `15000..300000`.
- `LOOPER_LIVE_MAX_COST_MICROS`: integer `100000..5000000` ($0.10–$5.00).
- `LOOPER_LIVE_CONTEXT_WINDOW`: integer `8000..1000000`.
- `LOOPER_LIVE_MAX_OUTPUT_TOKENS`: integer `64..4096`.
- `LOOPER_LIVE_PRICE_INPUT_MICROS_PER_MILLION_TOKENS` and
  `LOOPER_LIVE_PRICE_OUTPUT_MICROS_PER_MILLION_TOKENS`: integer
  `1..100000000`.
- `LOOPER_LIVE_PRICE_CACHE_READ_MICROS_PER_MILLION_TOKENS` and
  `LOOPER_LIVE_PRICE_CACHE_WRITE_MICROS_PER_MILLION_TOKENS`: integer
  `0..100000000`.

All numeric fields are strictly parsed canonical non-negative base-10 integer
strings (`0` or no leading zeros; no signs, whitespace, decimals or exponents).
Example shape (placeholders only; never commit real values):

```sh
export PATH="/opt/homebrew/opt/node@24/bin:$PATH"
LOOPER_LIVE=1 \
LOOPER_LIVE_ACCOUNT='test-looper-e2e' \
LOOPER_LIVE_PROVIDER='openai' \
LOOPER_LIVE_MODEL='<approved-model-id>' \
LOOPER_LIVE_API_KEY='<dedicated-test-account-key>' \
LOOPER_LIVE_CANDIDATE_SHA='<full-clean-candidate-sha>' \
LOOPER_LIVE_MAX_ATTEMPTS=3 \
LOOPER_LIVE_MAX_ITERATIONS=8 \
LOOPER_LIVE_MAX_TOOL_CALLS=12 \
LOOPER_LIVE_MAX_DURATION_MS=120000 \
LOOPER_LIVE_MAX_COST_MICROS=1000000 \
LOOPER_LIVE_CONTEXT_WINDOW=16000 \
LOOPER_LIVE_MAX_OUTPUT_TOKENS=256 \
LOOPER_LIVE_PRICE_INPUT_MICROS_PER_MILLION_TOKENS=3000000 \
LOOPER_LIVE_PRICE_OUTPUT_MICROS_PER_MILLION_TOKENS=15000000 \
LOOPER_LIVE_PRICE_CACHE_READ_MICROS_PER_MILLION_TOKENS=300000 \
LOOPER_LIVE_PRICE_CACHE_WRITE_MICROS_PER_MILLION_TOKENS=3750000 \
pnpm test:e2e
```

Do not run on `98dc09e`. For a remediated candidate, require explicit
authorization, a disposable clean detached clone, passing offline gates,
the negative consent check and a fresh security review. The live fixture
creates a disposable private Looper home with a short socket, explicit
worker resources under `<home>/worker/.looper/worker`, an isolated temporary
Git project with no remotes, committed `value.txt` (`broken\n`), dirty staged
`README.md`, unstaged `guide.txt` and untracked `scratch.txt`, and a no-shell
argv check using an inline Node script. It asserts the initial check fails,
previews/confirms with both digests, rechecks candidate identity before
dispatch, waits under an explicit deadline, and verifies the committed tree,
parent, local branch, file set and exact blob bytes with an independent oracle
(not model prose or repo-modifiable tests). The hardened oracle requires the
sole branch reference `refs/heads/looper/<workspaceId>`, exactly one commit
whose single parent is the confirmed base, exact `100644` blob modes in both
`ls-tree` and raw diff, unchanged base blob identities for untouched files,
and exact committed value bytes. It derives the bound writer and reviewer
attempts from evidence/review, requires both reservations settled and priced,
each bound attempt to have exact charged receipts with exactly one final
receipt carrying `decisionApplied`, actual iterations/cost (and writer tool
calls), all loop receipts exact/charged, and ledger totals equal to charged
receipt sums and within explicit caps. It also checks stored evidence/checks/
acceptance/review, commit operation, all outbox/lease/checkpoint unresolved
effect absence, and unchanged primary branch/index/tracked/untracked bytes.

Teardown launches the daemon as an owned detached `ChildProcess` with a
scrubbed environment, captures production process-group ownership via
`captureOwnedProcessGroup`, records dedicated descendant group ownership while
the daemon is alive, and stops the daemon with owned `ChildProcess` signals,
production `inspectOwnedProcessGroup`/`terminateOwnedProcessGroup`
escalation, and proof of child exit. It never signals a numeric PID obtained
from a `ps` snapshot; unproven enumeration, ownership, exit or leftover state
fails the gate instead. The dedicated credential file is removed immediately
after daemon stop before scanning the entire private home (including the
`worker` directory) for raw/escaped key or key-digest material, and the final
serialized evidence line is bounded, single-line and checked against all
credential forms before printing. Only that minimal sanitized line is emitted
on success; teardown removes credential/private home/repository on every path.
The trust boundary is **not a sandbox**: an authorized real model provider
call and the operator-approved profile/caps apply; all offline tests remain
synthetic loopback only. Exact provider endpoint/model compatibility and
reviewer strict JSON behavior remain unproven until an authorized live run.

## Provisional verification results

All six offline commands in the verification chain exited 0 from the
repository root:

```sh
pnpm build && pnpm typecheck && pnpm test && pnpm test:simulation && pnpm test:integration && pnpm test:chaos
```

Wall times are `/usr/bin/time -p real` measurements on this provisional tree;
Vitest durations are reported durations. Counts are actual passed tests; no
mandatory test was skipped (the Vitest reporter fails empty files and skipped
tests).

| Command | Result | Tests / files | Wall | Vitest duration |
|---|---|---|---:|---:|
| `pnpm build` | pass | 8 packages + build manifest | 0.25 s (incremental) | n/a |
| `pnpm typecheck` | pass | `tsc -b --force` | 14.68 s | n/a |
| `pnpm test` | pass | 56 tests / 5 files (protocol 11, context 8, config 8, goal 21, boundaries 8) | 0.71 s | 425 ms |
| `pnpm test:simulation` | pass | 11 tests / 2 files (foundation 8, budget 3) | 0.67 s | 386 ms |
| `pnpm test:integration` | pass | 115 tests / 8 files (storage 9, admission 15, pi-adapter 15, daemon 13, cli 17, workspace 11, first-loop 12, verification 23) | 36.78 s | 36.46 s |
| `pnpm test:chaos` | pass | 33 tests / 4 files (foundation 5, checkpoint 2, worker 13, controls 13) | 24.41 s | 24.12 s |

Total offline tests passed: 215; skipped: 0. Files: 19. The M0 baseline
sequence in [m0-evidence.md](m0-evidence.md) remains the prior evidence; M1
adds the goal/context/verification, admission, workspace/checkpoint, worker,
Pi adapter, first-loop and controls suites above.

### Missing-consent negative proof (not a live pass)

Run in an empty isolated environment (`env -i` with only temporary `HOME`,
`TMPDIR` and explicit Node/pnpm `PATH`, no `LOOPER_LIVE`):

```sh
env -u LOOPER_LIVE pnpm test:e2e
```

It exited 1 with 5 synthetic guard tests passed (including secret/hash
metadata-collision and escaped-output negatives) and the single live test
failed before provider request, setup or credential access with:

`LIVE_CONSENT_REQUIRED: LOOPER_LIVE is missing; explicit live consent is required`

No external effects or provider calls occurred. The live gate remains open;
`test:e2e` is deliberately not green when consent is absent.

### Fence and hygiene checks

- `git diff --check` passed (exit 0).
- Package ownership greps found Pi SDK references only in
  `packages/worker/package.json`, `packages/worker/src/pi-adapter.ts` and
  `packages/worker/src/resources.ts`; `node:sqlite` references only in
  `packages/daemon/src` (storage/owner). `tests/unit/boundaries.test.ts`
  contains the worker-only positive SDK control and negative daemon-SDK /
  client-SQLite fences.

## Seeds and deterministic inputs

M1 seeded ID sources used explicit seeds: admission integration seeds
`1, 3, 7, 11, 13, 17, 19, 23, 24, 25, 26, 29, 37, 41, 42, 43, 44, 99`
(same-value replay uses regenerated IDs); workspace integration seed `11`;
simulation budget equality/negative/oracle seeds `31, 32, 41`. Existing M0
foundation seeds `1, 2, 5, 6, 7, 8, 9, 10, 11` remain in the offline suite.
First-loop integration and controls chaos use fixed fixtures, virtual/explicit
clocks (`2026-03-01T00:00:00.000Z` in budget simulation; fixed 2026 dates in
admission/checkpoint/controls fixtures), barriers and scripted/fake provider
responses; no ambient randomness, sleeps-as-assertions or network are used in
the offline suites. Live E2E has no PRNG; its times/usage are real measured
provider values and are only recorded on an authorized run.

## Acceptance evidence map (provisional)

| ID | Offline evidence (green on provisional tree) | Status / limitation |
|---|---|---|
| ONE1 | `tests/unit/goal.test.ts` (contract/preview/confirm/stale negatives); `tests/integration/first-loop.test.ts` A1.1 preview/CLI/receipt/config-binding cases; `tests/integration/daemon.test.ts` loop method opt-in/unsupported rejections; `tests/unit/protocol.test.ts` | Green offline. Live model not run. |
| ONE2 | `tests/integration/workspace.test.ts` dirty exclusions, owned worktree, poisoned Git env/hooks, checkpoint content; `tests/chaos/checkpoint.test.ts` interruption/removal; `tests/integration/first-loop.test.ts` A1.1/A1.2 preserve primary checkout and handoff; `tests/chaos/controls.test.ts` checkpoint drift preserves bytes | Green offline. |
| ONE3 | `tests/integration/pi-adapter.test.ts` fresh bounded session, explicit resources, ambient discovery ignored, 10k history, retries/compaction/cancellation, caps/pricing/cost, reviewer read-only; `tests/chaos/worker.test.ts` process containment, deadlines, heartbeat/malformed/stale framing; `tests/chaos/controls.test.ts` F05 stuck worker | Green offline fixture. Real SDK/provider live unproven. |
| ONE4 | `tests/unit/goal.test.ts` lifecycle/pause/stop guards; `tests/integration/admission.test.ts` reservation/settlement/uncertainty; `tests/simulation/budget.test.ts` F08 durability/invariants; `tests/integration/first-loop.test.ts` attempt ceiling/handoff; `tests/chaos/controls.test.ts` startup recovery blocks interrupted work | Green offline. M2 reconciliation of interrupted work remains blocked/pending. |
| ONE5 | `tests/integration/verification.test.ts` evidence/check/reviewer/commit/unchanged/stale/tamper/migration cases; `tests/integration/first-loop.test.ts` A1.3/A1.4 missing reviewer, failed checks, empty-change skip, secret redaction, config binding; `tests/chaos/controls.test.ts` F09 checks/review races | Green offline. Live A1.5 pending. |
| ONE6 | `tests/integration/cli.test.ts` loop CLI/status/compat/exit codes; `tests/integration/first-loop.test.ts` cross-process start/inspect/list/logs/redaction/disconnect; `tests/chaos/controls.test.ts` pause/resume/stop/emergency/startup/recovery/page truncation/resume receipts | Green offline. No PR/extension/TUI/service install. |
| A1.1 | `tests/integration/first-loop.test.ts` (preview binds base/exclusions/policy, stale/invalid starts rejected, duplicate/dedup/conflict replay, config drift both preview and reviewer, secret canary rejection, legacy redaction, model overrides/headers/endpoints rejected/ bound); `tests/integration/daemon.test.ts` active loop frames/opt-in; `tests/chaos/controls.test.ts` rejected admission/preview no side effect | Green offline. |
| A1.2 | `tests/integration/first-loop.test.ts` two-attempt fixture and 10,000 unrelated events bounded handoff; `tests/integration/pi-adapter.test.ts` 10k history; `tests/chaos/worker.test.ts`/`tests/chaos/controls.test.ts` fenced child/restart | Green with scripted fixtures. Real model A1.5 pending. |
| A1.3 | `tests/integration/first-loop.test.ts` exhausted checks/missing reviewer never success, legal/blocked stop; `tests/integration/verification.test.ts` missing/failing/stale/tampered/unknown review and commit races; `tests/chaos/controls.test.ts` stuck worker, checkpoint tamper, stop during review | Green offline. |
| A1.4 | `tests/simulation/budget.test.ts` seeded F08 replay/duplicate/unpriced/stale usage/uncertainty; `tests/integration/admission.test.ts` final slot/money races/global caps/migration; `tests/integration/first-loop.test.ts` unchanged no empty commit; `tests/chaos/controls.test.ts` F05–F09 pause/resume/stop/restart | Green offline. F05–F09 pass; M2 real restart reconciliation not claimed. |
| A1.5 | `tests/e2e/first-loop.test.ts`: strict opt-in gate and synthetic guard tests; negative missing-consent proof above | **PENDING live authorization; no provider request/model result/usage recorded. Not a pass.** |

## Failure-scenario coverage F05–F09

| ID | Provisional evidence |
|---|---|
| F01–F04 | M0 evidence retained; M1 regression cases in `tests/integration/daemon.test.ts`, `tests/integration/storage.test.ts`, `tests/simulation/foundation.test.ts`, `tests/chaos/foundation.test.ts`. |
| F05 | `tests/chaos/worker.test.ts` real child deadline/heartbeat/malformed/IPC loss/descendant cleanup; `tests/chaos/controls.test.ts` `F05: a stuck worker times out, retains uncertainty, blocks and never retries automatically`; `tests/integration/first-loop.test.ts` resource/check interference blocks, no overlapping writer. |
| F06 | `tests/chaos/checkpoint.test.ts` kill after manifest rename before DB commit preserves previous checkpoint and work; interrupted workspace creation reconciles; `tests/integration/workspace.test.ts` missing committed content/unsafe restore blocks; `tests/chaos/controls.test.ts` `F06/F09: paused resume blocks on worktree-only checkpoint drift and preserves bytes`. |
| F07 | `tests/unit/context.test.ts` mandatory context, bounded handoff, 10,000 history, overflow refusal; `tests/integration/pi-adapter.test.ts` compaction/overflow/retry/prompt budget/tool output caps; `tests/integration/first-loop.test.ts` 10k events bounded prompt; `tests/chaos/controls.test.ts` recovery within bounded events. |
| F08 | `tests/simulation/budget.test.ts` seeded F08 replay, invariant oracle and negative controls; `tests/integration/admission.test.ts` global/lifetime/contract caps, same-loop final money race, independent slot races, reviewer/worker attempt ceiling, unpriced/missing receipts, duplicate/stale usage; `tests/integration/first-loop.test.ts` config/pricing drift. |
| F09 | `tests/chaos/controls.test.ts` cooperative pause during tool/checkpoint/resume after restart, emergency stop revokes lease before interrupt/outranks pause, stop during review never commits, post-review check race blocks commit and preserves bytes, startup recovery blocks unsafe resume, pagination/truncation, resume config binding gate; `tests/integration/first-loop.test.ts` disconnect does not stop, queue/receipt races. |

## Limitations and pending coverage

- **A1.5 live acceptance**: not authorized, not run, no provider proof. Only
  the strict gate and synthetic guard tests were executed; the negative
  missing-consent path is proven. Live success requires explicit env consent,
  operator-approved profile/model/pricing/context/caps, real usage/evidence,
  clean detached candidate and independent review; it may fail on provider
  availability, pricing/token usage, model formatting of reviewer JSON,
  timeout or cap exhaustion. No automatic retry/fallback or purchased service
  is implied.
- **Clean candidate**: the existing offline gates do not cover all the review
  findings. Fixes require new tests, an independent review and a fresh clean
  candidate run; these results do not qualify a later implementation.
- **Recovery**: M1 startup marks interrupted work blocked and offers no M2
  restart reconciliation; pause/stop are cooperative except emergency lease
  revocation; uncertain effects/usage/outbox entries stay uncertain and are
  never blindly retried. No automatic recovery of interrupted creation/commit
  beyond M1 safe checks, no shared-prefix/global budget renewal, no scheduled
  wakeups, no M2 plan import/diagnosis/escalation.
- **Scope**: local-only Git policy, one task/goal run, no PR/delivery,
  no `gh` or remote publication, no Pi extension/TUI implementation (empty
  package boundaries), no service installation/login/background scheduler, no
  retrieval/M3, no soak/24-hour evidence, no self-hosting evaluation.
- **Platform**: measured only on macOS 27.0.1 arm64 with Node 24.22.1/SQLite
  3.54.1. Linux/other Node 24 patches/Windows (no Unix-socket claim) are
  unproven; live teardown reads the process table only for ownership capture
  and uses production verified-group containment, failing closed on unproven
  exit/leftovers and never signalling unverified numeric PIDs.
- **Live provider/profile boundary**: only the two fixed HTTPS profiles above
  are accepted by the gate; arbitrary endpoints, headers, interpolation,
  redirects/OAuth, provider env keys and ambient Pi config are not supported.
  Worker/reviewer usage accounting requires explicit pricing and does not
  guess unknown costs. Live test is not a sandbox and relies on disposable
  paths, scrubbed child env and private dedicated resources.
- **Interface drift noted read-only**: top-level `looper --help` still labels
  itself "M0 foundation" even though loop subcommands exist (documentation/
  help text follow-up only); parent plan/roadmap untouched. M2 plan should
  explicitly cover reconciliation, schema-5 migration, binding for new config,
  reviewer attempt budget semantics (`maxAttempts` shared by worker+reviewer)
  and an opt-in provider-profile policy.

## M2 handoff

M1 implementation phases are committed, but acceptance is blocked. Resolve
the review findings and requalify before proceeding. For eventual M2 work:

- Treat startup-blocked interrupted loops and uncertain outbox/usage/commit
  states as explicit M2 reconciliation inputs; define transition/evidence UI
  and never silently retry uncertain effects.
- Append schema migration version 5+ (never edit migrations 1–4); extend stored
  read models/DAOs transactionally and preserve M0–M1 receipts/events/outbox.
- Preserve explicit config binding (`preview.configDigest` includes worker
  config + daemon config), dirty-path/base/SHA binding, price/usage caps, and
  independent reviewer cost accounting (contract `maxAttempts` counts both
  roles).
- Keep live A1.5 open until an authorized clean candidate run records real
  provider evidence; do not infer promotion or self-hosting level from offline
  suites. M2 earliest self-hosting evaluation remains manual and unapproved.
- Suggested read-only next-plan/interface corrections: specify M2 recovery
  command/API and blocked-state resolution; clarify additive migration and
  versioned build-manifest/compatibility changes; document the live env
  contract/profile allowlist in the next plan rather than broadening provider
  URLs; update top-level CLI help text when next touching the CLI.

## Next gate

Keep A1.5 pending. After remediation, repeat the clean-candidate sequence and
negative refusal above, then obtain a new independent security review. Live
acceptance still requires separate authorization for a specific candidate,
test account, provider, model, prices and caps. No promotion or self-hosting.
