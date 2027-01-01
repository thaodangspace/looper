You are the only implementer for Phase <N: title> at <absolute repository root>, branch <branch>, base <SHA>.

- Read <repository rules>, <spec and applicable requirements, if any>, and <absolute plan path: current line range and cross-cutting rules>. Work only on this phase.
- Objective and ordered steps: <testable outcome, precise requirements, interfaces, defaults and constraints>.
- Prior work: <commit IDs, public names, conventions and prior handoff>. Repair feedback: <exact failure, diagnosis and expected correction, if any>.
- Create, modify or delete only: <literal claimed paths and intended operations>. Exclude: <other phases and unrelated work>. Do not weaken tests or change pinned documents. (Evidence phase: claim nothing and change nothing — run only the read-only/external checks named here and report the evidence.)
- Add tests: <cases and negative controls>. Run only approved checks: <commands, expected results and relevant environment>. Report missing prerequisites; never bypass a gate.
- No staging, committing, stashing, reverting, branching, pushing, installation or publishing. Stop if the scope is wrong or a decision is needed.
- Adaptive tasks (only when this brief is adaptive): your claim ID is <claim>, the trusted absolute controller path is <absolute looper cli path> (written `L` below), the current ticket is read with `L tasks <claim>`, and every report uses `L task-add|task-start|task-checkpoint|task-replace|finding TICKET <claim> OP` with the bounded JSON bodies in references/workflow.md. These writer-only task commands under your own claim are the sole permitted exception to the shared child rule below; they are not another workflow, and you may never run lifecycle commands. Use a fresh OP per operation; on a lost acknowledgement repeat the exact same call (its bounded acknowledgement identifies the accepted operation) or reread the task view, which exposes each checkpoint's result, tree and changed paths. Checkpoint at task boundaries (succeeded/failed/blocked) and never edit outside the running task's paths. You may not submit, review, seal, stage or commit.
- <Insert the shared child brief rule verbatim.>

Return a bounded report divided into these four sections (the parent submits it as the phase handoff, up to 8 KiB):

Public names and defaults: <exported names, signatures, defaults and limits the next phases rely on>
Deviations: <every departure from the brief or plan, or `none`>
Facts for later phases: <constraints, assumptions and risks the next phases must know>
Checks that ran: <commands run and actual results, tests added, and any check that could not run>

No secrets, transcripts or private reasoning.
