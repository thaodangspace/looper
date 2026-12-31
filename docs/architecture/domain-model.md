# Domain model and identity

```text
Project ── Loop ── Run ── Task (DAG) ── Iteration ── Worker execution
            │       └── consumed input versions         └── usage, attempts, events
            ├── contract revisions, configuration snapshot, plan revisions
            └── deliveries ← immutable sets of verified revisions across runs
```

Use opaque IDs, monotonic per-aggregate revisions, UTC timestamps and explicit schedule zones. Numbers in UX examples are aliases only. Durable keys below are logical requirements, not a requirement for a table per noun. Introduce records as their milestones arrive.

| Record | Identity and required facts | Integrity rule |
|---|---|---|
| Project | id, registered Git common directory, repo fingerprint, base ref | Worktrees resolve to one identity. Do not join unrelated clones based on basename or an unverified remote string. |
| Loop | id, project, mode, desired state, current contract/plan/config refs, priority | Contract revisions append; compare expected version on writes. |
| Contract | loop + revision, source, goal, acceptance IDs, scope, limits, workflow skeleton | Human-confirmed content stays addressable; capture base commit and input digest separately. |
| Trigger / run | loop + trigger key, due instant, admission result, run ID, input versions | At most one run per admitted key; retry links to original but has a new explicit key. |
| Plan / task | run + plan revision, stable task ID, step, dependency edges, origin, required flag, acceptance refs, status | DAG validation is atomic. Preserve superseded nodes and rationale. No cross-project edges. |
| Iteration | task + ordinal, purpose, limits, context manifest, workspace and checkpoint refs | A new attempt never overwrites an interrupted one. One active owner per writing workspace. |
| Worker execution | ID, role, assignment, lease epoch, process identity, session, profile, model, heartbeat, finish reason | Session reuse cannot transfer authority. Planner, reviewer and supervisor operations carry equivalent trace and budget IDs even before a task exists. |
| Verification | subject, contract revision, input manifest, tree/base, checks, reviewer, evidence, decision | Match all material inputs, not a mutable branch name. |
| Delivery | grouping key, branch, base/head, PR identity, status, monitoring cursor, attempts | Merging or closure seals this identity. No blind recreation. |
| Checkpoint / operation | iteration, ordinal, workspace state, file references, pending effect keys, outcome | Durable intent precedes dispatch; receipt does not substitute for evidence. |
| Artifact / memory | owner scope, ID/version, origin, content digest, consumed versions, validity, pin | A projection can be rebuilt; changed content creates a version. |
| Ledger / event | deduplication key, owner, dimensions, immutable delta, sequence | A duplicate report never charges twice. Unknown usage is explicit. |

## Change example

The user amends coverage from 80% to 90% during test execution. Freeze admission for impacted work, append contract v2, retain the v1 report, compare coverage evidence against the new target, invalidate affected decisions and require v2 verification. The old worker can contribute observations and costs, not a v2 completion. A passing unrelated formatting check may be reused only with identical inputs and policy.
