# Adaptive execution inside a verified phase

**Implemented as opt-in protocol v1.** `L init --adaptive` requires one strict `looper-phase` manifest per phase and enables the task commands, checkpoint snapshots, decisions and objective-coverage review described below; see the operating contract in [workflow.md](../../references/workflow.md#adaptive-mode-protocol-v1). Legacy plans and runs keep the original event shapes, and a manifest-bearing plan without `--adaptive` (or an adaptive run with a missing/malformed/unsupported manifest) fails closed. Evidence and gate phase kinds (D61) are legacy-only: `--adaptive` and adaptive `amend` refuse them instead of treating them as task work. Live native checkpoint reporting in each harness remains a separate validation item; the offline CLI fixtures in `tests/adaptive.test.ts` demonstrate lost-acknowledgement recovery at the controller boundary.

## Decision to make

Keep the phase as the unit of authorization, verification and commit. Add a **task** as the unit of adaptation and recovery **inside** a phase. An attempt is one fresh writer's turn at the phase, not a new phase or one agent per task. The writer chooses the next useful action; a pure reducer decides whether the proposed transition is legal. The parent owns delegation, review, user decisions and Git.

```text
User approves goals, constraints, files and evidence
  Parent pins the plan and claims one phase
    One writer: observe → propose tasks → start one → act → checkpoint
                               ↑                             │
                               └──── adapt to findings ──────┘
    Parent collects the settled writer and submits one candidate
    Fresh verifier checks every objective against that candidate
      fail → bounded same-scope repair with a fresh writer
      pass → user review policy → seal → one commit → receipt
```

Do not add another agent loop, timer, provider, execution service or SDK. The native session drives progress. SQLite remembers decisions between invocations, not running processes. The design works with Pi or Claude Code and does not require Pi Durable.

## 1. Separate obligations from tactics

For a new adaptive run, embed a versioned, fenced `looper-phase` JSON block in each phase of the approved Markdown plan (phases carry stable ids such as `0` or `2R`; manifests bind by document position). The existing document digest pins it along with the prose and companion spec. Parse the block separately from the heading index. Require explicit adaptive selection, exactly one block per phase and no silent fallback if the format is absent, malformed, mixed or unsupported. Before dispatch, the parent must see the selected mode, protocol version and contract identity echoed by the controller. Older controllers ignore fenced blocks: accepting the Markdown alone does not establish compatibility.

Illustrative **non-final** phase:

```json
{
  "version": 1,
  "files": ["src/sync.ts", "tests/sync.test.ts"],
  "objectives": [
    {"id":"O1", "requirement":"FR1", "accept":"Replaying an accepted update creates no second record.", "checks":["C1","C2"]},
    {"id":"O2", "requirement":"FR2", "accept":"A distinct update is still applied.", "checks":["C3"]}
  ],
  "checks": [
    {"id":"C1", "kind":"test", "expect":"A replay leaves one record."},
    {"id":"C2", "kind":"negative", "expect":"The regression test detects the original duplicate."},
    {"id":"C3", "kind":"test", "expect":"Two different updates leave two records."}
  ],
  "limits": {"tasks":12, "starts":18, "adaptations":6}
}
```

The parent reviews the mapping to the spec, mandatory steps, exclusions, dependencies and trusted checks **before approval**. Bind mandatory methods and safety constraints to review criteria, not disposable task labels. Stop if prose and manifest disagree. A check ID is not a command. The harness resolves approved checks from trusted repository tooling. Neither the parser nor the reducer executes text.

Validate exact fields, bounded strings, unique IDs, literal paths, references and limits at `init`. Every objective needs at least one check; every required check must be accounted for. The last phase must include suite and integrated-review checks. Preserve existing limits of 256 paths and 32 checks per phase. Proposed cap: 16 objectives per phase. `claim` must match the canonical approved phase files exactly, including on repair. Keep phase order linear; only tasks form a graph.

## 2. Adaptive decomposition and dynamic creation

The implementer turns the current objectives into a small initial batch. It may add work as it learns. A task contains a stable phase-local ID, objective IDs, kind (`inspect`, `edit`, `test`), a short expected outcome, allowed write paths, prerequisites and an optional finding ID. No shell fragments, nested agent requests or model transcripts.

- Every task covers an existing objective. Only `edit` tasks have write paths, a nonempty subset of the phase files. Investigation may read relevant project context under the existing permissions. A task never grants network, installation or other external authority.
- Dependencies point to earlier tasks in the same phase only. Validate a batch in declaration order and accept it atomically. This makes cycles and forward references impossible. Derived readiness requires every prerequisite to have succeeded. Unrelated ready tasks can run in either order, **never concurrently**.
- The writer selects a ready task. The controller checks the active attempt, remaining budget and workspace identity before admitting the start. There is at most one running task. The writer may choose a different implementation technique but cannot drop a mandatory method or redefine success.
- To split or replace work, checkpoint the current task first. Append a replacement batch linked to the finding and supersede the affected pending or failed tasks and their unfinished dependents together. Replacement tasks must retain objective coverage. Reject dangling edges, references to superseded nodes and a graph that silently loses an obligation. Never rewrite a completed event.

```text
pending → running → succeeded
                  → failed → retry when eligible or supersede with replacement
                  → blocked → stop for a decision
pending → superseded
running → interrupted   (only after confirmed loss of the attempt)
blocked / interrupted → pending or superseded   (parent-approved repair only)
```

On a hold, checkpoint the blocker and return control to the parent; do not idle in a child. A fresh repair claim may resume the graph only after the hold is resolved and the writer has settled. An in-scope tactical choice needs no user prompt, but neither task selection nor a `continuous` policy settles a disputed requirement.

A task success means “writer reported progress”, **not** “objective verified”. To submit, require a settled writer, no unresolved tasks or blocking findings, at least one successful task for each objective and a nonempty candidate matching the final checkpoint. No task stages files, approves the phase or creates a Git commit.

## 3. Checkpoint protocol and recovery

### How the checkpoint reaches storage

The current harness may return only a final child report. Waiting for it would lose every intermediate checkpoint. Instead, give the active writer a narrow, explicit **task-reporting interface** to the same short-lived controller. This is not delegation to another agent. The writer calls it at task boundaries, never to mutate the phase lifecycle. If this interface is unavailable, stop before starting an adaptive attempt; do not simulate progress from a transcript.

| Actor | Proposed records | Authority |
|---|---|---|
| Parent | Phase claim, attempt settlement or invalidation, confirmed decision, submission, review, seal and receipt | Owns all lifecycle transitions and checks actual native child state. |
| Active writer | `tasks-added`, `task-started`, `task-checkpoint`, `finding-reported`, `tasks-replaced` | Only while `working`, for the current phase and claim. Cannot change the contract, clear a parent hold, approve evidence or grant another claim. |
| Independent verifier | Bounded criterion report to parent | No worktree or ledger mutations. Parent validates and submits it. |

Use one append-only event stream and the existing conditional append, not two competing ledgers. Bind each task mutation to run ID, phase, claim ID, operation ID and expected current ticket. A claim ID stays stable across task events; the ticket rotates on **every** append. The writer reads the current task view only for its own claim. The parent waits for settlement rather than advancing the ledger concurrently. Resolve an uncertain response by looking up the operation in the same attempt. An exact duplicate returns the recorded outcome without another effect; a changed payload or stale new operation fails. The parent rereads the latest ticket after settlement. `next` still returns `await-worker` to another parent, never permission to dispatch a task.

These are workflow guards, not authentication of a process with shell access. The claim ID fences stale reports, not arbitrary filesystem writes. Give reporters only the data needed for the task protocol. Keep the parent as the only caller of lifecycle commands by harness policy. A stronger isolation claim would require a host-enforced capability boundary.

### What a checkpoint means

At start and settlement observe the pinned inputs, base HEAD, branch, worktree, clean real index and full visible worktree tree ID. Extend the temporary-index observation to handle an unchanged tree, additions and deletions without staging user files. Compare the **delta from the preceding accepted snapshot**, not all changes since HEAD, to the task's allowed paths. Read-only tasks must have an empty delta. Reject unexplained drift between checkpoints, scope escapes and unexpected staging. Persist the task outcome, tree ID, changed paths, short result and finding references together. Git observations happen outside the SQLite transaction; recheck before consequential actions. This detects observed differences, not transient writes, ignored files or external effects.

A checkpoint is a continuation hint, not a backup. Do not depend on an unreferenced Git object surviving garbage collection; recompute the current tree and compare identities. Never reset the worktree to a checkpoint. The model's in-memory state, subprocesses and uncommitted tool effects cannot be reconstructed by replay.

| Observation after interruption | Safe next step |
|---|---|
| Writer still live or ownership uncertain | Wait or ask. Do not dispatch another writer or infer death from a missing session. |
| Confirmed stopped, matching checkpoint | Collect any final result first. If incomplete, invalidate the old attempt, consume a fresh claim and carry forward only inspected, still-valid progress. Restart an unfinished task from its boundary, not its last shell command. |
| Confirmed stopped, different tree or unknown effect | Hold. Inspect the diff and external outcome with the user. Never repeat an uncertain effect automatically. If authorized and still in scope, establish a new observed baseline on repair and invalidate affected results; otherwise stop. |
| Candidate submitted or review interrupted | Use the existing phase action and recheck the tree. Never substitute task results for independent evidence. |
| Sealed or HEAD advanced | Existing `await-commit` / `record` reconciliation wins. Never return to the task loop or issue a duplicate commit. |

On repair, preserve history but invalidate failed work and its downstream dependents. If impact cannot be determined, invalidate all prior task successes. A new claim may reference a retained result only after the parent confirms its applicability. Always rerun required independent checks on the final candidate. A user stop or unresolved decision overrides automatic continuation.

## 4. Structured findings and decisions

| Record | Required facts |
|---|---|
| Finding | ID, originating task or review, objective IDs, category (`defect`, `gap`, `constraint`, `uncertain-effect`), bounded observation, evidence reference, affected paths, blocking flag |
| Decision | ID, finding IDs, disposition (`adapt`, `repair`, `pause`, `propose-revision`, `resolve`), actor, short public justification, affected task IDs, checkpoint or candidate identity |

Use controller-supplied event identity and date. Reference bounded facts such as a test name, path, line or Git object, not logs or secrets. No chain of thought. A proposed fix is not a resolution. Resolving a blocking finding requires a parent decision with new evidence on the relevant tree; retain the original finding and reopen it if that evidence becomes stale. A verifier finding cannot be overridden by a writer decision. Show open blockers, pending decisions and budget remaining in a bounded status view, not the full history.

## 5. Bounded execution and retry

Proposed defaults for evaluation, not measured tuning. Counters are per phase across attempts and are derived from accepted events. The approved contract may lower but not raise hard ceilings.

| Counter | Proposed ceiling | What consumes it |
|---|---:|---|
| Writer claims | 4 (existing invariant) | Initial claim and every fresh writer, including loss or repair |
| Task definitions | 24 | Every admitted task, including replacements and later superseded tasks |
| Task starts | 36 total, 2 per task ID | Admission before work, including failed and interrupted starts |
| Adaptations | 8 | Each post-initial addition or replacement batch; require a new observation |
| Findings and decisions | 32 each | Every accepted record, including resolutions |

Proposed phase ceiling: 256 task-related events and 256 KiB of encoded task payloads, including batches and recovery records. Reserve the final event and 2 KiB for a bounded stop reason. Existing phase lifecycle events are separate from this quota so exhaustion cannot prevent reconciliation or closure. Reject oversize data before append; keep the current 16 KiB request bound. Do not spend task budget on reads, rejected proposals or exact duplicate acknowledgements. When the next required action would exceed a limit, stop and surface the counter, last evidence and unresolved objective. Never discard evidence, allocate a new ID just to retry or reset counters on resume.

Retry a known transient failure only after checking that repeating the action is safe. A deterministic failure needs a changed tactic and evidence; a failed independent review requires a fresh writer claim, not an internal task retry. A missing permission, unknown effect or contradictory requirement is a hold, not a transient failure. The controller bounds admitted work, not arbitrary tool calls, elapsed runtime, tokens or money inside one invocation. Timeouts, cancellation and provider limits remain with the host.

## 6. Controlled replanning

| Proposed change | Decision |
|---|---|
| Reorder ready tasks, split a task, add a regression test in an approved file | Adapt inside the current phase, recording the finding and replacement mapping. |
| Correct an implementation after independent rejection | Repair under the identical phase contract. A fresh verifier checks the replacement candidate. |
| New file outside the claim, altered behavior, new dependency or permission, dropped gate, changed phase order | Stop and present the user with the exact delta, affected requirements, prior receipts and expected verification changes. Without `amend` there is no mutation of pinned inputs; `extend` never applies (the manifest fixes scope). With `amend` (exact approved digest, D60), pending manifests may change and the contract is recalculated; completed-phase manifests are immutable. |
| Request to proceed despite failed evidence or depleted budget | Block. No automatic reclassification as a revision. |

For a genuine scope change to pending phases, `amend` may replace the pending manifests in place (completed immutable, contract recalculated); every changed digest resets the current graph while keeping attempts and spent quotas. Reclaim under the revised scope only after confirming it includes all dirty worker files. The current id cannot move after a claim. Anything `amend` cannot legally do (completed phases, mode switch) uses the [existing revision handoff](../../references/recovery.md#revisions-and-external-plans). Settle the writer, reconcile Git and any outstanding commit, preserve old documents and receipts, and obtain explicit approval for a new remaining-work plan. Do not carry dirty work into a new run, infer consent from `continuous`, or silently abandon the old run. No automatic in-place graph migration between plans other than the explicit, attempt-preserving reset above.

## 7. Objective-based verification

The verifier receives the frozen objective/check mapping, base, candidate tree, actual diff and unresolved risks. It derives its own assessment from the product and tests. The writer's task graph is context, not the acceptance checklist. A proposed versioned report binds each check ID to `pass`, `fail` or `missing` and a bounded evidence reference, and each objective ID to `met`, `not-met` or `unproven` with a short observation.

Approval requires **all** of the following on the same candidate:

1. The independent verifier is distinct from every reported writer for this phase. The parent checks actual independence and which checks ran.
2. The exact required check and objective ID sets are present once each. Reject unknown IDs, duplicates and remapping. A required check may support multiple objectives only through the frozen mapping.
3. All checks pass, every objective is `met`, no blocking finding remains and the overall verdict passes. A passing suite cannot override `unproven`. Missing or invalid reports cannot advance the phase. A substantive defect still fails even with green checks.
4. The current integrated last-phase and sensitive-change reviews, interactive or continuous policy, exact-tree seal and direct commit receipt remain mandatory as applicable.

The reducer can validate coverage, identities and consistency, **not** whether a reported observation is true. The parent must examine evidence. If a candidate changes, discard the review; never transfer a pass to another tree.

## Worked trace and falsification tests

For the sync example, the writer inspects the handler, adds a replay guard and runs a focused test. The test exposes a collision for distinct updates. The writer records `F1`, replaces the failed task with an edit in `src/sync.ts` and tests in `tests/sync.test.ts`, and checkpoints the result. No new claim was needed. If the fix instead needs `schema.sql`, the writer stops before editing it. If the verifier reports only `C1` and `C2`, the phase cannot seal even if every task succeeded. If the process dies after the eventual commit, the next action is `record`, not another implementation attempt.

Before enabling this mode, falsify the design with disposable repositories and deterministic event replay:

- Reject a malformed manifest, omitted obligation, cycle, cross-phase edge, empty replacement, widened scope and two simultaneous starts. Check that rejected proposals change neither state nor counters.
- Simulate lost acknowledgements, stale writers after retry, competing parent tickets and crashes before and after each checkpoint. Test clean, dirty, newly added, deleted and externally changed files. Never auto-clean or repeat an uncertain effect.
- Exhaust every counter across restarts and replacements. Verify bounded reports, safe terminal transitions and no infinite repair. Replay the same observations to identical state without reading Git, time or the harness in the reducer.
- Reject forged coverage by duplicate, missing, stale or unknown results, a prior writer as verifier, and a green suite with an unmet objective. Preserve the current sealed-commit recovery tests.
- Check existing runs with the unchanged event decoder. Require a versioned format for new adaptive events, explicit selection and fail-closed behavior on unsupported versions. Test native checkpoint reporting separately in each harness before claiming live support.

## Implementation boundary

Reuse the eight workspaces. `plan` indexes manifests; `protocol` validates versioned records; `core` owns pure task transitions and counters; `git` observes snapshots; `workflow` reconciles external facts; `ledger` serializes appends and replay; `evidence` checks coverage; `cli` exposes bounded reporting and inspection. Keep harness instructions in references. Do not introduce a second scheduler, database or generalized workflow language.

The first experiment should test the riskiest assumption: a single native writer can report two checkpoints, lose the second acknowledgement and recover without duplicate work or authority over phase transitions. If that cannot be demonstrated, retain phase-level recovery rather than advertising task-level guarantees.
