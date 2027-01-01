---
title: Looper M1 first loop
milestone: M1
spec: 01_spec_first-loop.md
status: ready-after-M0
---
# M1 implementation plan

## Phase order

1. Domain and contract → 2. Admission ledger → 3. Worktree and checkpoint → 4. Child process → 5. Pi adapter → 6. Verification → 7. Loop integration and controls → 8. Evidence. [Specification](01_spec_first-loop.md).

## Cross-cutting rules

Require M0 evidence and a clean build. Use [AGENTS.md](../../AGENTS.md); each phase has a fresh child, independent verification and one scoped commit. `P` means `packages/`; brace lists expand to exact files. Also allow affected package barrels/manifests, dependency lock updates and root project references when necessary. Tests run from the repository root, offline unless explicitly approved. Use disposable Git projects, isolated homes and no external publication. No stable daemon modification. Keep prior gates green. Record exact interfaces, verification and carry-forward risks. Stop on mismatch with M0 exports before widening scope.

### M0 compatibility baseline

Use the [M0 evidence and drift report](../quality/m0-evidence.md#m1-reference-drift-report-read-only) and the actual M0 exports. Paths already present are **additive extensions**, not replacements: preserve configuration and installation identity, v1 status/subscription behavior, foreground launch, client reconnect, CLI exit codes, build and offline scripts. Keep the existing `resolveConfig` / `ConfigError` contract and configuration schema version 1 distinct from the SQLite schema version. Only adapt existing tests for the explicit compatibility changes below; retain their negative controls and assertions about prior behavior.

- Phase 1: export and test validated loop request/result DTOs separately from the active M0 frame unions. `server.ts` currently treats every post-hello command other than status as a subscription. Do not advertise or accept loop commands before handlers exist. Phase 7 owns wiring the DTOs into `P/protocol/src/{loops,messages}.ts`, capability negotiation, explicit dispatch and typed client/CLI calls together. Include `tests/unit/protocol.test.ts` and `tests/integration/daemon.test.ts` for protocol compatibility, malformed frames and unsupported-method rejection; run `pnpm exec vitest run tests/unit/protocol.test.ts tests/integration/daemon.test.ts tests/integration/cli.test.ts` in addition to the Phase 7 gate.
- Phases 2, 3 and 6: append consecutive `STORE_MIGRATIONS` entries starting at 2; never rewrite migration 1 or reset data. Include `P/daemon/src/storage/database.ts` for transaction-bound access to each phase's DAOs. Test upgrade from the preceding schema, rollback and preservation of M0 receipts, events and outbox in the owning phase's integration suite. Phase 7 may extend that same storage boundary and `P/daemon/src/storage/outbox.ts` for dispatch status and reconciliation only; uncertain work must not be retried blindly.

## Phase 1 — Contract and lifecycle

Locked at: f0d8b7404a54887e2b8d23e3945b81f241e3820f — 2026-12-31

Objective: define one logical goal run independent of storage. Depends on: M0. Read [states](../architecture/state-machines.md) and [domain](../architecture/domain-model.md).

Files: `P/core/src/{contract,lifecycle}.ts`, `P/protocol/src/{loops,messages}.ts`, `P/daemon/src/{preview,config}.ts`, `tests/unit/goal.test.ts`.

Steps:
1. Define `GoalContract`, immutable revision, required acceptance IDs, local policy, finite attempt limits, model selection, base SHA, confirmed content digest and desired versus observed state. `transitionGoal` emits facts/effect requests, not I/O.
2. Define validated preview/start, list/inspect/logs, pause/resume/stop DTOs including request keys, revision conflicts and emergency option. Support a plain goal or explicit YAML contract. Preview errors for unsupported policies, absent model, missing checks or review path, unresolved scope and invalid caps.
3. Reject stale confirmation and agent-authored goal changes. Simulate pause/stop races, duplicate completion, missing evidence and zero-attempt allowance. Preview is not execution.

Verification: `pnpm build && pnpm exec vitest run tests/unit/goal.test.ts` — unauthorized transitions and stale confirmation fail. Deliver contract schema and pure reducer.

## Phase 2 — Reserve before dispatch

Locked at: 80b4d133d04981312317a85bc7f71424e9c6b65c — 2026-12-31

Objective: couple current ownership, limits and durable dispatch. Depends on: 1. Read [scheduling](../architecture/scheduling.md).

Files: `P/core/src/budget.ts`, `P/daemon/src/storage/{database,migrations,loops,ledger,leases}.ts`, `P/daemon/src/admission.ts`, `tests/integration/admission.test.ts`, `tests/simulation/budget.test.ts`. For M0 schema fixtures only: `tests/integration/{storage,daemon,cli}.test.ts`, `tests/{simulation,chaos}/foundation.test.ts`, `tests/support/simulation.ts`.

Steps:
1. Migrate loops, contracts, runs, tasks, attempts, leases, usage receipts and reservations. Extend `TransitionContext` with typed, synchronous, transaction-scoped domain operations; no raw database handle outside storage, escaped writes or second connection. In `Store.applyOnce(scope, key, payload, transition)` construct one goal run and one task. Persist profile snapshot, actor and base revision. Preserve receipt-first replay, payload conflicts and atomic rollback across domain writes, events, outbox and receipt.
2. Implement `reserveAttempt` checking expected revision, desired state, epoch, one-writer slot, finite iteration limits and configured global/lifetime caps in the same transaction as outbox dispatch. Reserve reviewer capacity by sequential release/reacquire, not bypass. Handle unpriced costs conservatively.
3. Add `settleUsage` keyed by provider attempt; reconcile late usage without applying stale worker decisions. Race final slot and final money cap, duplicate charge and missing receipt. No blind release of uncertain usage.

4. Use `STORE_SCHEMA_VERSION` for current-store health/status assertions and the next unsupported version for newer-store probes. Keep explicitly historical fixtures pinned to their migration prefix or derive synthetic migration numbers and fault barriers from the latest version together. Preserve real kill, rollback, replay and history checks; do not change config version or unrelated wire fixtures. Additional regression gate after build: `pnpm exec vitest run tests/integration/storage.test.ts tests/integration/daemon.test.ts tests/integration/cli.test.ts tests/simulation/foundation.test.ts tests/chaos/foundation.test.ts`.

Verification: `pnpm build && pnpm exec vitest run tests/integration/admission.test.ts tests/simulation/budget.test.ts` — F08; one winner, no duplicate charges. Deliver admission and receipts APIs.

## Phase 3 — Isolated work and checkpoints

Locked at: 7fc05a3e1058dad22cf79c0fca4de61e5ec18daa — 2026-12-31

Objective: preserve the primary checkout and partial progress. Depends on: 2. Read [Git lifecycle](../architecture/git-lifecycle.md) and [persistence](../architecture/persistence.md).

Files: `P/daemon/src/git/{command,workspace,snapshot}.ts`, `P/daemon/src/{checkpoint,storage/migrations,storage/operations,redaction}.ts`, `tests/support/repo.ts`, `tests/integration/workspace.test.ts`, `tests/chaos/checkpoint.test.ts`.

Steps:
1. Run Git with argv and explicit cwd. Validate repository and selected commit, report excluded dirty files, create unique owned worktree and journal pending setup before execution. Use a stable project identity and collision-resistant paths. Never inherit a user's GIT_DIR, index override or working-tree override. No shell interpolation or primary checkout mutation. Introduce redaction before persisting any command output.
2. Add `writeCheckpoint` and `readCheckpoint` with file manifest, digest, bounded handoff, HEAD, index, changed files, untracked evidence and pending effects. Stage and register per persistence contract. Preserve uncaptured files in place; block unsafe restore.
3. Simulate interrupted creation, path collision, symlinks, rename-before-commit crash and missing registered content. Compare original HEAD, index, tracked and untracked bytes. No cleanup of potentially valuable changes.

Verification: `pnpm build && pnpm exec vitest run tests/integration/workspace.test.ts tests/chaos/checkpoint.test.ts` — F06 and primary checkout intact. Deliver Git fixture and checkpoint references.

## Phase 4 — Fenced process boundary

Locked at: 2d797026cf3083bf72de4db01d619ae0cab63917 — 2026-12-31

Objective: manage a scripted worker independently of Pi. Depends on: 3. Read [worker](../architecture/worker-runtime.md) and [protocol](../architecture/protocol.md).

Files: `P/protocol/src/worker.ts`, `P/daemon/src/{workers,deadlines}.ts`, `P/worker/src/{main,runtime}.ts`, `scripts/manifest.mjs`, `P/cli/src/daemon.ts`, `tests/integration/cli.test.ts`, `tests/support/scripted-worker.ts`, `tests/chaos/worker.test.ts`.

Steps:
1. Define `WorkerAdapter` and v1 messages for ready, assign, usage, observations, heartbeat, handoff, abort and settlement. Require assignment and epoch, direction checks and deduplication. Child has no direct DB connection.
2. Extend the v1 CLI build manifest producer, strict CLI reader and exact-shape tests together. Keep `entries.cli` and `entries.daemon`; add `entries.worker` with name `@looper/worker`, matching workspace version and path `../../worker/dist/main.js` relative to the manifest. Preserve M0 foreground/status launch with a valid two-entry manifest, but require the validated worker entry before fork. Reject unknown, mismatched, redirected or unsafe entries; validate at the daemon launch boundary even without a CLI. No source imports or fallback executable. Cover legacy launch, missing worker on dispatch and tamper failures. Additional regression gate after build: `pnpm exec vitest run tests/integration/cli.test.ts`.
   Implement `forkWorker`, deadlines independent of child heartbeat, cooperative handoff then hard abort, owned descendant containment and cleanup on IPC loss. Test-only script adapter must not depend on production secret flags.
3. Inject missing heartbeat, stuck tool, duplicate settlement, delayed stale completion, daemon exit and PID reuse uncertainty. Require confirmed exit or fenced quarantine before the next writer.

Verification: `pnpm build && pnpm exec vitest run tests/chaos/worker.test.ts` — F05 including real child termination and no surviving owned fixture processes. Deliver lifecycle events and scripted adapter.

## Phase 5 — Fresh Pi SDK adapter

Locked at: d45a32b7a660cb5d43cee399ce113af594668c66 — 2026-12-31

Objective: run one bounded session in a child. Depends on: 4. Read the installed Pi SDK, extension and relevant session docs and full matching SDK examples before implementation; verify the selected release's exported API. Read [memory](../architecture/memory.md).

Files: `P/worker/src/{main,pi-adapter,resources}.ts`, `P/core/src/context.ts`, `P/daemon/src/{context,redaction}.ts`, `tests/unit/context.test.ts`, `tests/integration/pi-adapter.test.ts`.

Steps:
1. Pin the compatible Pi SDK version and document any departure from the design reference. Build `assembleContext` for mandatory contract, instructions, task and bounded handoff; reserve output and tools. Explicit refusal if mandatory content cannot fit.
2. Create a fresh in-memory Pi session with selected provider/resources and explicit worktree cwd. Subscribe before prompt, distinguish low-level end from settled after retries, report usage and redacted observations, dispose on every exit. Constrain calls and deadlines; no implicit recursive extensions or interactive auth prompts.
3. Use an offline provider fixture exercising Pi events. Test unrelated history of 10,000 entries, retry/compaction, overflow, cancellation and output size caps. No hidden reasoning capture or secret persistence.

Verification: `pnpm build && pnpm exec vitest run tests/unit/context.test.ts tests/integration/pi-adapter.test.ts` — F07; bounded input independent of historical length. Deliver worker adapter and redaction boundary.

## Phase 6 — Evidence and commit

Locked at: 9ca2d481a44f55ec0cfbb2bdc061bf29feb3f5af — 2026-12-31

Objective: bind success to reviewed changes. Depends on: 5. Read [engine](../architecture/execution-engine.md).

Files: `P/core/src/verification.ts`, `P/daemon/src/{verify,git/commit,storage/migrations,storage/evidence}.ts`, `tests/integration/verification.test.ts`. For migration compatibility only, pin the v2 → v3 fixture in `tests/integration/workspace.test.ts` to the first three migrations and assert version 3 on that store, not on the latest global version. Verify the v3 → v4 upgrade separately in `verification.test.ts`. Additional regression gate after build: `pnpm exec vitest run tests/integration/workspace.test.ts tests/integration/admission.test.ts tests/unit/boundaries.test.ts`.

Steps:
1. Add `evaluateEvidence` keyed to candidate tree, contract, obligations and check inputs. Execute configured checks with bounded argv capture and deadlines. Missing binary, timeout, empty evidence and rejected criteria fail closed.
2. Dispatch a fresh reviewer through normal admission; pass contract, diff and evidence, not worker transcript. Validate response against current revision and detect tree changes during checks/review. Do not count the worker's claim as a pass.
3. Journal `commitVerifiedTree` on the owned local branch, compare committed tree and parent to evidence. Skip empty changes. Record local-only result; uncertain interruption blocks for reconciliation. No push.

Verification: `pnpm build && pnpm exec vitest run tests/integration/verification.test.ts` — changed, unchanged, missing reviewer, stale, failing and timeout cases give correct results. Deliver independent gate and commit interface.

## Phase 7 — End-to-end controls

Locked at: 7dbe11abb3d26511bc502c9dfef34cd1b0fe0fc9 — 2026-12-31

Objective: join the loop and CLI. Depends on: 6. Read [interaction](../architecture/interaction.md).

Files: `P/daemon/src/{main,server,runner,controls,preview,admission,storage/loops}.ts`, `P/client/src/client.ts`, `P/cli/src/{main,loops}.ts`, `tests/integration/first-loop.test.ts`, `tests/chaos/controls.test.ts`. Also apply the M0 compatibility baseline above. Export the existing private `resolveTarget` from `P/cli/src/daemon.ts` for shared installation checks rather than duplicating them. Extend `P/daemon/src/storage/leases.ts` for transactional revocation only: M0–M1 storage has a revoked state but its existing helper only releases.

Steps:
1. Wire preview → confirmed start → reservation → worktree → attempt → checkpoint → verification → result. Bind preview to committed base, configuration and a manifest of excluded dirty paths. Reject a changed base or exclusion manifest until re-confirmed. A dirty checkout with explicit acceptance of its exclusions is valid; no uncommitted inputs are copied. Reuse command receipts. Continue from proven safe handoffs only; blocked on uncertain ownership or effects. Ensure no spin when exhausted.
2. Expose the M1 control commands and JSON observations. Noninteractive calls without required consent fail immediately. `stop --emergency` revokes leases before interruption; cooperative pause and stop report pending versus effective state. On startup reconcile safe state or block.
3. Drive a two-attempt fixture through built clients. Disconnect, race pause and stop against settlement, restart and inspect state. Verify duplicate start IDs, unchanged user files and durable evidence.

Verification: `pnpm build && pnpm exec vitest run tests/integration/first-loop.test.ts tests/chaos/controls.test.ts` — A1.1–A1.4 and F09. Deliver a usable local-only loop.

## Phase 8 — Live gate and handoff

Locked at: 98dc09eea5f4bb0d878017ca3923d0a7c9ab9585 — 2026-12-31

Objective: distinguish actual provider results from fixtures. Depends on: 7. Read [testing](../quality/testing-strategy.md).

Files: `package.json`, `tests/e2e/first-loop.test.ts`, `tests/support/live.ts`, `docs/quality/m1-evidence.md`.

Steps:
1. Add `test:e2e` isolated from offline suites. Require `LOOPER_LIVE=1`, explicit provider/model and finite live caps; otherwise fail without a request. Use a small deterministic bug fixture and temporary worktree.
2. Assert final tree behavior, actual verification and usage, no publication and teardown. Keep the fixture remote-free with a private temporary HOME and explicit credentials only. Use the independent candidate procedure in the testing strategy to attribute final results to a commit. Redact evidence. Record pending live acceptance when not authorized, never a synthetic pass.
3. Report exact interfaces and known recovery limitations for M2. Do not start self-hosting.

Verification: `pnpm build && pnpm typecheck && pnpm test && pnpm test:simulation && pnpm test:integration && pnpm test:chaos` — green offline. Separately, only with configured consent and caps, `LOOPER_LIVE=1 pnpm test:e2e` proves A1.5. Missing authorization leaves the live gate open. Deliver M1 evidence.

## Approved M1 remediation — execution rules

The [review of `98dc09e`](../quality/m1-evidence.md#blocking-review-and-outstanding-regressions) blocks sign-off despite 215 passing offline tests. Remediate all nine findings in order R1 → R2 → R3 → R4 under the same specification, cross-cutting rules and phase contract. Do not rewrite the eight original locks. `P` still denotes `packages/`. Limit changes to the named files (including directly affected exports); preserve compatibility, negative controls and accounting. Each phase needs a failing regression or isolated reproduction, a positive control, independent verification and a scoped commit. Run only local synthetic fixtures in scrubbed environments. No external provider access, release, service, self-hosting or M2 work is authorized.

## Phase R1 — Bind effective provider selection

Locked at: f57bb493a22ff94a027a21051e9421b349bcc76f — 2027-01-01

Objective: prevent SDK catalog fallback or configuration drift from bypassing confirmation for either role (ONE1/3, A1.1). Read the pinned Pi 1.12.0 model configuration and runtime implementation, [worker runtime](../architecture/worker-runtime.md) and the review reproduction.

Files: `P/protocol/src/worker.ts`, `P/daemon/src/{runner,context,verify}.ts`, `P/worker/src/{resources,pi-adapter}.ts`, `tests/unit/protocol.test.ts`, `tests/integration/{pi-adapter,first-loop}.test.ts`. If needed, add a pure shared wire schema/helper `P/protocol/src/worker-binding.ts` and export through the protocol barrel.

1. Reject invalid or ambiguous catalogs and unsupported modalities. Require explicit resource selection and reject SDK load/composition errors even when a built-in model exists. Resolve failures before any prompt, provider request, tool or retry. Never disclose raw SDK errors, secrets or configuration in diagnostics.
2. Carry a strict non-secret binding from the existing confirmed configuration to the actual writer and reviewer forks. Verify the loaded profile and effective provider/model, endpoint, API, pricing, model flags and limits against that authorization in the worker. Prevent post-preflight drift; do not accept a new digest derived only from changed files. Keep the SDK worker-only, protocol independent and M0 wire behavior intact. Compatible low-level fixtures must not authorize fallback.
3. Prove the bad sibling / built-in ID case without any possible external request. Include absent/invalid catalog, mismatched binding/changed settings and successful explicit loopback controls for both roles. Keep budget and settlement behavior intact.

Verification: `pnpm build && pnpm exec vitest run tests/unit/protocol.test.ts tests/unit/boundaries.test.ts tests/integration/pi-adapter.test.ts tests/integration/first-loop.test.ts tests/integration/verification.test.ts`.

## Phase R2 — Enforce CLI authorization and protect durable inputs

Locked at: 589d442d65138bff211db46868167b203331d9d8 — 2027-01-01

Objective: reject conflicting start inputs and prevent source and key leaks (ONE1/6, I04/13). Read [interaction](../architecture/interaction.md) and [persistence](../architecture/persistence.md).

Files: `P/cli/src/loops.ts`, `P/daemon/src/{controls,server,runner,admission,redaction,storage/database,storage/receipts}.ts`, `tests/integration/{cli,first-loop,daemon,storage}.test.ts`, `tests/chaos/controls.test.ts`.

1. Reject `--contract` mixed with inline goal, checks, review, policy, model or limits before reading/sending a request, even with `--yes`. Preserve legitimate command options and plain starts.
2. Do not persist raw start source (including YAML comments) as a receipt payload. Use safe exact request identity, protect mutation keys across start and controls and prevent secret-bearing correlations in receipts, metadata, logs, errors and subscriptions. Preserve exact receipt-first replay/conflict before mutable preflight, including compatible prior receipts, with no duplicate effects. Do not rewrite migrations or silently discard legacy data.
3. Exercise opaque configured and recognizable canaries, stored SQLite/WAL bytes, event delivery and CLI rejection/positive controls. Explicitly report historical exposure limits.

Verification: `pnpm build && pnpm exec vitest run tests/integration/cli.test.ts tests/integration/first-loop.test.ts tests/integration/daemon.test.ts tests/integration/storage.test.ts tests/chaos/controls.test.ts`.

## Phase R3 — Contain tools and bound verification teardown

Locked at: 6ea82138fe24d55242a41898bc9f57007975e57f — 2027-01-01

Objective: prevent orphan writers, unsafe signaling and retry on unproven check containment (ONE3/4, I03/05/07). Read [worker runtime](../architecture/worker-runtime.md) and [invariants](../quality/invariants.md).

Files: `P/daemon/src/{verify,workers,runner,controls}.ts`, `P/worker/src/{resources,pi-adapter}.ts`, `tests/integration/{verification,pi-adapter,first-loop}.test.ts`, `tests/chaos/{worker,controls}.test.ts`, `docs/architecture/worker-runtime.md`.

1. Refuse the SDK's detached Bash tool in M1 until its descendants can be independently contained. Fail explicitly in daemon and worker; never silently alter the requested profile. Update the adapter's former Bash-positive fixture to use a supported explicit tool and add direct refusal coverage without losing the ambient-discovery and reviewer negatives. Document the restriction; trusted checks are not a sandbox.
2. Bound check lifetime and pipe drain independently of leader exit. Never signal by unverified group ID. Verify exit/ownership, durably block and quarantine ambiguous containment rather than retrying or resuming unsafely. Handle short-lived successful commands and missing executables without assuming an unknown group is gone.
3. Test inherited pipes after leader exit, missing ownership, safe timeouts, escalation, teardown, no new writer on uncertainty and normal success. Use bounded disposable descendants, not real services.

Verification: `pnpm build && pnpm exec vitest run tests/integration/verification.test.ts tests/integration/pi-adapter.test.ts tests/integration/first-loop.test.ts tests/chaos/worker.test.ts tests/chaos/controls.test.ts`.

## Phase R4 — Bind checks to deliverable content and redact their output

Locked at: 714426b8305c76b6f40ca05fdb1cb03b249d5c4a — 2027-01-01

Objective: prevent false verification from intermediate mutations, ignored inputs or moved HEAD, and exclude literal credentials from evidence (ONE2/5/6, I02/09/13). Read [Git lifecycle](../architecture/git-lifecycle.md) and [testing](../quality/testing-strategy.md).

Files: `P/daemon/src/{verify,runner,redaction,git/commit,git/command,git/snapshot,storage/evidence}.ts`, optional new `P/daemon/src/git/verification-tree.ts`, `tests/integration/{verification,workspace,first-loop}.test.ts`, `tests/chaos/controls.test.ts`.

1. Bind each targeted and full check to the exact candidate, not a batch. Verify the deliverable without worker-created ignored inputs (isolated materialization or equivalent fail-closed proof); guard candidate identity before and after each command. Preserve user and recovery data, check containment and mutation race tests. Reject modify/test/restore and ignored-only false passes.
2. Require the authorized base HEAD and owned branch prior to verification and initial daemon commit; never label a worker-created commit unchanged. Preserve exact daemon CAS replay, journal reconciliation and post-commit checks. Test changed and unchanged controls.
3. Redact configured opaque secrets as well as patterns before truncation, exposure or storage of both streams. Test split/chunk and truncation boundaries, evidence and persisted bytes. Do not add credentials to wire data or durable requests.

Verification: `pnpm build && pnpm exec vitest run tests/integration/verification.test.ts tests/integration/workspace.test.ts tests/integration/first-loop.test.ts tests/chaos/controls.test.ts`.

## Remediation exit

After R4, independently repeat the [clean candidate procedure](../quality/testing-strategy.md#candidate-identity-and-isolation) with offline frozen install, build, typecheck, unit, simulation, integration, chaos and isolated missing-consent refusal. Obtain independent read-only security review of the entire M1 change and all nine regressions. Record candidate, locks, measured evidence, review disposition and remaining limitations in a subsequent documentation-only commit. A1.5 still requires separate explicit approval.

Exit recorded 2027-01-01: qualified candidate `47e03d92df3c44b824353126498bff5a313379d0` passed the clean detached offline qualification (248 tests, 0 skipped), negative consent refusal and independent read-only security review (all nine findings closed, no new critical/high; both post-review Medium findings fixed in `47e03d9` and confirmed closed by focused re-review). Evidence, locks and remaining limitations are in [m1-evidence.md](../quality/m1-evidence.md). A1.5 remains pending and unauthorized.
