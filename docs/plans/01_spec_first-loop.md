# M1 specification — First local goal

**Outcome:** In a disposable Git repository a user previews and confirms one bounded coding goal, watches progress, receives verified local changes or an actionable stop reason, and keeps their existing checkout intact. Requires M0. No scheduled or remote effects.

## Required behavior

- ONE1: `looper start <goal>` or `--contract <file>` resolves project, base SHA, goal, acceptance/check argv, user-selected model, budget and explicit **local** policy. Preview effective input; `--yes` is noninteractive authorization, not permission to fill missing required values. Reject absent confirmation in noninteractive mode. Persist the confirmed contract and one logical run before work.
- ONE2: Use a dedicated worktree from committed base. Leave dirty user files out, report exclusions, avoid shared mutable output. Default one writing worker. Capture the pre-attempt baseline, manifest, staged and unstaged changes and durable handoff. No destructive cleanup.
- ONE3: Fork a real Pi SDK worker with explicit resources and cwd. One new session per attempt. Model input bounded independently of history. Count all observable request, tool and usage events including retries. Require a finite duration and call limit, soft handoff and hard termination with heartbeat disconnect containment. Unknown pricing cannot bypass a configured money cap.
- ONE4: Single task may require several iterations. Continue only from a valid checkpoint under a current lease and available reservation. Stop at configured attempt ceiling. Record uncertain operations, block unsafe automatic retry, and expose interrupted status after restart. Detailed recovery arrives in M2.
- ONE5: Task checks and full required goal checks bind to exact content. Run a separate fresh reviewer by default. Verify nothing material changed before commit and finalization. Never mark success on empty evidence, stale claims, failed checks or unmet criteria. Verified unchanged work does not create an empty commit. Report branch and commit for changed work.
- ONE6: `list`, `inspect`, `logs`, `pause`, `resume`, `stop` and emergency interruption via CLI. Expose observed and desired state, usage, evidence and pending effects. Redact payloads. Closing the client neither stops work nor deregisters the service.

## Acceptance

| ID | Demonstration |
|---|---|
| A1.1 | Confirm a local goal from another process. Duplicate start returns the same IDs. Invalid model, missing consent, unsupported mode and changes to the base or dirty-path exclusions since preview cannot launch a worker. Confirmed excluded edits stay untouched. |
| A1.2 | A fresh worker fixes a failing fixture across two attempts; handoff fits the same ceiling after adding 10,000 unrelated events. Source checkout, local-only policy and reviewer independence verified. |
| A1.3 | Stuck child, failed check, missing reviewer, interrupted write and stale evidence never report success. Resolve safe handoff or block explicitly. |
| A1.4 | Race the final reservation, simulate unpriced and duplicated usage, pause during a tool, restart and resume only when safe. F05–F09 pass. |
| A1.5 | With explicit consent and caps, a real Pi model produces a verified local result in a disposable project. Record evidence or mark real-provider acceptance pending. |

No full planner, PR, extension, service installation or background backlog. Deliver a repeatable offline fixture plus opt-in real E2E. [Worker contract](../architecture/worker-runtime.md) · [Implementation](01_impl_first-loop.md).
