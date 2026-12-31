# Glossary

| Term | Meaning |
|---|---|
| Project | Stable repository identity shared by its worktrees, not a particular path or branch. |
| Loop | Durable policy and objective that authorize one or more runs. |
| Contract | User-owned revision of goal, scope, constraints, acceptance and hard limits. Distinct from the agent's editable plan. |
| Trigger | Request for a run. Scheduling may skip, coalesce or queue it. |
| Run | One logical attempt at the loop's objective for an accepted trigger. Resumption does not create a run. |
| Step / task | A workflow node / schedulable unit implementing that node. A step can expand into subtasks. |
| Iteration | Bounded attempt at a unit of work. May finish with a handoff rather than task completion. |
| Worker / session | Isolated process / Pi conversation. Neither is the durable identity of an iteration. |
| Lease / epoch | Exclusive ownership token / monotonically advancing generation fencing stale workers. Not a host security boundary. |
| Handoff / checkpoint | Bounded information for a successor / durable execution position and evidence sufficient for recovery. Neither implies a verified commit. |
| Artifact / memory | Versioned work product / scoped knowledge indexed for retrieval. |
| Verification | Evidence for a specific contract, task inputs, revision and checks. |
| Delivery | Branch and optional PR lifecycle, separate from execution. A delivery milestone groups work; roadmap milestones M0–M8 describe product releases. |
| Blocked / paused | Needs a decision or reconciliation / intentionally suspended with a documented resume condition. |
| Profile | Named configuration override. Worker profiles separately select role resources, tools and model preferences. |
| Stable / dev | Independently installed release serving real work / isolated development runtime. |
| Gate | A testable condition required before a transition, commit or trust promotion. |
