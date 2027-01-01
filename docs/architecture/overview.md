# One skill, short-lived controller

```text
User → native parent (SKILL.md)
         ├─ research → scout findings + architect options
         ├─ editable spec → user approval
         ├─ editable plan → user approval
         └─ authorized execution (also accepts existing approved plans)
              ├─ fresh implementer → handoff
              ├─ independent verifier → evidence
              ├─ review policy → local Git commit by the parent
              └─ node scripts/cli/looper.ts → one JSON decision, then exit
                   ├─ pinned Markdown inputs
                   ├─ Git facts and temporary index
                   └─ SQLite events in the worktree Git directory
```

The harness supplies models, tools, permissions, authentication, steering and agent lifetimes. The skill tells the parent how to delegate and interpret the results. The scripts own legal transitions. A session can end without losing recorded state, but progress requires an active parent. There is no second agent loop.

## Drafts and approvals

The parent loads only the current [stage reference](../../SKILL.md#choose-the-entry-point) and template. Research and planning do not mutate Git or the execution ledger. Their durable artifacts are Markdown documents. Approval is a user decision about specific contents, not inferred from a filename or status field. After pinning, the only in-run revision is the explicit `amend` event for pending phases (completed phases stay immutable; see D60); anything else requires a separate reviewed plan and reconciliation. See [D58](../decisions/skill.md#d58--one-skill-from-research-through-review).

## Execution lifecycle

`init` pins the resolved plan, optional spec, branch, root and HEAD — including each phase's kind and declared dependencies. A `change` phase (the default) claims literal files, `submit` binds a sanitized handoff (up to 8 KiB) to an actual nonempty Git tree, and `review` accepts a different verifier ID and explicit check results on that same tree; failure returns to a same-scope repair, up to three repairs after the initial claim. A legacy change scope may widen only through `extend` (add-only, recorded, attempt-preserving; refused after `seal`, for evidence/gate phases, and in adaptive mode), and the pin itself may be replaced only through `amend` with the exact approved digest (refused while `committing`; a pending phase's kind may flip there). A passing report makes a change candidate eligible for staging. The parent applies the review policy before staging only that candidate. Interactive approval is not a controller event. `seal` verifies the index and grants the commit action once. `record` verifies the actual direct parent and committed tree, then records the SHA, date and next phase atomically.

An `evidence` phase claims no files and must leave the tree byte-identical through submit, review and `record`; its receipt is the report plus the checked HEAD (unchanged, so the next commit chains directly on it). A `gate` phase returns `await-user` on every `next` — both review policies, every resume — and advances only when `record` carries the user's explicit approval decision text and date; a denial records nothing. `next` returns the handoffs of the phases the current phase declares in `Depends on:` plus the last phase's, capped at a 16 KiB total with omitted phases named and no text truncated.

On a new invocation, replay the latest run and inspect Git. `await-worker` and `await-commit` are reservations, not invitations to repeat the action. A matching commit after interruption yields `record`. Unknown effects, workspace drift or conflicting evidence require inspection, not rollback. The [operator reference](../../references/workflow.md) specifies recovery steps.

## Adaptive extension (opt-in, protocol v1)

[Adaptive execution inside a verified phase](adaptive-execution.md) separates the approved phase contract from changeable task tactics. With `init --adaptive`, each phase carries one strict `looper-phase` manifest and the single writer checkpoints tasks through claim-fenced, idempotent operations; the phase attempt remains the unit of authorization, verification and commit. Without the flag, legacy plans and events are unchanged and manifest-bearing plans are rejected rather than silently downgraded. Evidence and gate phases are change-flow exceptions, not adaptive work: `--adaptive` (and adaptive `amend`) refuse non-`change` kinds. `amend` recalculates the contract from revised pending manifests under the same completed-phase immutability rules; `extend` is refused and points to `amend`.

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
