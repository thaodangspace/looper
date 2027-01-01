# One skill, short-lived controller

```text
User → native parent (SKILL.md)
         ├─ fresh implementer → handoff
         ├─ independent verifier → evidence
         ├─ local Git commit by the parent
         └─ node scripts/cli/looper.ts → one JSON decision, then exit
                      ├─ pinned Markdown inputs
                      ├─ Git facts and temporary index
                      └─ SQLite events in the worktree Git directory
```

The harness supplies models, tools, permissions, authentication, steering and agent lifetimes. The skill tells the parent how to delegate and interpret the results. The scripts own legal transitions. A session can end without losing recorded state, but progress requires an active parent. There is no second agent loop.

## Lifecycle

`init` pins the resolved plan, optional spec, branch, root and HEAD. `claim` consumes the current ticket before one writer starts. `submit` binds a sanitized handoff to an actual nonempty Git tree. `review` accepts a different verifier ID and explicit check results on that same tree. Failure returns to a same-scope repair, up to three repairs after the initial claim. Approval allows the parent to stage only the candidate. `seal` verifies the index and grants the commit action once. `record` verifies the actual direct parent and committed tree, then records the SHA, date and next phase atomically.

On a new invocation, replay the latest run and inspect Git. `await-worker` and `await-commit` are reservations, not invitations to repeat the action. A matching commit after interruption yields `record`. Unknown effects, workspace drift or conflicting evidence require inspection, not rollback. The [operator reference](../../references/workflow.md) specifies recovery steps.

## Script boundaries

The eight private TypeScript workspaces under `scripts/` ship together and use relative imports and Node built-ins only. They are not separate products or installed services.

| Module | Responsibility |
|---|---|
| `cli` | argv, bounded stdin, private file permissions and JSON output |
| `workflow` | One transition, injected clock/ID observations and Git reconciliation |
| `plan` | Bounded document reads, source digest and phase line ranges |
| `protocol` | Validate event shapes, identifiers and literal path sets |
| `evidence` | Bounded handoff text and explicit independent check reports |
| `core` | Pure, deterministic transition and replay rules |
| `git` | Inspect branch, files, stage and parent/tree identity; use an isolated temporary index to compute the candidate |
| `ledger` | Private append-only events, one conditional append per ticket |

SQLite serializes controller decisions, **not** users or arbitrary Git processes. Keep Git inspections outside the write transaction and compare the previous ticket inside it. The ledger is trusted local metadata, not a distributed lock or tamper-proof audit trail. No secret store, agent session files, model transcripts, native process handles or raw test logs are required.
