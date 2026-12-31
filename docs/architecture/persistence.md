# Persistence, recovery and retention

One writer per home. Acquire exclusive process ownership before touching sockets or migrating. Use a kernel-held lock or equivalent verified single-owner mechanism; a path or PID file alone is insufficient. Use `node:sqlite`, foreign keys, WAL, explicit durability settings and versioned forward migrations. Test the shipped runtime for required features. Keep synchronous transactions short and bounded. Never hold a transaction across inference, Git, file streaming or network calls.

```text
<home>/looper.db                  authoritative orchestration + event ledger
       looper.sock                live IPC only
       releases/<version>/        immutable stable binaries and dependencies
       current                    selected release
       backups/                   consistent database and file manifests
       runs/<loop-id>/workspace/  integration worktree
                      worktrees/  isolated parallel work
                      checkpoints/ artifacts/ sessions/ logs/
                      contract.md plan.md memory.md  (rebuildable views)
```

## Commit protocol

1. In one transaction compare owner/revision, record the state change, command receipt, event and uniquely keyed effect intent. Dispatch after commit. Consumers may see intents more than once.
2. Journal `pending → executing → observed → reconciled` or `uncertain`. Separate requested effect, external identity and observations. Never assume the absence of an acknowledgement implies absence of an effect.
3. For checkpoint files write to a unique temporary file on the destination filesystem, flush, rename, sync directory where supported and register digest, bytes, workspace refs and manifest in SQLite. Commit the checkpoint pointer, handoff, usage reconciliation and task transition together. Preserve the previous complete manifest until verified. Interrupted staging is not a checkpoint.
4. Keep a reference to the workspace HEAD, tracked changes, staged state and recoverable untracked outputs. Do not silently omit evidence needed to reconstruct work. Explicitly flag files unsuitable for capture; preserve their workspace. No automatic destructive clean or reset.

## Restart barrier

Acquire ownership, validate schema, verify referenced manifests, classify leases and process identities, contain stale writers, inspect actual effects, reconcile reservations and rebuild queues. Fence old generations in the database **and** ensure previous writers are gone before reusing a filesystem. Quarantine uncertain workspaces. Honor persisted pause and stop. Recovery agent receives bounded evidence and recommends resume, restore a known safe isolated snapshot, or block; daemon validates the recommendation. Never promote a missing manifest as healthy.

| Effect | Evidence before continuation |
|---|---|
| Read or repeatable local check | Reissue only if known safe; record a new attempt. |
| Workspace edit or commit | Inspect index, diff, untracked files, HEAD, parent and tree. Preserve conflicting edits. |
| Push, PR, merge | Read remote branch, PR identity and merge state. Match expected head and intent before recording success. |
| Migration, deploy or unknown tool | Look for authoritative operation receipts or inspect destination. If outcome is unknowable, block. |

Do not claim exact journaling of arbitrary trusted shell internals. Unknown side effects in an interrupted tool need conservative treatment. SQLite cannot guarantee exactly-once execution outside itself.

## Retention defaults

Keep contracts, task summaries, aggregate usage and curated verified knowledge by default. Preserve decision history with consolidation and invalidation. Detailed traces and redacted transcripts: 30 days; raw tool outputs and daemon logs: 14 days; temporary artifacts and superseded checkpoints: 7 days; completed safe worktrees: 3 days. Store large raw output separately from transcripts so expiry leaves an explicit missing-payload marker.

Proposed defaults: 20 GB allowance, 10 GB free-space floor, cleanup at 85% toward 70%, daily scan. Pinning, active leases, evidence references, recovery points, unpublished work and upgrade backups outrank age and pressure. Estimate by actual owned storage; never prune the user's primary Git checkout. Dry-run lists candidates, reasons and bytes. Recheck references and leases at deletion, journal tombstones, compress first, then expire safe objects. If nothing is safe, pause affected work and surface a local alert; resume only after rechecking available space. Test recovery from interruption mid-GC.
