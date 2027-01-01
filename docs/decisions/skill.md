# D57 — Run Looper as one skill plus scripts

**Accepted direction.** The user needs reliable phase execution inside an existing coding harness. The harness already supplies model access, tools, delegation and permissions. Looper supplies a small, deterministic record of what may happen next. This replaces both the original embedded SDK design and the proposed Pi RPC cutover. It deliberately gives up execution without a parent session.

The original decisions and evidence remain available at Git revision `001c218`, for example `git show 001c218:docs/decisions/0001-runtime.md`. They are not current specifications. The following map preserves historical decision IDs without keeping obsolete work plans active.

| IDs | Disposition |
|---|---|
| D1–D5 | Replace the service, trigger modes and autonomous planning with a native parent, one ordered plan and fresh bounded attempts. |
| D6–D9 | Retain user authority, independent verification, bounded repairs and reconciliation; use a local ledger rather than a service. |
| D10–D13 | One clean caller-selected Git worktree, serialized writes and parent-owned local commits. No automatic integration or delivery. |
| D14–D17 | Retire SDK/RPC execution, resource routing and provider accounting. The native harness owns runtime policy. |
| D18–D22 | Keep SQLite for local state, scoped handoffs and the trusted-host assumption. Drop retrieval layers and global memory. |
| D23–D29 | Retire supervised services, scheduling, queues, hosting integrations and automatic PR lifecycle. |
| D30–D35 | One `looper` skill in this repository. Preserve repository independence, Node 24, strict TypeScript and eight version-aligned private script workspaces. Use Node's test runner. No extension registration or release service. |
| D36–D44 | Keep explicit approval, bounded observations and role separation. Conversation, interruptions and UI belong to the harness. No daemon controls or service configuration. |
| D45–D49 | Use a small numbered Markdown subset and digest-bound evidence instead of a DAG, artifact registry or impact engine. |
| D50–D56 | Retain offline verification, evidence discipline and multilingual interaction. Retire the M0–M8 release sequence, 01b cutover, self-promotion ladder and mandatory milestone document pairs. |

The [workflow reference](../../references/workflow.md) and [invariants](../quality/invariants.md) govern current behavior. The [agent-loop comparison](../../research/agent-loop-architectures.md) and [Pi RPC findings](../../research/pi-rpc-1.12.0.md) are historical research, not a backlog or authorization to implement an autonomous driver.

## D58 — One skill from research through review

**Accepted direction.** Extend D57 with one parent entry point and stage-specific references for research, authoring, execution and recovery. Ship a compatible plan template rather than maintaining separate authoring and execution formats. Preserve direct entry for an approved plan. No dependency on separately installed planning skills, personal paths or a particular model.

Keep judgment in the harness. Spec and plan approvals are distinct from authority to implement or commit. Interactive review pauses before staging; explicit continuous execution removes only that prompt. Both use the same controller and verification rules. Do not add a second orchestration loop, mutable lock markers or draft events to the execution ledger.

The trade-off is that policy and human approval are not independently enforced by the scripts. After context loss the parent must reconfirm uncertain decisions. Revised or legacy plans require a manual, approved remaining-work handoff rather than automatic migration.

## D59 — Opt-in adaptive tasks inside a verified phase

**Accepted direction.** Keep the phase as the unit of authorization, verification and commit (D57/D58), and add a task as the unit of adaptation inside it, only when the approved plan carries one strict versioned `looper-phase` manifest per phase and the run is explicitly started with `init --adaptive`. There is no silent fallback to legacy execution, and legacy plans/events remain valid unchanged.

The single writer reports bounded, claim-fenced task operations (add/start/checkpoint/replace/findings) with operation-ID idempotence under lost acknowledgements; the parent alone owns decisions, retry/hold resolution, submission, review, seal and Git. Checkpoints bind temporary-index snapshots (additions/deletions, real index untouched) to per-task path deltas. Verification requires exact objective/check coverage on the same candidate from a verifier distinct from every writer of the phase. Per-phase counters are derived from accepted events and persist across attempts; exhausted budgets stop work rather than discarding evidence. See [adaptive execution](../architecture/adaptive-execution.md) and [D57](#d57--run-looper-as-one-skill-plus-scripts).

## D60 — Stable phase ids, `amend`, and `extend`

**Accepted direction.** Phase headings carry a stable id (digits plus at most one short letter suffix: `0`, `2R`, `11b`) that is unique case-insensitively and never goes backward; document order is execution order and the numeric position stays internal. Old number-only ledgers derive `1..count` on replay. This supersedes the consecutive-from-1 rule without renumbering history.

A long run may revise its pinned plan only through an explicit `amend` event: `amend-preview` prints the new digest and changed phases, the parent shows the user the diff, and `amend` accepts only that exact digest with a reason and approver. Completed phases are immutable (refusals name the phase); pending phases may change, be inserted (new `2R` after completed `2` runs before `3`) or be removed. The current id cannot move after a claim or extension. Every digest change invalidates candidate/review and resets the adaptive graph, retaining files, attempt count and spent quotas. Blocked, sealed and finished runs cannot be amended. Pinned plan/spec paths are digest-controlled inputs, excluded from cleanliness/scope/candidate checks, so an amended pin need not be committed mid-run.

Separately, a legacy phase scope may only widen: `extend` adds literal non-ignored paths in `ready`/`working` with a recorded reason and user approval, invalidates candidate/review, keeps earlier work and the attempt count, and is refused after `seal` and in adaptive mode, where the manifest fixes scope and `amend` is the only revision path. This narrows D58's manual-handoff-only revision rule to changes `amend` cannot legally make (mode switches, completed-phase edits, work outside the pending plan).

## D61 — Evidence and gate phases, dependency handoffs, larger handoffs

**Accepted direction.** Each phase carries an optional `Kind:` (`change` default, `evidence`, `gate`) and an optional formal `Depends on:` list of earlier phase ids, both pinned on init/`amend` events; ledgers written before them replay with the defaults, and prose `Depends on:` lines in older plans stay prose. Unknown, duplicate, self or later dependencies are refused at `init`. This extends D60 without renumbering or rewriting completed receipts.

An evidence phase produces no commit: it is claimed with no files, submits its report against the unchanged HEAD tree, needs an independent passing review (failure repairs or blocks, never passes), and records a receipt carrying the report and the checked HEAD while `run.head` stays put, so the next change still commits directly on that HEAD. The tree is rechecked identical at claim, submit, review and record; the controller runs and approves no external action, it only records what the parent reports. A gate phase produces no commit either: `next` returns `await-user` under both review policies and after resume, it cannot be claimed or sealed, and only a `record` carrying the user's explicit approval (decision text, approver, ledger date) advances it — a denial or a missing approval records nothing and never advances. Both kinds are legacy-only; adaptive mode refuses them rather than silently downgrading, leaving adaptive task, checkpoint and coverage safety untouched.

Handoffs get their own 8 KiB limit (other report fields stay at 2,000 bytes; oversize errors name the limit and the actual size). `next` returns the declared dependencies' handoffs plus the last phase's under a 16 KiB total: complete handoffs only, never truncated, with every omitted phase named. The implementer template divides the handoff into public names/defaults, deviations, facts for later phases, and checks that ran.
