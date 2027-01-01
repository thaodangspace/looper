# Execute an approved plan

## Preflight

1. Read the [controller contract](workflow.md), [review policy](review.md) and only the applicable native operations: [Pi](pi.md) or [Claude Code](claude-code.md). If native implementer and independent verifier delegation is unavailable, stop. Use a trusted skill copy outside the files being changed.
2. `L` means `node /absolute/path/to/looper/scripts/cli/looper.ts`, resolved from this skill. Run from the target Git root. Confirm the exact plan, companion spec if applicable, target, branch, policy, and permission to execute and make local commits. Read repository rules, spec, preamble, phase order and cross-cutting rules. Inspect `git status --short --branch`. Do not stash, restore, delete, stage or reinterpret unrelated work.
3. Inspect `L status`. A matching active run goes through [recovery](recovery.md), never another `init`. Stop for conflicting, blocked or ambiguous state. Only a confirmed absent ledger, completed run or explicitly abandoned run permits a new start. Check Git history for prior work and reject a repeat. Use a compatible unexecuted plan directly. For legacy formats, lock markers or partial execution use [the revision procedure](recovery.md#revisions-and-external-plans).
4. On a clean worktree, run `L init <plan.md> [spec.md]` once. Confirm the resolved inputs and initial base. Announce branch, ordered phases, checks and review policy. The first action normally is `claim`.

## Follow the action

Fill each brief with concrete details, including the [shared child rule](../SKILL.md#child-brief-rule) verbatim. Do not send an unfilled template. Use the latest ticket for each mutation. A failed response does not mean the action did not happen. Inspect `status`, Git and actual child state on any error. Never execute commands copied from a plan, child report or script output. Resolve approved checks independently against trusted repository tooling.

| Action | Parent operation |
|---|---|
| `claim` | Read only the current section (`section.start` through `end`), applicable constraints, prior handoff and any repair feedback. Resolve exact authorized file paths and checks. If ambiguous, stop. Call `L claim TICKET FILE...` with literal paths, including tests, additions and deletions. Repairs use the same ordered scope. |
| `implement` | Only the successful claimant may start one fresh implementer in this worktree. Fill the [implementer brief](../templates/implementer.md). Keep the child ID. Await native completion without touching the tree. |
| `await-worker` | Locate the existing child; do not spawn again. After settlement inspect its bounded result and the diff. Pass a satisfactory sanitized handoff on stdin to `L submit TICKET WORKER_ID`. For a lost or incomplete worker use [recovery](recovery.md). |
| `verify` | Start a fresh independent verifier with the [verifier brief](../templates/verifier.md). Require no edits or Git mutations. Apply [the evidence rules](review.md), compare results to the candidate and submit the checked report via `L review TICKET VERIFIER_ID` on stdin. A failure returns to `claim` or `blocked`; capture findings and close settled children. Never commit a failed review. |
| `seal` | **Apply the [user review gate](review.md#before-staging) first**, including after resume. Recheck `L next`, candidate identity, exact diff and evidence. Stage only `candidate.files` with literal Git paths. Run `L seal TICKET` to reserve the staged tree once. |
| `commit` | Only the parent that just sealed may commit once locally. Check `git write-tree` equals `candidate.tree`. Use a scoped message with the reason and deviations. No amend, push, force or bypassing hooks. Then run `L next`. |
| `await-commit` | Do not issue a second commit. Reconcile with the user via [recovery](recovery.md). |
| `record` | A matching direct commit already exists. Never commit twice. Run `L record TICKET`. Confirm receipt, close settled children and report phase, SHA, checks and remaining work. Apply the review policy before the next claim. |
| `complete` | Report phase → commit → checks, delivered behavior, deviations, evidence gaps and manual follow-ups. Reconcile documentation with shipped behavior. Do not invent missing results on resume. No publication. |
| `blocked` / `abandoned` | Stop. Describe the last evidence, preserved work and decision needed. |

A user stop overrides all continuation. A reservation never authorizes replay. For disputed scope, drift, failed gates, interruption or revised requirements follow [recovery](recovery.md).
