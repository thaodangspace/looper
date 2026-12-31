# Non-negotiable invariants

Assert these in reducers and/or adapters where first applicable. Reject invalid inputs with a durable reason; verify by observable state after replay, not a log message alone. IDs are stable references in [fault scenarios](failure-scenarios.md).

| ID | Property | Negative control |
|---|---|---|
| I01 | Only a user-authorized revision can change the contract or required workflow skeleton. | Reject an agent delta that lowers coverage or skips review. |
| I02 | Only the daemon marks goal success on complete, current, nonempty evidence. | Stale test pass, worker `done`, missing reviewer or failed check cannot complete. |
| I03 | At most one daemon writer per home and one live writer per mutable workspace. | Second owner, stale epoch and unresolved prior process cannot take over. |
| I04 | One accepted command/trigger/effect identity cannot create duplicate logical work. | Repeat after commit but before receipt, then reuse key with different body. |
| I05 | External effects with uncertain outcome are reconciled or blocked, not blindly retried. | Kill between success and journal receipt, remove access to destination. |
| I06 | An admitted attempt fits every applicable reservation and concurrency constraint. Bill observed usage once even after interruption. | Race for final slot, unknown prices, duplicate and late usage. |
| I07 | All iterations have enforceable finite limits and a terminal or reconciliation path. | Unresponsive SDK, runaway tool, empty progress loop. |
| I08 | Context assembly is bounded and scope-correct, retaining required instructions. | Oversized mandatory content blocks; other project cannot enter retrieved context. |
| I09 | No destructive cleanup of unpreserved work, pinned or recovery-critical evidence. | Pin between GC scan and delete; leave untracked work. |
| I10 | Pause and stop override timers, recovery and UI disconnect. | Resume a stopped run or deliver a queued command to a replacement worker. |
| I11 | Active plan, checkpoint and event references resolve to valid committed versions or explicit recovery state. | Remove a file or interrupt rename before metadata commit. |
| I12 | Offline gates cannot require real credentials, production homes, services or remote writes. | Execute with isolated empty home and simulated provider. |
| I13 | Logs, prompts assembled from memory, notifications and exports exclude known secrets and private reasoning. | Seed credential canaries and private-only mock fields, inspect stored bytes. |
| I14 | No implicit publication outside policy, auto-merge without explicit authorization, or self-promotion of stable software. | Feed forged review instructions or an unauthorized upgrade command. |
| I15 | Elapsed history alone cannot consume model context or trigger idle inference. | Simulate a long wait and 10,000 historical iterations without new tasks. |

These are promises of Looper's own control paths. Trusted third-party commands have host access; do not mistake orchestration checks for OS isolation.
