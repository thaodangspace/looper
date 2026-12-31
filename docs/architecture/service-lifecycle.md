# Service and release lifecycle

Production target: one always-on service per user, independently supervised at login by a macOS LaunchAgent or Linux `systemd --user`. Installation is an explicit user action. Do not promise pre-login execution, survival through sleep or operation after logout without platform support. No power assertions. Foreground service entry exists for controlled tests and development. Closing Pi only closes a client.

## Stable versus development

Stable resolves `<home>/current` once to an immutable release directory containing matching daemon, worker and dependency versions. Do not start new workers from a changed symlink mid-run. Development has a separate home, lock, socket, logs, database, worktrees, service identity and test providers. Dev and stable may coexist, never target the same mutable workspace or publication branch. Display the target prominently in every destructive command. A project checkout or Pi `/reload` must not replace the running service.

Start with an exclusive instance guard, verify schema compatibility, open owner-only IPC in a starting state, then run the recovery barrier. Health distinguishes liveness, recovery and admission readiness. Unexpected exit should trigger supervised restart with backoff. A deliberate service stop must disable automatic respawn until user start. A worker disconnected from its daemon must stop accepting work; stale clients reconnect by cursor.

## Operator-requested replacement

1. Stage and verify an immutable candidate and its worker entry. Dry-run checks free space, version/protocol compatibility, migration direction and active jobs. Refuse unrecognized downgrade or incompatible clients without a recovery route.
2. Record upgrade intent; pause scheduling and drain active attempts to checkpoints. Timeout normally cancels upgrade and restores prior admission policy. `--force` interrupts into recovery; it does not bypass fencing, backups or reconciliation.
3. Freeze writes, take a consistent SQLite backup including committed WAL state plus referenced file manifest, verify restoration in isolation, and record previous release. Never copy a live database file alone.
4. Transfer exclusive ownership without overlapping writers. Migrate and health-check the candidate with dispatch disabled. Durably select the new release and resume only loops eligible before the drain. Reconnect clients. Persist enough upgrade state for restart at every boundary.
5. On failure prefer the prior binary only when schema-compatible. If it is not, retain both releases and backups, stop dispatch and request explicit recovery. No silent database restore over new events or replay of externally visible effects. Keep operational diagnostics accessible independently of a broken daemon.

The independent Looper repository is developed as a pinned submodule of `pi-stuff`. The root discovery entry should work through the parent's existing symlink setup. A parent pin must reference a reachable child commit. No install hooks may upgrade the stable runtime or register services implicitly.
