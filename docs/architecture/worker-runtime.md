# Worker runtime

## Ownership

Daemon forks a version-pinned Node child with a dedicated IPC channel, explicit workspace, reduced environment and correlation ID. The child owns Pi SDK sessions, not schedules, SQLite, merge decisions or worker creation. A profile identifies selected providers, skills, project instructions, model, thinking level, tools, optional MCP and resource revisions. No implicit TUI, statusbar, interactive subagent or recursive Looper loading. A read-oriented reviewer profile reduces accidental writes; it is not a host permission system. Trusted check commands, dependencies and extensions can still read and mutate host resources; the refused SDK Bash tool is covered below.

Resolve explicit role configuration first, otherwise the initiating Pi model or configured standalone default. If neither exists, fail preflight with a diagnostic. Pin authorized alternatives and staleness policy; never silently change provider. Provider adapters own credentials, pools and account rotation. Pass credential references, not secrets in snapshots or CLI arguments. Providers without a headless path must report unavailable. Use a fresh session for model changes unless compatibility is demonstrated.

### Bash tool restriction (M1)

The Pi 1.12.0 SDK `bash` tool is **refused** in M1. Its local shell backend spawns the shell with `detached: true`, creating a new process group outside the daemon-owned worker group; the daemon therefore cannot verify ownership of, or signal, Bash descendants after the worker exits. Looper fails explicitly — in daemon resource validation, worker resource loading, and worker preflight — whenever a profile or authorization binding requests `bash`. The profile is never silently stripped or altered. Supported explicit tools are the in-process built-ins (`read`, `edit`, `write`, `grep`, `find`, `ls`); re-enabling Bash requires a design where its actual process group enters verified daemon ownership. Likewise, trusted verification check commands are operator-configured host commands, not a sandbox: checks run in a daemon-owned detached group with bounded lifetime and pipe drain, and unproven containment quarantines the loop rather than being treated as isolation.

## Pi lifecycle contract

Verify against the pinned Pi declarations and examples, not assumptions about CLI behavior. The design reference is `@earendil-works/pi-coding-agent` 1.12.0. Set `cwd` explicitly; construct a controlled resource loader, settings and session manager. Restrict discovery including project executables; do not simply rely on SDK defaults. Use in-memory session state for fresh workers and export permitted observations via IPC. Bind selected extensions as required, subscribe before prompting and dispose after draining. No interactive prompt may silently wait forever.

Distinguish completed messages, low-level `agent_end`, and final `agent_settled`. Retries, compaction and queued messages may follow a low-level end. The adapter resolves exactly one attempt outcome after settlement or an explicit terminal interruption. SDK steering is a delivery acknowledgement, not proof of action. Abort cooperatively first; apply a daemon deadline and terminate owned descendants if necessary. Disconnect handlers stop new tools and wind down. Verify ownership before signalling a process; PID alone is insufficient.

Verification checks apply the same rule: settlement is bounded by the configured check lifetime plus a drain grace that runs independently of leader exit, signaling goes only through verified process-group ownership, and ambiguous containment (a leader gone with group members remaining, missing ownership scan, or an undrained inherited pipe) is recorded as incomplete evidence that blocks and quarantines the loop — no new writer starts and no retry is attempted on that uncertainty. A missing executable that never spawned, and a short-lived leader whose group scans empty after exit, are the only unowned cases that can complete.

## Context management

| Strategy | Lifetime |
|---|---|
| `fresh` | New session every iteration; default for scheduled work. |
| `reuse` | Continue within the same compatible assignment until a safety limit, interruption or explicit reset. Auto-compaction is not durable memory. |
| `hybrid` | Reuse while healthy; rotate on usage, iteration threshold, compaction, stuck signal or recovery. Default for goal and continuous. |

Always rotate on incompatible scope, profile, model, contract or role; never carry an implementer session into independent review. A fresh session is not an empty prompt: mandatory instructions, contract and relevant handoff count. Estimate prompt plus tool schemas and reserve output/tool headroom. Missing usage information selects conservative caps or fresh sessions; do not assume zero. Limit oversize tool output using bounded previews plus artifact references.

Candidate tuning: rotate hybrid at 60% or five iterations, soft handoff before hard 70% context, 100 calls or 30 minutes. Validate ordering against model window. Enforce wall timeout in daemon even if worker stops responding. Observe SDK tool/request boundaries, checkpoint partial progress, and record any unavoidable in-flight overrun. A single large provider response can still exceed context; reconcile and retry fresh only within budget.
