# Local protocol

The daemon is the only command authority. Clients connect to `<home>/looper.sock` (Unix domain socket, owner-only home and socket); worker traffic uses a separate parent/child channel. This is local user isolation, not protection against a hostile same-user process. Never open a network listener by default.

## Version 1 design

UTF-8 newline-delimited JSON for clients, bounded frames (initial ceiling 1 MiB), schema validated both ways. Child IPC uses structured messages with the same validation and size policy. Bulk content travels by opaque registered references. First exchange `hello` with supported majors, client type, installation identity and optional replay cursor. Select a shared major and capabilities or reject before mutation. Check dev/stable identity. Propose additive optional fields only within a compatible version.

```json
{"v":1,"id":"req-7","kind":"command","method":"loop.pause","key":"pause-17","params":{"loopId":"lp1","expectedRevision":9}}
```

Response echoes request ID and returns either a validated result (including accepted revision) or `{code,message,retryable,details}` as `error`. Use `INVALID_INPUT`, `NOT_FOUND`, `CONFLICT`, `UNAVAILABLE`, `INCOMPATIBLE`, `BLOCKED`, `GAP`, `INTERNAL`. Do not report `PAUSED` when only `PAUSING` was accepted. CLI JSON emits one result per request on stdout, diagnostics on stderr, nonzero on errors; subscriptions stream records.

| Family | Examples | Result semantics |
|---|---|---|
| Discovery | `daemon.status`, `loop.list`, `loop.inspect` | Snapshot with revision and last included sequence. |
| Creation | `loop.preview`, `loop.start`, `loop.amend` | Preview digest or durable intent. Bind confirmation to resolved content; reject stale previews. |
| Control | `loop.pause`, `loop.resume`, `loop.stop`, `loop.steer` | Persisted intent and target. Later events distinguish delivered, applied, rejected and expired. |
| Observation | `events.subscribe`, `trace.read`, `artifact.read` | Cursor, bounded pagination, filters, redacted output. |
| Child | `ready`, `assign`, `heartbeat`, `observation`, `usage`, `handoff`, `abort`, `settled` | Validate assignment ID, worker identity, epoch and sequence; reject wrong direction and stale authority. |

A mutation key is unique within installation and operation scope. In a transaction, check existing receipt **before** optimistic version tests; same normalized payload replays the result, different payload conflicts. Retain receipts or tombstones through supported retry windows. A timed-out client queries or reuses the same key, never blindly creates a new operation. Unknown outcomes require reconciliation.

Events carry monotonically increasing sequence, type, timestamp and correlation IDs. Subscribe after the snapshot cursor; acknowledge highest applied sequence. Reconnect can duplicate events, so deduplicate by sequence. If a cursor predates retention, return `GAP` and resnapshot. Bound outbound queues; disconnect slow readers rather than delaying commits. No client may query SQLite directly.
