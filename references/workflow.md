# Controller contract

`L` is shorthand for `node /absolute/path/to/looper/scripts/cli/looper.ts`, not an installed command. Use the same Git worktree for the whole run. No build or dependencies are needed. stdout is one JSON result; errors go to stderr with nonzero status. The controller never executes a test or a command from the plan. The parent and independent verifier run approved commands using native harness tools.

[Research](research.md), [specification](specification.md), [planning](planning.md) and [user review](review.md) are native parent procedures, not CLI commands. `init` is the boundary: the parent confirms approval and commits to fixed input bytes. `status: ready` is not proof of approval. The controller does not store draft progress, review policy or user consent.

## Plan input

Use an approved UTF-8 Markdown file up to 1 MiB. An `NN_impl_name.md` input requires `NN_spec_name.md` beside it or an explicit spec argument. Other plans can be standalone. Pin the paths and contents. Read preamble, constraints and `## Phase order` separately. Sections use consecutive `## Phase N — Title` headings from 1, up to 100. `-`, `:`, `.` and an en dash also work. Fenced examples are ignored. Each phase needs exactly one verification field: `### Verification`, `Verification:`, `**Verification**:`, `**Verification:**`, `` `Verification:` ``, or a list form such as `- **Verification**:`, `- **Verification:**` or `* Verification:` (optionally indented; colon inside or outside bold/code marks). A phase with none or more than one is refused with the phase named. A filled `Locked at` marker, and an inactive `status:` value (`blocked`, `draft`, `historical`, `superseded`), are refused in plain, list, indented, bold and code forms, with the line number and phase in the error; an empty `Locked at` or one holding only a parenthesized placeholder such as `(filled in at lock time)` is accepted as no evidence. See [planning](planning.md) for the accepted forms. Numbers determine execution order; the parent must check that prose, dependencies and numbering agree. No locked phases, draft or blocked plans, arbitrary DAGs, empty commits or inline lock edits. For partially executed external plans reconcile Git first and obtain an approved remaining-phase plan.

```markdown
# Add a greeting
## Phase 1 — Implement
Files: src/greet.ts, tests/greet.test.ts
Export greet(name) and cover empty input.
Verification: run the greeting tests and inspect the public API.

## Phase 2 — Document
Files: README.md
Document the verified signature and example.
Verification: run the full suite and check the example.
```

The [implementation template](../templates/impl.md) starts with `status: draft`, which the parser rejects. Complete it and follow [planning](planning.md) before execution. The parser recognizes the legacy verification bullets and detects filled lock markers listed under [Plan input](#plan-input), but acceptance is not semantic approval: the parent must still reconcile an external plan against Git history and receipts before execution, and treat a placeholder as no evidence. Use [a separate reviewed revision](recovery.md#revisions-and-external-plans), not an in-place edit of an active input.

File lists and prose are not mechanically interpreted. The parent translates them to an exact reviewed scope (1–256 unique repository-relative file paths, no globs, directories or traversal). Quote each argument separately. The controller checks changed paths against that claim, not against natural language.

## Transactions

- `init PLAN [SPEC]` starts one run in a clean, named branch with a commit. `status` returns ledger state, including recorded SHA/date receipts, and observed Git identity. `next` reconciles the active phase with Git. Neither starts a child. On a new run after completion or authorized abandonment the previous events remain in the private ledger.
- `claim TICKET FILE...` reserves the phase. Only the invocation returning `implement` may dispatch a writer. A second caller sees `await-worker`, not permission to dispatch. Every successful mutation replaces the ticket. Never reuse a ticket for a new decision.
- `submit TICKET WORKER_ID` reads a short UTF-8 handoff on stdin after settlement. Include API names, deviations and next-phase constraints. Up to 2,000 bytes. No staging. The controller constructs a Git tree through a temporary index and returns `candidate.files` and `candidate.tree`.
- `review TICKET VERIFIER_ID` reads exactly the JSON below on stdin. The verifier must be distinct from the implementer. Supply 1–32 unique check names (at most 240 bytes each), `pass`, `fail` or `missing` per check and an overall `pass` or `fail`. Use a fail verdict for a substantive finding even when all tests pass. Include concrete findings in the summary (up to 2,000 bytes). Missing checks block approval. The last review must include the integrated checks.

```json
{"verdict":"pass","checks":[{"name":"greeting tests","result":"pass"}],"summary":"Verified normal and empty input; inspected the exported signature."}
```

- Use bounded, sanitized input (16 KiB transport limit), for example redirect a private temporary file **outside** the repository using `<`. Never interpolate report content into shell code. Do not save tokens, private reasoning, raw logs or transcripts. The controller rejects some obvious credentials; that is not general secret detection.
- A passing verifier report permits the `seal` action but does not authorize staging. Apply the [parent review gate](review.md#before-staging) first. On approval, inspect the exact diff and run `git --literal-pathspecs add -- <explicit files>` as the parent. Run `L seal TICKET`. Only the winning caller receives `commit`; `next` now returns `await-commit` until HEAD advances. Confirm `git write-tree` still matches the candidate. Use a reviewed local commit message. If the caller disappears before committing, do not race or retry: confirm the owner stopped, inspect the sealed tree with the user, and have them explicitly authorize completing that exact commit or abandoning the run. `record TICKET` accepts only a clean tree and one direct commit with the approved tree and prior HEAD as its sole parent. If interrupted after committing, `next` returns `record`. Do not amend or duplicate a commit. The ledger substitutes for `Locked at:` lines; do not run against a workflow requiring edits to pinned documents during the run.
- `retry TICKET` takes a short reason on stdin and invalidates outstanding evidence. A failed review or authorized retry uses the same scope. Four claims per phase maximum, including the initial writer. `abandon TICKET` takes a user-approved reason on stdin and ends the run without undoing any work. Neither command can terminate a child. Preserve all files and ask the user if state is unclear.

## Adaptive mode (protocol v1)

Adaptive execution is **opt-in per run** and never changes a legacy plan's meaning. `L init --adaptive PLAN [SPEC]` requires exactly one fenced `looper-phase` JSON block in every numbered phase. Without the flag, a plan containing such a block is rejected (no silent fallback); with the flag, a missing, duplicate, malformed, mixed or unsupported-version block rejects `init`. The controller echoes `mode`, `protocol: 1` and `contract` (SHA-256 of the canonical manifests) in its decisions. Legacy runs keep the original event shapes.

~~~~markdown
## Phase 1 — Implement
```looper-phase
{"version":1,"files":["src/sync.ts","tests/sync.test.ts"],
 "objectives":[{"id":"O1","requirement":"FR1","accept":"Replay creates no second record.","checks":["C1","C2"]}],
 "checks":[{"id":"C1","kind":"test","expect":"One record after replay."},{"id":"C2","kind":"negative","expect":"Regression detects the duplicate."}],
 "limits":{"tasks":12,"starts":18,"adaptations":6}}
```
~~~~

Manifests are validated exactly: 1–256 literal files, 1–16 objectives, 1–32 checks (kinds `test`, `negative`, `suite`, `integrated-review`), unique IDs, every objective backed by at least one check, every check backing an objective, and limits within the hard ceilings (`tasks` ≤24, `starts` ≤36, `adaptations` ≤8; a manifest may only lower them). The last phase must include `suite` and `integrated-review` checks. The parent reviews manifest/prose agreement before approval; a check ID is never a command.

### Claim and task reporting

- Adaptive `claim TICKET [FILE...]` uses the manifest files when no files are given and otherwise requires the exact manifest set, including on repair. The `implement` response carries `adaptive.summary.claim`, the writer fencing identity. `next` still returns `await-worker` to any other parent. Before dispatch the parent confirms the echoed `mode`, `protocol: 1` and `contract`, and that the writer task-reporting interface below is available; if it is unavailable, stop before starting the attempt rather than simulating progress.
- The active writer reports through the same controller (never lifecycle commands) with bounded stdin. Every operation binds run, phase, claim, a writer-chosen operation ID and the current ticket:

```text
L task-add TICKET CLAIM OP            stdin {"finding":null,"tasks":[task,...]}
L task-start TICKET CLAIM OP          stdin {"task":"T1"}
L task-checkpoint TICKET CLAIM OP     stdin {"task":"T1","outcome":"succeeded|failed|blocked","result":"short"}
L task-replace TICKET CLAIM OP        stdin {"finding":"F1","supersede":["T2"],"tasks":[task,...]}
L finding TICKET CLAIM OP             stdin {finding object}
L tasks CLAIM                         current ticket and bounded task view (no mutation)
```

`L` is the trusted absolute path to `scripts/cli/looper.ts` from an independent copy, named in the writer brief. Task commands and the `tasks` view work only in `working` stage for the active claim; the parent alone runs lifecycle commands. This writer-only reporting is not delegation to another workflow.

A task is `{id, objectives, kind: inspect|edit|test, outcome, paths, depends, finding}` with exact fields. Only `edit` tasks declare write paths (a nonempty subset of the phase files); dependencies point only to earlier tasks and a batch is validated and accepted atomically. There is at most one running task, and a task starts only when every prerequisite succeeded and no hold or unresolved blocking finding applies. A fresh claim is likewise rejected while held or while effective blocking findings remain on the current tree; the current running task may still report findings and checkpoint so the parent can resolve. Task success is writer-reported progress, never objective verification.
- **Lost acknowledgement.** Retrying the exact same command, claim, operation and stdin bound to its original predecessor ticket (or the current ticket) while the same claim is still the active `working` claim returns a bounded acknowledgement identifying the accepted operation (`duplicate`, `operation`, and for a checkpoint that operation's own committed `outcome`, `result`, `tree` and `changed` — captured from its event on replay, even if the same task was later restarted and checkpointed again) without resnapshotting, appending an event or consuming budget. After a retry fences the claim, or once a fresh claim exists, the old claim's exact replays and task view are rejected and leak no ticket. The same operation ID with a changed payload is rejected, and a new operation on a stale ticket is rejected; use `L tasks CLAIM` to reread the current ticket and resume. The ticket rotates on every append. Task views expose each checkpointed task's `result`, `tree` and `changed` paths together with counters and effective blockers (including stale resolved findings and their recording tree).
- **Checkpoints and Git.** At start and checkpoint the controller builds a temporary-index snapshot (real index untouched, additions and deletions included) and compares the delta from the last accepted snapshot: read-only tasks must be empty, edit tasks must stay inside their paths, staged changes and unexplained drift are rejected. Before appending any task, decision or retry event the controller rechecks the pinned HEAD, branch and plan, the current claim scope including its ignore policy, unchanged-path scope membership and an unstaged index; a failure appends nothing. `finding` objects are `{id, task, objectives, category: defect|gap|constraint|uncertain-effect, observation, evidence, paths, blocking}`.
- **Adaptation and replacement.** Post-initial batches and replacements require an existing finding and consume the adaptation budget; each finding may drive only one adaptation, so a further adaptation needs a new observation. Replacement first requires checkpointing any running task, supersedes pending/failed tasks together with their unfinished dependents, references no superseded node, and retains objective coverage. Completed events are never rewritten.
- **Quota reserve and summary.** Hard caps are 256 task events and 256 KiB (262144 bytes) of encoded task payload per phase, exposed as `limits.taskEventsHard` and `limits.taskBytesHard`, with reserves `limits.taskEventReserve` (1) and `limits.taskByteReserve` (2048). Ordinary task events — writer operations, non-stop parent decisions and retries — stop at 255 events and 260096 bytes; only a parent `pause` or `propose-revision` stop decision may enter the reserved final event and final 2048 bytes, up to the hard caps. Lifecycle events remain unmetered. The summary `remaining` object exposes total `taskEvents`/`taskBytes`, effective writer-available `writerTaskEvents`/`writerTaskBytes`, and `findings`/`decisions` remaining against 32 each, all clamped at zero.

### Decisions, retry and recovery inside the phase

- Parent decisions: `L decision TICKET OP` with stdin `{"id","findings","disposition","justification","tasks","evidence"}`; dispositions are `adapt`, `repair`, `pause`, `propose-revision`, `resolve`. Decisions are recorded in state with actor `parent`. `resolve`/`repair` on a listed blocked or interrupted task returns it to pending **only when no associated blocking finding remains unresolved after that decision** (associated by task, the task's finding, or the decision's finding list); `repair` does not resolve findings, so a repair alone never clears an unresolved blocker or a pause while one remains — only `resolve` listing that finding, with evidence on the current checkpoint tree, does. A blocked checkpoint, an unresolved blocking finding (open, or resolved only on a stale tree), or `pause`/`propose-revision` makes `next` return `hold` in `working`, `ready`, `verify` and `approved`; no task starts, approval or seal occurs while held — a parent decision must clear the hold first (a `pause` in `verify` blocks the review pass until resolved). The running task may still report findings and checkpoint while held, so the parent can resolve on its settled tree.
- Adaptive retry replaces the plain reason: `L retry TICKET` with stdin `{"op","claim","writer","reason","carry":"valid|none","invalidate":[task,...]}`, where `writer` is the reported writer ID of the attempt being fenced (recorded for verifier independence even when that writer never submitted). `valid` carries succeeded progress except the invalidated tasks and their dependents; `none` invalidates every success. Under `valid`, **every** path changed since the last accepted snapshot must be declared by an invalidated task or its dependents — any other changed path, even inside the manifest, rejects the retry for inspection. If the previous snapshot tree has been garbage-collected, `valid` is rejected and `carry: "none"` establishes the inspected current tree as the new baseline for the fresh claim. Retry consumes task-event and task-byte quota as an ordinary task event (it never consumes the final-event/final-2048-byte stop reserve), so exhausted effective quota rejects the retry before appending; counters persist across attempts and are shown in `status` and task summaries. Retry fences the old claim: its task view and operations (including exact replays) stop working. Retry preserves findings, decisions and any pause/hold — it never clears a hold and **never transitions a blocked task** (not via `carry: "none"`, explicit invalidation or dependent closure); blocked tasks and pauses still require a parent decision before a fresh claim. A fresh claim is likewise rejected while effective blocking findings remain on the current tree, so resolve them in `ready` first when needed. A fresh claim restarts interrupted tasks from pending.
- **Ready recovery after repair.** When a repair (a failed review or a retry) has left the phase in `ready` under a previous claim and the inspected worktree has since drifted inside the claimed scope, `claim` rejects the changed tree. The parent may instead run the same adaptive `retry` JSON with the **previous claim**, an explicit `writer`, the current ticket and `carry: "none"`: the ticket, unstaged index and claimed scope are enforced (staged or out-of-scope drift is rejected), `carry: "valid"`, a no-drift retry (use `claim`) and a first-claim `ready` retry are rejected, and terminal/sealed stages never reach this path. It spends task quota, preserves attempt, writers, findings, decisions and any hold (blocked tasks stay blocked), invalidates every succeeded task, and establishes the inspected current tree as the new baseline. For ready-stage hold plus drift, run this recovery retry first, then the parent `decision`, then `claim`.
- A failed adaptive review conservatively invalidates every succeeded task (the fresh repair writer must redo them before resubmitting) while preserving findings, decisions and holds; it never permits resubmission of the unchanged candidate on stale successes. The rejection is preserved as bounded `lastRejection` (verifier, candidate tree and summary) in the task summary/status for recovery, until a passing review clears it or the next phase starts.
- Adaptive `submit` additionally requires a settled writer, no running, unresolved, blocked or held work, no effective blocking finding (a resolution recorded on a different tree is stale and blocks; stale blockers are listed in the task summary), at least one succeeded task per objective, and a candidate tree equal to the final checkpoint. Task results never substitute for independent evidence.

### Adaptive review

`review` in an adaptive run reads version 1 JSON and requires the exact manifest ID sets, once each, on the submitted candidate:

```json
{"v":1,"verdict":"pass","checks":[{"id":"C1","result":"pass","evidence":"tests/sync.test.ts replay"}],"objectives":[{"id":"O1","result":"met","evidence":"observed behavior"}],"summary":"..."}
```

The verifier must differ from **every** writer recorded for the phase. Approval requires every check `pass`, every objective `met`, no blocking finding and a pass verdict; the existing review-policy, exact-tree seal and `record` receipt gates are unchanged and cannot be bypassed by task state.

## Trust boundary

Use trusted repositories and checks. No automatic cleanup, publication, scheduling or background service. The controller guards its own transitions, not all host access. It does not authenticate agent IDs, check whether tests actually ran, police ignored files, sandbox Git filters or prevent out-of-band edits. Do not use sparse checkouts, dirty submodules, nested repositories, hidden index changes or concurrent writers. Check for unexpected state before every Git mutation. When a session ends, the ledger survives; no further action happens without a parent.
