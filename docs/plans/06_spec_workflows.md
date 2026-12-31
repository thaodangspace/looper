# M6 specification — Reusable workflows and parallel work

**Outcome:** A typed reusable workflow and a natural-language goal run through one scheduler, contract model and evidence system. Users can opt into concurrent work while preserving deterministic integration. Requires M3 scheduling, M4 delivery and M5 amendments.

## Contracts

- Discover project and global [definitions](../architecture/configuration.md) without executing them. Provide list, show, init, validate, dry-run, parameterized run and safe export without secrets or volatile IDs. Validate typed variables before substitution. Explain name collisions. Pin imported definitions and input digests so subsequent file edits cannot alter accepted work.
- Compile `needs`, typed inputs/outputs, `uses`, required/adaptive flags and explicit profiles into the same plan model as M2. Reject cycles, unbounded expansion, dangling outputs, ambiguous IDs, incompatible types or inaccessible dependencies before dispatch. Preserve imported phases and required user edges. Adaptive work is permitted only where declared. No general expression evaluator.
- Implement [artifact registry and impact rules](../architecture/memory.md). Publication is durable before downstream readiness. Validate declared producer, type, size and digest. Consumers get an immutable reference, not a mutable upstream path. Keep source linkage, bounded reads, version history and retention protection through materialization. Failed required output blocks consumers without stranding unrelated work.
- Enable parallel eligible workers and parallel schedule overlap with independent limits. Default implementation concurrency stays one. All writers use unique owned Git worktrees, reservations and leases. Protect input revisions for parallel readers. Integrate serially; reverify the combined tree before delivery. Handle lost workers, conflicts and stale candidates without overwriting independent work.
- On changed artifact, amended contract or prior rework, traverse affected consumers and mark stale before executing integration. Classify reuse, reverify, rework or blocked with reasons. Prefer deterministic comparison over model assessment. Preserve earlier evidence; do not silently reissue external operations.

## Acceptance and evidence

| ID | Required result |
|---|---|
| A6.1 | Export and re-import an equivalent workflow with typed variables. Reject recursion, wrong type, missing output, shell-like interpolation and ambiguous scope before effects. Discovery and dry-run start no workers. |
| A6.2 | Execute research → parallel backend/frontend → integration → review. With one slot observe sequential parity; with two slots prove isolated workspaces and one integration writer. |
| A6.3 | Concurrent runs and workers respect all independent caps. A crashed sibling does not orphan a healthy writer. Failed integration cannot publish a stale branch (F20). |
| A6.4 | Pass a large typed artifact across worktrees without injecting it into the prompt. Reject digest mismatch and missing mandatory output. History stays addressable. |
| A6.5 | Alter a backend-only input, an identical document and an acceptance threshold. Demonstrate selective rework, safe reuse and mandatory re-verification respectively; report reasons. |

Run deterministic graph and scheduling tests plus real local worktree conflict and crash barriers. No server-side integration is required. [Outline](06_impl_workflows.md).
