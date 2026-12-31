# Control surfaces and observation

CLI, Pi `/loop`, shared dashboard and supervisor tools use the same typed client. `looper` is the binary, not `pi-loop`. No client writes storage. Target commands below are milestones, not currently available.

| Intent | Interface and behavior |
|---|---|
| Create | `start <goal>`, `start --contract <file>`, `start --plan <file>`, `run <template>`; preview by default, edit then regenerate digest, `--yes` accepts resolved intent, `--grill` asks one unresolved decision at a time with recommendation. Do not ask for discoverable repository facts. |
| Observe | `list`, `inspect`, `runs`, `logs --follow`, `history`, `trace`, `usage`, `export`; `--json` supports scripts. Show execution and delivery separately. |
| Intervene | `steer` targets a worker or safe task boundary; `followup` queues after the task, `note` records scoped knowledge. `amend` requires a user-authorized contract revision and impact analysis. `replan`, `skip`, `retry` preserve immutable obligations. |
| Control | `pause`, `resume`, `stop`, emergency stop, `priority`; show accepted versus effective state and pending effects. No implicit auto-resume on disconnect. |
| Attach | `attach <id>` opens an on-demand supervisor; `--worker <id>` addresses one live assignment; `--watch` is passive. `ask` supports a one-shot question. |
| Operate | `daemon status`, `upgrade --dry-run`, `storage`, `gc --dry-run`, `pin`, `unpin`, `archive`, `notifications --unread`. |

Non-interactive creation needs an explicit confirmation flag or approved contract bound to the resolved digest. Never hang on stdin. Charge any preview inference. The dashboard renders a reconnectable list, progress, cost, context, task/worker details, PR state and keyboard controls. `/loop` opens it; `/loop <command>` uses equivalent semantics. Pi tools such as `looper_list`, `looper_inspect`, `looper_search_memory` and `looper_steer` let the existing Pi session supervise. Optional statusbar integration must degrade gracefully without that extension.

Persist every intervention with target, version, requester, timestamps and delivery state. Never retarget worker-specific messages silently after rotation. A loop-level instruction that contradicts the contract requires amendment. Watch mode uses zero LLM calls. The supervisor reads bounded state and memory, cites evidence, has separate resumable history, and submits commands through the same daemon validation as human clients. Conversational text does not itself amend a contract.

## Observation and notifications

Correlate loop → run → task → iteration → execution → request/tool. Retain start/end, duration, profile, provider/model, cache and input/output usage, cost provenance, context rotations, checks, failures, recoveries and delivery outcomes. Aggregate completion, rejection and intervention counts with denominators. Capture permitted user/assistant messages and tool arguments/results, redact before persistence or export, separate large payloads and indicate truncation. Never capture private reasoning. Secrets may appear in tool output; minimize capture and test redaction. Never promise arbitrary secret detection.

Persist an unread local inbox. Deduplicate alerts by event key, throttle repeats and support mark-read. Surface normal progress in TUI, important outcomes and blockers via desktop when available. If notifications are unavailable, retain the inbox and continue. No remote notification providers.
