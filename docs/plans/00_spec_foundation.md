# M0 specification — Foundation

**Outcome:** An operator can start an isolated local service, query it from another process, disconnect, restart and obtain consistent state without configuring a model. No production code exists at the design baseline.

## Scope and contracts

- FND1: Eight strict ESM pnpm workspaces and dependency direction from [overview](../architecture/overview.md). Build reproducibly on Node 24 LTS. Probe SQLite transactions, WAL, foreign keys and FTS5. Fail clearly for unsupported builds. The shared version and binary paths are discoverable; no postinstall side effects.
- FND2: Validate the initial configuration subset (runtime home, instance identity, transport and storage limits). Explicit dev and test homes, no accidental fallthrough into stable. Model/UI packages need only buildable boundaries, not pretend implementations.
- FND3: One owner per home, independent foreground entry, ordered boot and graceful shutdown. No removal of a live socket. Health reports version, home identity, schema version, recovery stage and readiness. Owner-only endpoint, bounded requests, compatible hello and explicit unavailable/incompatible outcomes per [protocol](../architecture/protocol.md).
- FND4: Migrate a new SQLite database; reject newer or failed schemas without resetting it. Persist command hashes, receipts, events and outbox intents atomically. Provide replay-safe internal test mutation and cursor reads. No public generic SQL, arbitrary mutation or fake loop endpoint.
- FND5: `looper daemon status --json` via the typed client; foreground startup resolves a separately built daemon entry. No client owns daemon lifetime. Offline simulation and real socket/process tests share inspectable facts. No external network, API key or system service is required.

## Acceptance

| ID | Demonstration |
|---|---|
| A0.1 | Build all eight packages from frozen lockfile. Dependency negative control fails for a forbidden import. Typecheck and offline unit suites pass. |
| A0.2 | Run two clients with a short temp home; clients can disconnect and reconnect. A duplicate service cannot steal ownership. A second home remains independent. |
| A0.3 | Persist a mutation, interrupt before reply, resend identical key/body and observe exactly one receipt, event and logical effect. Payload conflict rejects. |
| A0.4 | Corrupt frames, slow reader, incompatible major and cursor gap cannot damage authoritative state. Verify stable exit codes and JSON output. |
| A0.5 | Reopen after interrupted migration and injected storage failure. Preserve prior records; refuse unsafe writes. F01–F04 pass. |

## Non-goals and handoff

No real Pi worker, loop scheduling, login service registration, GitHub adapter or dashboard. Deliver a build manifest, package boundaries, validated wire contracts, DAO primitives, initial offline suites and a disposable service fixture. Hand M1 the exact exports, migrations, runtime probes and tested launch commands. [Implementation](00_impl_foundation.md).
