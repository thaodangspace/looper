# System boundaries

```text
Terminal CLI ─┐                         per-user service
Pi /loop ─────┼─ client ─ local socket ─ daemon ─ core (pure decisions)
Shared TUI ───┘        protocol            ├─ SQLite, files, worktrees, git/gh
                                          └─ fork IPC ─ worker ─ Pi SDK ─ provider
```

The daemon owns one home and arbitrates many repositories. Stable defaults to `~/.looper`; dev to `~/.looper-dev`. Daemon decisions continue with zero clients. No daemon prompt accumulates turns. Time, provider health, process exit and storage effects enter the engine as explicit facts. The engine emits commands, never performs I/O. A simulated interpreter can drive the same decisions as production.

| Workspace package | Responsibility | Allowed internal dependencies |
|---|---|---|
| `@looper/core` | Domain records, reducers, policies, scheduling, impact analysis | none |
| `@looper/protocol` | Validated transport DTOs, errors, compatibility | none |
| `@looper/daemon` | Translate DTOs, enforce ownership, write transactions, manage processes and integrations | core, protocol |
| `@looper/worker` | One child runtime, Pi SDK adapter and selected resources | protocol |
| `@looper/client` | Typed commands, subscriptions, retries and reconnect | protocol |
| `@looper/tui` | Shared presentation and local input state | client, protocol |
| `@looper/cli` | Parse argv, JSON output, service command entry | client, protocol, tui |
| `@looper/pi-extension` | Register `/loop`, tools, dashboard and status | client, protocol, tui |

All packages under `packages/`, common version, strict TypeScript ESM. Keep wire DTOs explicit rather than serializing class instances. Runtime executables resolve from a versioned installation manifest, not a source import from CLI into daemon or daemon into worker. Pi integration may reference host extension types; only worker creates worker SDK sessions. The root package exposes the extension entry for `pi-stuff` symlink discovery when available. Do not install the service on extension load.

## One control cycle

1. Client previews resolved contract, model, workspace, budget and delivery; confirmation references its exact revision. Durable intent exists before dispatch.
2. Scheduler selects a ready task; daemon acquires fenced ownership, reserves resources and records an outbox command in one short transaction.
3. Outside the write lock, prepare the worktree, assemble bounded context and send the assignment. Record worker observations, not unverified claims of completion.
4. Reconcile effects, usage and handoff. Check the candidate, commit verified changes, and check the integrated revision before declaring success. Independent review has its own isolated budgeted execution.
5. Delivery and local notification consumers resume by durable cursors. A client disconnect never cancels execution. On interruption, [recover](persistence.md) before accepting fresh work on that workspace.

[State transitions](state-machines.md) constrain the [domain records](domain-model.md). See [protocol](protocol.md) for communication and [service lifecycle](service-lifecycle.md) for installation boundaries.
