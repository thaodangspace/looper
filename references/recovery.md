# Status and recovery

## Inspect first

Run from the target Git root. `L` means `node /absolute/path/to/looper/scripts/cli/looper.ts` from a trusted independent copy of this skill. Inspect `git status --short --branch` and `L status`. Compare the observed root, branch and HEAD with the recorded input, receipts and actual history. `status` reports the latest run, not a history browser or a list of drafts. If active, inspect `L next` for the reconciled action. Treat errors as discrepancies to investigate, not permission to start over.

For **status only**, report document paths, phase, attempt, reservations, receipts, mismatches and next safe action. Stop without contacting children, advancing the run or changing files. `No run here` means no ledger in this worktree, not proof a plan was never run. Distinguish that from other errors.

## Resume

- **Before pinning:** if there is no matching active run, locate the exact requested draft or pair with the user. Read its current contents, check for previous execution and confirm the last accepted revision and desired next step. Resume [spec review](specification.md) or [planning](planning.md). Draft progress and approvals are not stored in SQLite. Without reliable confirmation, ask; never execute a draft.
- **Active execution:** read [execution](execution.md), the [contract](workflow.md), [review](review.md) and the appropriate native reference. Resolve policy and authority again if not known. Default to interactive and ask before continuing if permission is unclear. Do not assume prior candidate consent. Follow `next` in the same worktree; never repeat `init` or infer success from conversation memory. A matching completed commit with action `record` needs a receipt, not another commit or a new review.
- **Complete, blocked or abandoned:** report receipts, preserved changes and unresolved issues. Do not silently start another run. `blocked` still reserves the worktree.

## Interrupted actions and repairs

`await-worker` reserves the writer. Find it through the harness. A missing child after restart is not proof it stopped. If ownership is uncertain ask the user; never start a second writer. Collect bounded results before closing settled children. When a worker is lost, a candidate drifts or the user requests an in-scope correction before seal, prove old children have stopped, inspect Git and use `L retry TICKET` with a short sanitized reason on stdin only in `working`, `verify` or `approved`. Preserve the exact scope. A failed `review` already requested repair; do not retry twice. Close settled children before claiming a fresh writer. At most four claims per phase including the first.

`await-commit` is a reservation, not permission. Do not retry, stage again or commit twice. If the owner is lost, confirm it has stopped and inspect the sealed tree with the user. Follow the [sealed recovery contract](workflow.md#transactions). Unexpected history, edits, unknown side effects or disputed ownership require inspection, never cleanup.

## Revisions and external plans

Pause on changed requirements. Never edit pinned files, import lock lines as receipts or bypass failed gates. This is a **manual handoff to a new run**, not an in-place migration.

1. Settle all children and reconcile any outstanding commit first. Review Git history, recorded SHA/date receipts, completed objectives and outstanding evidence with the user. For external plans inspect plain and Markdown-formatted `Locked at` fields manually; even an empty placeholder is not evidence. Never assume the parser detects every legacy format.
2. Propose a new pair at distinct paths. Preserve originals. Carry forward verified behavior, base SHA, prior document paths, receipt mapping, deviations and remaining obligations. For a standalone plan use a new plan path. Renumber remaining phases from 1; remove lock fields and normalize legacy verification bullets to `### Verification`. Do not silently drop failed or unverified work. If nothing remains, report it rather than creating an empty phase.
3. Review the revised spec and plan with the user. If a run is still active, only an explicit user decision permits `L abandon TICKET` with a bounded reason on stdin. This neither stops agents nor cleans files. Keep the old evidence; never abandon to reset the repair budget. Stop for user resolution of an unsafe or dirty tree.
4. Confirm the revised baseline, clean worktree, new approvals and execution authority before [starting the remaining work](execution.md). The new ledger run starts at Phase 1. Old events remain local; the new run does not inherit their approvals or receipts.
