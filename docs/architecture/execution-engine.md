# Execution engine

## Admission and planning

Compile a natural-language objective, imported plan or declarative workflow into a common DAG. Validate typed inputs, unique names, dependency existence, outputs, cycle freedom, expansion depth/size and required acceptance coverage before admission. An import that cannot preserve ordering or checks must request clarification, not disappear into an improvised prompt. A plan is data, not permission to run arbitrary embedded shell snippets at import time.

A scheduled run starts with a reactive check; a goal starts with an adaptive plan; continuous mode keeps a bounded rolling backlog. A no-op scheduled run records the observation without opening a PR. Continuous mode backs off when there is no eligible work. Call the planner at initial decomposition, new evidence, blocked paths, impact changes or explicit replan, not every turn. Validate each proposed delta against the contract, fixed graph and current version before committing it. Log why it was accepted or rejected.

User phases and edges remain fixed; a node may opt out of adaptive subtasks. Splitting preserves the original completion obligations. Agent-originated nodes may be reordered or superseded without weakening obligations. An optional step may be skipped only if its consumers still have valid inputs. An impossible requirement is a blocker, not authorization to edit the goal.

## Verification pipeline

1. Require a structured handoff with observed changes. A model's `done` means *candidate*, not success. Retain the exact content tree, relevant base, contract version, input digests and check configuration.
2. Run targeted task checks under deadlines. Capture exit status, evidence and output references. Missing executables, no result and timeouts are not passes. Optional task reviewer sees the diff, contract and evidence, not a copy of worker reasoning. Verify the commit tree matches the candidate before accepting it.
3. Recheck the integrated result. Before goal completion refresh base as configured, run required full checks and, by default, require a fresh independent reviewer. For non-code work require a configured validator or explicit review evidence. Never allow an empty evidence set. If review is unavailable, wait/block rather than auto-pass.
4. Reject stale evidence on commit, input, policy or contract change. Failed checks and concrete findings create traceable remediation tasks. Record pass/fail/unknown per acceptance ID. Only the daemon can atomically promote a current successful decision.

## Bounded escalation

Track normalized failure signature, rejected criteria, test movement, repeated changes/reverts and last independently verified progress. Count comparable attempts within a task and contract, not unrelated failures. No single long task automatically proves a stall. Apply configured thresholds and hard attempt limits.

| Level | Action on repeated lack of progress |
|---|---|
| 1 | Rotate with bounded failed approaches and unchanged acceptance. |
| 2 | Ask a fresh diagnostic role for evidence and a different hypothesis. |
| 3 | Try an authorized alternative model or strategy. Skip unsupported options explicitly. |
| 4 | Split or replan within the skeleton. Preserve retry lineage and accumulated limits. |
| 5 | Block the affected branch with reason, attempted remedies and next human decision. |

Each level consumes the same parent budget. Persist progress counters across crashes. Changing model or splitting a task cannot reset lifetime ceilings. Rate-limit waits use [scheduling](scheduling.md), not the logical failure counter. For changed inputs see [incremental invalidation](memory.md).
