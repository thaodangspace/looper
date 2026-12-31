---
title: Looper M0 foundation
milestone: M0
spec: 00_spec_foundation.md
status: completed
---
# M0 implementation plan

## Phase order

1. Toolchain and package fences → 2. Protocol and configuration → 3. Durable receipts → 4. Local service → 5. Typed status client → 6. Fault harness and release gate. All six phases are locked below. [Specification](00_spec_foundation.md) · [Offline evidence and limitations](../quality/m0-evidence.md).

## Cross-cutting rules

Use [AGENTS.md](../../AGENTS.md) and [package map](../architecture/overview.md). Work inside Looper from a committed docs baseline; one fresh child, independently verified commit and closed child per phase. Only listed sources/tests and their package barrels/manifests, necessary TypeScript project references and `pnpm-lock.yaml` for dependency changes. File lists use brace expansion; `P` below means `packages/`. Root tests are Vitest; `pnpm exec vitest run <file>` must run that file, not an empty suite. Preserve clean build and typecheck each phase. No service install, live APIs, Pi bootstrap or parent edits. Hand off exact names, tested commands, deviations and next dependencies. A phase is done only when its gate and stated negative controls pass.

## Phase 1 — Toolchain and ownership fences

Locked at: d1216a3f142f4c7844d62e64c3ce44004e785c9b — 2026-12-31

Objective: establish reproducible strict builds and executable tests. Depends on: committed documentation only. Read [testing](../quality/testing-strategy.md).

Files: `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `.gitignore`, `tsconfig{,.base}.json`, `vitest.config.ts`, `P/{core,protocol,daemon,worker,client,cli,tui,pi-extension}/{package.json,tsconfig.json,src/index.ts}`, `tests/unit/boundaries.test.ts`.

Steps:
1. Pin an available pnpm 10 patch and compatible TypeScript, Node 24 types and Vitest. Use ESM, strict NodeNext, buildable composite projects, declarations, deterministic `dist` exports, common version and private packages. Ignore generated output only. Do not declare a working Pi extension yet.
2. Implement root `build`, `typecheck` and `test` (offline unit glob only). Allow running individual test paths from every suite. Add a graph check over manifests and source imports including relative cross-package paths. Test a synthetic forbidden `core → daemon` and a legal edge. Empty packages export no fake APIs.
3. Record the runtime capability test for `node:sqlite` with an in-memory FTS5 table. Build from the frozen lockfile without requiring global packages beyond Node and pnpm.

Verification: `pnpm install --frozen-lockfile && pnpm build && pnpm typecheck && pnpm test` — eight projects build, forbidden dependency fixture rejected and runtime probe passes (A0.1). Deliver locked toolchain and exports.

## Phase 2 — Wire format and home resolution

Locked at: dc27bbdefdd4f171df419c38c76af79437b27bb2 — 2026-12-31

Objective: validate identity and data before effects. Depends on: 1. Read [protocol](../architecture/protocol.md) and [configuration](../architecture/configuration.md).

Files: `P/protocol/src/{frames,messages,errors}.ts`, `P/daemon/src/config.ts`, `tests/unit/{protocol,config}.test.ts`.

Steps:
1. Define validated v1 `hello`, `daemon.status`, `events.subscribe`, result/error and event envelopes. Export `decodeFrame`, `encodeFrame` and incremental `FrameReader` with byte caps, split UTF-8 and multiple-frame handling. Reject invalid directions and unsupported major versions.
2. Define `resolveConfig` for explicit instance/home, `LOOPER_HOME`, dev/stable defaults and the M0 YAML subset; keep file access outside core. Validate unknown keys and absolute resolved paths. Require a temporary explicit test home. Do not expose secrets in errors.
3. Exercise fragmented and oversized lines, invalid JSON, conflicting installation identity and configuration precedence. No socket binding yet.

Verification: `pnpm build && pnpm exec vitest run tests/unit/protocol.test.ts tests/unit/config.test.ts` — malformed data rejected, valid round trips stable. Deliver DTO and configuration contracts.

## Phase 3 — Transactions and replay

Locked at: 557e6d68223b208f2c7187a150a464065b14bed3 — 2026-12-31

Objective: provide single-writer primitives before networking. Depends on: 2. Read [persistence](../architecture/persistence.md).

Files: `P/daemon/src/storage/{database,migrations,receipts,events,outbox}.ts`, `tests/integration/storage.test.ts`, `tests/support/home.ts`, root `package.json`.

Steps:
1. Add `openStore` with WAL, foreign keys, explicit transactions and numbered schema migration for metadata, receipts, ordered events and unique outbox intents. Reject unknown newer versions. No fallback that discards existing data.
2. Implement `applyOnce(scope,key,payload,transition)` with canonical payload comparison, receipt-first lookup, rollback and bounded `readEvents(after,limit)` with gap detection. Run the synchronous transition only under the writer. External effect execution is not part of the transaction.
3. Add `test:integration` and disposable home helper. Test reopen, conflicting replay, interrupted writes and prior data surviving simulated migration failure. Internal test mutation only, not a public endpoint.

Verification: `pnpm build && pnpm exec vitest run tests/integration/storage.test.ts` — duplicate receipt has one event/intent, conflicting payload fails (A0.3). Deliver the store and migration convention.

## Phase 4 — Single-owner service

Locked at: db2afc9f752a0396ee58c8514b180e0456bcb041 — 2026-12-31

Objective: boot, recover and serve a bounded Unix socket. Depends on: 3. Read [service lifecycle](../architecture/service-lifecycle.md).

Files: `P/daemon/src/{main,owner,server,health}.ts`, `tests/support/daemon.ts`, `tests/support/raw-client.ts`, `tests/integration/daemon.test.ts`.

Steps:
1. Export `startDaemon` and foreground entry. Acquire exclusive home ownership before migration or socket cleanup; demonstrate that process death releases ownership and a stale path cannot remove a live endpoint. Refuse unsafe permissions. Open store and expose starting versus ready status.
2. Serve hello/status/events via v1. Per-connection frame/queue bounds, gap responses, no shared reader state. Drain on termination signals, close database/socket, release only owned resources. Keep owner through cleanup.
3. Use a test-only raw client until the typed client exists. Test subprocess lifecycle with readiness barriers, competing starts, stale socket recovery, two independent homes, concurrent clients, malformed inputs and a slow consumer. Teardown processes even on failure.

Verification: `pnpm build && pnpm exec vitest run tests/integration/daemon.test.ts` — F01/F04 and A0.2/A0.4 service behavior proven. Deliver start/stop fixture and health schema.

## Phase 5 — Client and CLI

Locked at: 629603f0d357b5055b932a53311fa16f4fa970e6 — 2026-12-31

Objective: observe the running daemon from an independent terminal. Depends on: 4. Read [interaction](../architecture/interaction.md).

Files: `P/client/src/{connection,client}.ts`, `P/cli/src/{main,daemon,output}.ts`, `scripts/manifest.mjs`, root `package.json`, `tests/integration/cli.test.ts`.

Steps:
1. Export `createClient` with handshake, deadline, request correlation, status, cursor subscription and close. On disconnect surface unknown outcomes rather than guessing. Do not import daemon internals.
2. Emit a versioned build manifest for CLI and service entries. Register `looper` bin. Implement `daemon run --foreground` by resolving the separate service executable and `daemon status --json` via the client. Document nonzero exit distinctions in help. Client exit must not terminate the service.
3. Launch built binaries with explicit temp home, assert JSON shape, diagnostics on stderr, unavailable/major mismatch behavior, reconnect and event deduplication after restart.

Verification: `pnpm build && pnpm exec vitest run tests/integration/cli.test.ts && pnpm test` — no database import in clients; status works independently and unavailable fails clearly. Deliver executable entry manifest.

## Phase 6 — Determinism and faults

Locked at: c92f900144b947a9c643d7270923c70b59005b23 — 2026-12-31

Objective: prove recovery interfaces for M1. Depends on: 5. Read [failure matrix](../quality/failure-scenarios.md).

Files: `P/core/src/{clock,effects}.ts`, `tests/support/{virtual-clock,barriers,simulation}.ts`, `tests/simulation/foundation.test.ts`, `tests/chaos/foundation.test.ts`, root `package.json`, `docs/quality/m0-evidence.md`.

Steps:
1. Supply injectable time, IDs and effect descriptions plus a seeded event interpreter. Add `test:simulation` and `test:chaos`. Use explicit test-only barriers in test composition, never a public production fault command.
2. Reproduce F01–F04 across suites. Kill a storage fixture after durable commit before response; replay key. Inject failed transaction/migration and simulate full disk. Require no lost prior receipts, stranded owner or live endpoint deletion. Compare seeded event traces across two runs.
3. Record actual versions, commands, limitations, public APIs, measured outcomes and pending platform coverage. Audit FND1–FND5. If M1 references drifted, report precise changes for a separate reviewed documentation update before proceeding. Do not edit M1 within this phase.

Verification: `pnpm build && pnpm typecheck && pnpm test && pnpm test:simulation && pnpm test:integration && pnpm test:chaos` — A0.1–A0.5 green offline. Deliver M0 evidence and a stable local service fixture.
