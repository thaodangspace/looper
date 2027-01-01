# Review policy

Both policies require an approved plan, authorization to execute and make local commits, one fresh writer per attempt and a different fresh verifier. These are parent instructions. The controller checks reported evidence and Git identity, **not** user consent or policy. It does not persist the selected policy. Never infer continuous permission from a ticket, a plan or an earlier commit.

## Evidence before approval

Check every criterion against the actual diff and the verifier's results. Require focused checks and negative controls. For the last phase require the full offline suite and review the integrated change **before** the last commit, including the final candidate, not just `HEAD`. For sensitive changes require an independent read-only review of permissions, input, secrets, shell/network calls, data handling and failure cases. Give the reviewer the exact scope (including any `extend` additions and their recorded reasons from `status`) and shared child rule. Capture findings before closing it.

In an adaptive run, require the version 1 report with the exact manifest check and objective ID sets on the same candidate tree (see [workflow](workflow.md#adaptive-review)); a pass on a different tree, from any writer of the phase (including a writer recorded only by an adaptive retry, before any submission), or with an `unproven` objective is invalid and cannot be transferred. A failed adaptive review invalidates every succeeded task: carry the failure into a fresh same-scope writer attempt that redoes the tasks before resubmitting for a new independent review. A parent pause in `verify` blocks approval until a decision resolves it.

Fold substantive findings into the verdict. Report every required unavailable or skipped check as `missing`, never `pass`. Submit a failed [review report](workflow.md#transactions) for failed or incomplete evidence. Carry the exact failure into a fresh same-scope attempt and verify again. Do not proceed with unresolved instruction conflicts. A user cannot waive a failed gate by approving a commit.

## Before staging

- **Interactive (default):** when `next` returns `seal`, present the objective, base, candidate tree, changed paths, verification evidence, risks and deviations. Ask whether this meets expectations, what to adjust, and whether to commit this candidate and continue. **Stop before staging** until the user approves the exact candidate. Approval to commit only means record the receipt and pause before the next claim. Require fresh approval for each phase and any changed candidate.
- **Continuous (explicit):** proceed without a per-phase prompt while the user's authorization covers this run and all gates pass. Report each receipt. This is not unattended execution. Stop on a new decision, lost authority, drift, exhausted attempts or a user stop.

On feedback requiring in-scope edits, do not stage. Follow [recovery](recovery.md) to invalidate the candidate, repair and reverify. A change to requirements or scope needs a revision (`amend` for pending phases, the manual handoff otherwise), not a wider repair; a legacy scope may widen only through the recorded `extend` before the repair claim. If the user pauses, leave the candidate intact. Recheck `L next` and the exact reviewed tree on return. Approval does not extend to a different tree or branch.
