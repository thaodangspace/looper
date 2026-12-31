# M0 foundation evidence

Status: **M0 offline gates passed with limitations** on candidate
`c92f900144b947a9c643d7270923c70b59005b23` on 2026-12-31. The Pi plan-runner
parent independently verified each phase and the clean candidate. A separate
read-only review covered the diff from `028e33f` through `c92f900`. This is
not approval for self-hosting, installation, publication or promotion.

## Candidate verification

The verifier used a local independent clone (`--no-local`, detached at the
full SHA above, origin removed), with empty Git status before and after the
run. The initial clone had no `node_modules` or compiled CLI. The source
checkout and its pending Phase 6 documentation lock were not used as test
inputs. The verifier started with an empty environment, disposable HOME,
Looper home, Pi directories and temporary directory, disabled package
lifecycle scripts, and used the local pnpm store offline (50 packages reused,
zero downloaded). The host harness was Pi 1.12.0; Looper did not load Pi.

All seven commands below exited 0. All eight workspace entry points and
corresponding declarations were independently checked after the build.
72 tests passed, none skipped. Elapsed times are wall seconds measured with
`/usr/bin/time -p` from 06:55:09 to 06:55:25 UTC.

| Command | Wall | Observed result |
|---|---:|---|
| `pnpm install --frozen-lockfile` | 0.34 s | Locked dependencies; pre-build bin warning described below |
| `pnpm build` | 4.34 s | Clean compile, executable and manifest |
| `pnpm typecheck` | 4.20 s | Strict project checks |
| `pnpm test` | 0.67 s | 23 unit tests |
| `pnpm test:simulation` | 0.55 s | 8 simulation tests |
| `pnpm test:integration` | 4.37 s | 36 integration tests |
| `pnpm test:chaos` | 1.09 s | 5 chaos tests |

Lockfile SHA-256: `3c6d65c34daee5737fe52b606a2610b71d6cd152c50344fcb489f728ca5824d9`.
Local, temporary artifacts outside the clone: `qualification.log` (SHA-256
`d58e301ef4a80d33081004be3c02a00b5755b28cd5200e9f8c2292b072c0925f`),
`bin-check.log` and `review-checks.log` under `/tmp/looper-m0-check-0EDAQ0/`.
The committed evidence and replay commands do not depend on those files.

## Phase 6 provisional inputs

- Base SHA: `629603f0d357b5055b932a53311fa16f4fa970e6`
- Provisional changed-path digest (implementation, tests and root manifest,
  excluding this evidence file and the parent's untouched lock edit):
  `sha256:8b2be29d5bf55a9cc008579804acac8f177a559906690ac13a018b606d2233d0`
- Digest algorithm: sort the paths below; for each path update SHA-256 with
  `<path>\0<sha256(file bytes)>\n`; take the final hex digest. This file cannot
  be inside its own digest and `docs/plans/00_impl_foundation.md` was already
  dirty from the parent Phase 5 lock edit and was left unchanged.

Changed Phase 6 paths:

- `package.json` (added `test:simulation` and `test:chaos`)
- `packages/core/src/clock.ts`
- `packages/core/src/effects.ts`
- `packages/core/src/index.ts`
- `tests/support/barriers.ts`
- `tests/support/simulation.ts`
- `tests/support/virtual-clock.ts`
- `tests/simulation/foundation.test.ts`
- `tests/chaos/foundation.test.ts`
- `docs/quality/m0-evidence.md` (this file)

No core manifest, TypeScript reference or `pnpm-lock.yaml` change was needed.
The working-tree measurements below preceded the independent clean candidate
run above. Neither verification used a real provider, external network,
credentials, Pi bootstrap, production home or installed service.

## Measured environment

Measured on 2026-12-31 in this checkout with `export PATH="/opt/homebrew/opt/node@24/bin:$PATH"`:

| Component | Actual value |
|---|---|
| OS | macOS 27.0.1 (build 26A434), Darwin 27.0.0 arm64 |
| Node | v24.22.1 (Node 24 LTS baseline) |
| pnpm | 10.33.2 (`packageManager` pin `pnpm@10.33.2`) |
| TypeScript | 6.0.3 |
| `@types/node` | 24.19.5 |
| Vitest | 4.1.12 |
| `zod` | 4.6.7 |
| `yaml` | 2.9.1 |
| `node:sqlite` SQLite | 3.54.1 |
| Workspace version | `0.0.0` across all eight private `@looper/*` packages |

`node:sqlite` probes passed for in-memory FTS5 and for WAL, rollback and
enforced foreign keys. No database is used by clients or core.

## Public interfaces

### New `@looper/core` surfaces (Phase 6)

`packages/core/src/clock.ts`:

- `Clock`: `now(): Date` (injected wall clock) and `monotonicMs(): number`
  (non-negative, finite, non-decreasing injected monotonic milliseconds).
- `IdSource`: `next(prefix?: string): string`.
- `createSeededIds(seed: number): IdSource`: deterministic 32-bit LCG ID source
  (`seed` must be a safe integer in `0..0xffffffff`); default prefix `id`;
  prefix format `^[a-zA-Z][a-zA-Z0-9._:-]{0,31}$`; output format
  `<prefix>-<state-base36>-<sequence-base36>`. Invalid seeds/prefixes throw
  `RangeError`. It reads no ambient randomness or clock.

`packages/core/src/effects.ts`:

- `MAX_INTERPRETER_STEPS = 100_000`, `MAX_INTERPRETER_QUEUE = 10_000`.
- `describeEffect({ key, kind, payload }): EffectDescription`: `key` and `kind`
  must match `^[a-zA-Z0-9._:-]{1,128}$`; `payload` is required (not
  `undefined`); exact keys only; returns a frozen shallow description. No I/O.
- `runEventInterpreter<State>(options): InterpreterResult<State>`:
  required `seed` (`0..0xffffffff`), `maxSteps` (`1..100_000`), `clock`, `ids`,
  `initialState`, `initialEvents` (array, max `10_000`), synchronous
  `interpret(state, event, controls)`; optional `verify(state, event, step)`
  invariant hook run after every transition. Outcomes return
  `{ state, summary, status?: "continue" | "done" | "blocked", events? }`.
  Errors: unknown option keys, invalid seed/limits/clock/IDs/events/outcome,
  non-monotonic or negative monotonic time, invalid wall `Date`, event queue
  overflow and invalid random bounds throw `RangeError`; `verify` errors
  propagate.
- `InterpreterResult<State>`: `{ seed, status: "done" | "blocked" |
  "step-limit", steps, state, trace, pendingEvents }`.
- `ReplayTraceEntry`: `{ step (1-based), type, effectKey? , summary, at
  (injected wall ISO timestamp), elapsedMs (injected monotonic offset) }`.
  Payloads and `data` are deliberately absent from the minimal trace. The
  interpreter exposes deterministic `controls.nextInt(maxExclusive)` accepting
  an integer `maxExclusive` in `1..0xffffffff` and returning an integer in
  `[0, maxExclusive)`; caller code can use injected IDs/time.

Type exports from `@looper/core`: `Clock`, `IdSource`, `EffectDescription`,
`EffectInput`, `InterpretedEvent`, `InterpreterControls`, `InterpreterOptions`,
`InterpreterOutcome`, `InterpreterResult`, `InterpreterStatus`,
`ReplayTraceEntry`.

### Existing M0 surfaces (verified against source before extending)

| Package | Public names and defaults |
|---|---|
| `@looper/protocol` | `encodeFrame`, `decodeFrame`, `FrameReader(sender,maxBytes)`, `MAX_FRAME_BYTES=1048576`, `validateFrame`, `negotiateHello`, `assertInstallation`, `installationSchema`, `defaultInstallationId`, `ProtocolError`; v1 frames are LF-delimited UTF-8 JSON with byte caps and direction validation. |
| `@looper/daemon` | `resolveConfig(options)` / `ConfigError` (`ResolvedConfig`: canonical `home`, `installation {instance, installationId}`, `storage {maxBytes: 20_000_000_000, minFreeBytes: 10_000_000_000}`, `transport {maxFrameBytes: 1_048_576, maxQueueBytes: 8_388_608}`, `schemaVersion: 1`, field `origins`, `digest`; bounded YAML subset with optional `config.yaml` pin); `openStore(home, {clock, faults?, migrations?})` / `StoreError` (`DEFAULT_READ_LIMIT=100`, `MAX_READ_LIMIT=500`); `Store.applyOnce(scope,key,payload,transition)` returns `ApplyResult<T>` with `replayed`; `TransitionContext` exposes `revision`, `lastSequence`, `expectRevision`, `getMetadata`, `setMetadata`, `emit`, `enqueue`; `Store` exposes `health`, `readEvents(after=0,limit=100)`, `readReceipt`, `listOutbox(limit=100)`, `getMetadata`, `close`; `STORE_MIGRATIONS`, `STORE_SCHEMA_VERSION=1`; `startDaemon(config, {clock?, recoveryBarrier?, signal?})` returns `DaemonHandle {home, socketPath, version, installation, status(), close()}`; `DAEMON_VERSION`, `OWNER_LOCK_FILE="looper.lock"`, `SOCKET_FILE="looper.sock"` (the `.looper.tmp` staging pathname is internal and not exported). WAL, `synchronous=FULL`, foreign keys on, busy timeout 5000 ms; mutations are synchronous, max 64 events/intents per mutation, canonical payload hashing and receipt-first replay; `faults` hooks `beforeCommit`, `afterCommit`, `migration` are test/host injection only and never exposed as a protocol command. |
| `@looper/client` | `createClient({socketPath, installation, client?, deadlineMs?, maxFrameBytes?, maxQueuedEvents?})` returns `LooperClient {status, subscribe, reconnect, close, connected, closed, socketPath, installation}`; `client` is optional (default `"cli"`; allowed `cli`, `tui`, `pi-extension`, `test`); `DEFAULT_REQUEST_DEADLINE_MS=5000`, `MAX_REQUEST_DEADLINE_MS=60000`, `DEFAULT_MAX_QUEUED_EVENTS=256`, `MAX_QUEUED_EVENTS=4096`, `ClientError`. Client is typed client-only, no daemon imports. |
| `@looper/cli` | `runCli`, `CLI_EXIT_CODES {OK:0, USAGE:2, UNAVAILABLE:10, INCOMPATIBLE:11, DEADLINE:12, REMOTE:13, INTERNAL:14}`; `packages/cli/dist/build-manifest.json` has `manifestVersion: 1` and `entries.cli` plus `entries.daemon` resolving `../../daemon/dist/main.js`; bin `looper` points to `./dist/main.js`. |
| `@looper/tui`, `@looper/worker`, `@looper/pi-extension` | Buildable empty boundaries only; no pretend implementations. |
| Test support | `tests/support/virtual-clock.ts`: `createVirtualClock({start?, monotonicStart?})` default wall `2026-01-01T00:00:00.000Z`, monotonic `0`, methods `now`, `monotonicMs`, `advance(ms)`, `setWall(value)`, `snapshot()`. `tests/support/barriers.ts`: `deferred<T>()`, `createGate()` explicit test-only gate (`entered`, `released`, `enter`, `release`); no production fault command. `tests/support/simulation.ts`: `runOwnershipSimulation`, `runProtocolSimulation`, `runSeededStoreHistory`, `assertLedgerSnapshot`, `spawnStorageFixture` (bounded validated stdin/stdout JSON IPC, max 4096-byte config/line/stderr, one barrier line, sanitized `PATH`/`HOME`/`TMPDIR`/`LANG` environment, fixed inline script importing built `packages/daemon/dist/index.js`, `SIGKILL` cleanup). |

### Launch examples (disposable test instance only)

```sh
export PATH="/opt/homebrew/opt/node@24/bin:$PATH"
home="$(mktemp -d /tmp/looper-demo-XXXXXX)"
chmod 700 "$home"
node packages/cli/dist/main.js --help
node packages/cli/dist/main.js daemon run --foreground --instance test --home "$home"
# from another terminal, or after backgrounding only in a disposable fixture:
node packages/cli/dist/main.js daemon status --json --instance test --home "$home"
```

The foreground command resolves the separately built daemon entry through the
build manifest; closing the CLI status process never stops the daemon. Test
instance paths must be explicit existing temporary directories. Pass the same
absolute path in the second terminal. Stop the foreground process with Ctrl-C
and remove only the disposable directory you created. See `--help` for exits.

On a clean install, pnpm warns that it cannot link `looper` because the
compiled entry does not exist yet. Use `packages/cli/dist/main.js` directly
after the build, or repeat `pnpm install --frozen-lockfile` after building
for the local shim. The verifier checked both the executable and the relinked
`pnpm exec looper --help`. No postinstall script creates the binary.

## Migration convention

`STORE_MIGRATIONS` is an ordered list of `{version, name, up(db)}` entries with
consecutive versions starting at 1, unique names matching
`^[a-zA-Z0-9._:-]+$` (max 128 chars), and synchronous `up` functions.
`STORE_SCHEMA_VERSION` is the last migration version. Opening a store reads
`PRAGMA user_version`; an existing schema validates `schema_migrations(version,
name)` matches the supported history exactly. Each pending migration runs in
`BEGIN IMMEDIATE` / `COMMIT` with rollback on any failure; DDL, history row and
`user_version` commit together. A newer version than the binary supports is
refused with `SCHEMA_NEWER` without resetting data; failed migrations return
`MIGRATION_FAILED` and leave prior records/schema openable. Migrations must be
append-only; never edit shipped migration `up` functions or delete data during
upgrade. Test-only `faults.migration` hooks run before/after `up` for fault
injection and are not a public endpoint. M0 schema version 1 contains
`metadata`, `receipts`, `events` and `outbox` (`STRICT` tables, unique outbox
keys, ordered event sequence, receipt primary key `(scope, key)`).

## Provisional working-tree measurements and replay inputs

All commands were run from the repository root with Node 24.22.1 on the host
above. Wall times are `/usr/bin/time -p real`; Vitest durations are from the
runs below. Counts are actual passed tests, no skipped mandatory tests; the
Vitest reporter fails empty files and any skipped test.

| Command | Result | Tests / files | Wall | Vitest duration |
|---|---|---|---|---|
| `pnpm build` | pass | 8 packages + manifest | 0.27 s (incremental) | n/a |
| `pnpm typecheck` | pass | `tsc -b --force` | 4.10 s | n/a |
| `pnpm test` | pass | 23 tests / 3 files | 0.60 s | 305 ms |
| `pnpm test:simulation` | pass | 8 tests / 1 file | 0.51 s | 215 ms |
| `pnpm test:integration` | pass | 36 tests / 3 files (storage 9, daemon 11, cli 16) | 4.50 s | 4.21 s |
| `pnpm test:chaos` | pass | 5 tests / 1 file | 1.13 s | 828 ms |

The exact verification chain run was:

```sh
pnpm build && pnpm typecheck && pnpm test && pnpm test:simulation && pnpm test:integration && pnpm test:chaos
```

All six commands exited 0; total passed tests 72 (unit 23, simulation 8,
integration 36, chaos 5). The independent monotonic probe
(`node --input-type=module` with `times=[0,10,5]` expecting `/monotonic/`)
passed after comparing each sample to its predecessor rather than the start. Seeds recorded by the new deterministic tests:
`createSeededIds` equality check seeds 7 and 8; interpreter replay/step tests
seeds 9 and 10 (and negative invalid seeds); F01 simulation seeds 1 and 2;
F02 simulation seeds 7 and 11 with 24 steps; F04 simulation seeds 5 and 6;
F03 simulation uses fixed virtual time starting `2026-03-01T00:00:00.000Z` and
explicit deterministic operations without a PRNG. Chaos fixtures use fixed
injected clocks (`new Date(0)` for the fixture and `2026-01-01T00:00:00.000Z`
plus 1000 ms increments for the daemon cases), no ambient time/randomness, no
timers or sleeps. `Atomics.wait` appears only inside the test-only child
fixture barrier script to block after signaling until the parent sends
`SIGKILL`.

New Phase 6 test names:

- `tests/simulation/foundation.test.ts`:
  `injects wall and monotonic time and deterministic IDs`,
  `validates and freezes declarative effect descriptions`,
  `seeded interpreter bounds steps and emits deterministic minimal traces`,
  `rejects backward monotonic samples above baseline and accepts equal readings`,
  `F01: seeded contenders keep one owner and preserve live endpoints`,
  `F02: seeded command histories replay exactly and reject conflicts`,
  `F03: failed transactions, migration failure and full disk preserve prior state`,
  `F04: malformed, oversized, incompatible and slow traffic preserve ledger`.
- `tests/chaos/foundation.test.ts`:
  `F01: explicit test gate holds recovery without sleeps`,
  `F01: killed owner releases ownership and live replacement endpoints survive`,
  `F02: killed storage fixture replays committed mutation once and rejects conflict`,
  `F03: interrupted migration, failed transaction and full disk preserve prior records`,
  `F04: malformed, oversized and incompatible frames leave real daemon state intact`.

Negative controls included: different seed changes traces; `maxSteps` returns
bounded `step-limit`; blocked status returns without draining; invalid
seed/limits/clock/queue overflow/verify failure and backward monotonic samples
above baseline throw while equal readings are accepted with elapsed time
relative to the initial reading; faulty live-endpoint
cleanup fails the F01 invariant; faulty queue bound fails the F04 invariant;
tampered ledger snapshot (duplicate/non-contiguous sequence, changed counter,
mismatched correlation) fails `assertLedgerSnapshot`; the `beforeCommit` kill
fixture proves the commit barrier boundary is real (no receipt/event/outbox
before commit, exactly one after); failed migrations/rollback attempts show
prior records survive; malformed/oversized/incompatible frames leave durable
state unchanged.

## Acceptance audit

### FND1–FND5

| ID | Verified M0 behavior | Evidence |
|---|---|---|
| FND1 | Clean frozen install, offline build/typecheck/unit fences and SQLite capability probes passed. | `tests/unit/boundaries.test.ts` (8 tests: manifest/source graph, core→daemon negatives, Pi SDK/SQLite fences, FTS5, WAL/FK/rollback), `tests/unit/protocol.test.ts`, `tests/unit/config.test.ts`, `pnpm build`, `pnpm typecheck`. |
| FND2 | Explicit instance/home/config validation with dev/test/stable separation, YAML subset, identity pin, limits and digest. | `tests/unit/config.test.ts` and `tests/integration/cli.test.ts` configuration identity cases; `packages/daemon/src/config.ts`. |
| FND3 | One kernel/SQLite home owner, independent foreground entry, startup/recovery barrier, owner-only Unix socket and WAL-backed store, health/recovery stage and bounded v1 protocol; F01/F04 proven. | `tests/integration/daemon.test.ts`; new chaos F01/F04 tests; `packages/daemon/src/{owner,server,main,health}.ts`. |
| FND4 | Versioned migrations, atomic receipts/events/outbox, canonical payload hashes, receipt-first replay, conflict/rollback/gap behavior; test-only mutation only. | `tests/integration/storage.test.ts`; new simulation F02/F03 and chaos F02/F03 tests. |
| FND5 | `daemon status --json` through typed client, foreground launch resolves separately built daemon manifest, no client ownership; offline simulation/socket/process facts without network/keys/services. | `tests/integration/cli.test.ts` (16 tests including manifest/tamper, status, reconnect, foreground, config pin, client deadlines/overflow/close-during-reconnect); new simulation/chaos suites. |

### A0.1–A0.5

| ID | Status | Evidence |
|---|---|---|
| A0.1 | Green: the clean candidate built all eight packages from the frozen lockfile, forbidden dependency fixtures rejected, unit suites and SQLite probes passed. | `pnpm build && pnpm typecheck && pnpm test`; `tests/unit/boundaries.test.ts`. |
| A0.2 | Green: two clients reconnect, duplicate service cannot steal ownership, second home isolated. | `tests/integration/daemon.test.ts` `A0.2: independent homes and concurrent clients isolate reads and reconnect`; CLI client reconnect cases; chaos F01 ownership cases. |
| A0.3 | Green: durable commit survives lost reply/reopen or real `SIGKILL` after commit; identical replay exactly once, conflicting payload rejects. | `tests/integration/storage.test.ts` `A0.3: replays a committed mutation after a lost reply and reopen exactly once`; new simulation F02; new chaos F02 (including pre-commit negative control). |
| A0.4 | Green: malformed/oversized/incompatible/slow frames and cursor gaps cannot mutate state; stable CLI exits and JSON output. | `tests/integration/daemon.test.ts` F04 + A0.4 cases; `tests/integration/cli.test.ts` status/client exit cases; new simulation F04; new chaos F04 real subprocess cases. |
| A0.5 | Green: interrupted migration, failed migration/transaction/full-disk injection preserve records and refuse newer/unsafe writes; F01–F04 pass. | `tests/integration/storage.test.ts` migration/rollback cases; new simulation F03; new chaos F03 (real killed migration subprocess + raw SQLite counts); F01–F04 matrix below. |

### F01–F04 fault matrix

| ID | Prior proven integration reference | Phase 6 simulation | Phase 6 chaos / durable observation |
|---|---|---|---|
| F01 | `daemon.test.ts` `F01: competing starts keep exactly one owner and never remove the live endpoint`, `F01: process death releases ownership and a stale socket is recovered`, `F01: closing a daemon preserves a live replacement endpoint and unrelated files` | `F01: seeded contenders keep one owner and preserve live endpoints` (invariants after each transition; faulty-cleanup negative control) | `F01: explicit test gate holds recovery without sleeps`; `F01: killed owner releases ownership and live replacement endpoints survive` (real SIGKILL, exit 3 contender, stale recovery, replacement inode preserved, post-restart durable status). |
| F02 | `storage.test.ts` `A0.3: replays a committed mutation after a lost reply and reopen exactly once` | `F02: seeded command histories replay exactly and reject conflicts` (real store + virtual clock; two identical traces; tampered snapshot negative controls) | `F02: killed storage fixture replays committed mutation once and rejects conflict` (real child SIGKILL after `afterCommit` barrier; reopen actual SQLite; same-key replay and conflicting payload; `beforeCommit` kill negative control proves no commit). |
| F03 | `storage.test.ts` interrupted transition/before-commit/disk-full and migration failure/newer cases, `a failed initial migration rolls back cleanly and remains openable`; `daemon.test.ts` partial boot recovery/newer schema | `F03: failed transactions, migration failure and full disk preserve prior state` (deterministic virtual clock, two equal runs, prior records preserved) | `F03: interrupted migration, failed transaction and full disk preserve prior records` (real child killed in migration transaction; raw `PRAGMA user_version`/`sqlite_master`/row counts; rollback/full-disk/migration failure/newer schema checks). |
| F04 | `daemon.test.ts` `F04: malformed, oversized, incompatible and out-of-order frames reject only the offender`, `A0.4: cursor gaps return GAP with retention details without changing state`, `F04: a slow event consumer is disconnected while a healthy client continues` | `F04: malformed, oversized, incompatible and slow traffic preserve ledger` (actual protocol encode/decode/`FrameReader`; bounded queue invariant; faulty-queue negative control) | `F04: malformed, oversized and incompatible frames leave real daemon state intact` (real daemon subprocess with 1024-byte frame/4096-byte queue config; healthy client rechecked; durable store untouched; slow-reader real socket case reused by reference above). |

All mandatory tests are non-empty and non-skipped; no gate was replaced by a
success-only placeholder.

## Limitations and pending coverage

The final read-only review identified four follow-ups, none classified as
blocking the scoped M0 gates. Any implementation change requires a new
candidate run.

- **Shutdown**: use `SIGINT` or `SIGTERM` to drain. The CLI forwards `SIGHUP`,
  but the daemon does not handle it gracefully. A separate disposable probe
  observed launcher exit 1 and a stale socket. Restart succeeded; `SIGINT`
  then returned 0 and removed the socket.
- **Subscription lifetime**: `events.subscribe` replays available pages from
  the cursor, then stops reading at the end of the history. M0 has no public
  mutation endpoint. Do not assume live delivery of later appends; reconnect
  or subscribe again from the cursor. A future writer needs live delivery tests.
- **Cursor gaps**: `GAP` covers expired prefixes and cursors beyond the last
  sequence, not verification of ledger integrity. Deleting row 2 from a
  disposable offline three-event database produced `[1, 3]`, not `GAP`.
- **Installation permissions**: the CLI rejects group- or world-writable
  manifests and executable entries. Qualification used umask `0022`; a
  group-writable checkout or build can yield `INVALID_MANIFEST`. The socket
  publication strategy requires local filesystem support for hard links to
  Unix sockets.
- **Platform coverage**: measured only on macOS 27.0.1 arm64 with Node 24.22.1
  and SQLite 3.54.1. Linux `/tmp`/Unix-socket/systemd behavior, macOS
  LaunchAgent behavior, other Node 24 patches and Windows (no Unix domain
  socket support claimed) are pending/unsupported in M0. No real service
  installation or foreground background-service test is claimed.
- **Fault boundaries**: full disk is simulated by a synchronous `beforeCommit`
  fault throw, not a real full filesystem/ENOSPC; corrupted database files and
  power loss are not covered. Real child termination is covered at `SIGKILL`
  after/before a durable commit and during migration, not arbitrary filesystem
  power loss. Migration backup restoration is M7 scope. Slow real-socket
  consumer is proven by the prior in-process daemon integration test; the chaos
  subprocess suite covers malformed/oversized/incompatible frames and the
  simulation suite models the bounded queue.
- **M0 scope only**: no M1 worker/loop, no Pi SDK/provider/live model/network,
  no Git worktree/checkpoint, no external effect execution/reconciliation,
  no service manager/login registration, no dashboard/TUI implementation. The
  outbox stores pending intents only; dispatch/reconciliation belongs to later
  milestones. No 24-hour soak or candidate promotion claim.
- **Self-hosting readiness**: Level 0, **NOT EVALUATED**; M0 evidence does not
  claim self-hosting readiness or any measured live gate. Live/e2e/soak gates
  remain open/unproven.

## M1 reference drift report (read-only)

Targeted searches of M1 documents (`docs/plans/01_spec_first-loop.md` and
`docs/plans/01_impl_first-loop.md`) found no edits made and the following
precise drift/interface gaps for a separately reviewed documentation update
before M1 implementation:

1. `docs/plans/01_impl_first-loop.md` Phase 2 step 1 says to construct one goal
   run and one task on `applyOnce` and persist profile/actor/base revision.
   The M0 `Store.applyOnce(scope, key, payload, transition)` callback exposes
   only `revision`, `lastSequence`, `expectRevision`, metadata get/set, `emit`
   and `enqueue`; it has no table/query API for new loop/run/task/lease domain
   records. M1 must extend `TransitionContext`/storage DAOs atomically with
   receipts/events/outbox before that step is implementable; document that
   extension explicitly.
2. M1 Phase 1 lists `P/daemon/src/{preview,config}.ts`; `packages/daemon/src/
   config.ts` already exists from M0 (`resolveConfig`, `ConfigError`). Later
   phases also reuse existing M0 paths (`main.ts`, `server.ts`,
   `packages/client/src/client.ts`, `packages/cli/src/main.ts`,
   `scripts/manifest.mjs`, `package.json`). Clarify additive extension versus
   replacement for these paths; do not overwrite M0 contracts implicitly.
3. M1 Phase 4 adds a worker entry resolved from the build manifest. The M0
   manifest format is v1 with exactly `cli` and `daemon` entries; M0 CLI tests
   assert that exact shape. M1 must specify the additive worker entry and the
   corresponding compatibility/test update in its own scoped commit.
4. M1 Phase 2 and later add migrations beyond schema version 1; M0 tests
   currently assert schema version 1/health shape and status JSON fields.
   Append migration version 2+ (never edit M0 migration 1 or reset data) and
   record the expected M1 test updates. M1 offline commands
   (`test:simulation`, `test:chaos`) match the root scripts now added; M1's
   `tests/simulation/budget.test.ts` and `tests/chaos/*.test.ts` paths fit the
   new independent globs.
5. No other exact M0 API names (`resolveConfig`, `openStore`,
   `STORE_MIGRATIONS`, `startDaemon`, `createClient`, `FrameReader`,
   `encodeFrame`, `decodeFrame`, `daemon.status`, `events.subscribe`) appear in
   the M1 documents searched. M1 spec F05–F09/ONE1–ONE6 do not contradict the
   M0 public exports; M1 Phase 8 verification matches the required M0 offline
   chain.

No M1 implementation or M1 document was modified in this phase.
