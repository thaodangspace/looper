import { lstatSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, parse } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createAdmissionOperations, createDomainReader,
  type AdmissionBackend, type AdmissionOperations, type AdmissionReadBackend,
  type DomainReader,
} from "../admission.js";
import {
  appendEvent, eventStats, normalizeEvent, selectEvents,
  type EventInput, type EventPage, type NormalizedEvent,
} from "./events.js";
import {
  MigrationError, readSchemaVersion, runMigrations, STORE_MIGRATIONS, validateMigrations,
  type Migration, type MigrationFaultInfo,
} from "./migrations.js";
import {
  insertIntent, intentExists, normalizeIntent, selectOutbox, selectOutboxForLoop,
  updateOutboxStatusRow,
  type NormalizedIntent, type OutboxIntent, type OutboxIntentInput, type OutboxLoopPage,
  type OutboxStatus,
} from "./outbox.js";
import {
  assertId, assertMetadataKey, assertMetadataValue, canonicalJson, findReceiptRow,
  hashCanonical, insertReceipt, safeReceiptPayloadJson, StorageInputError,
  type ApplyResult, type JsonValue, type ReceiptRecord,
} from "./receipts.js";
import {
  countAttemptsForTask, insertAttempt, insertContract, insertLoop, insertRun, insertTask,
  listAttemptRows, listLoopRows, listLoopRowsAfter, listLoopRowsForWire, nextAttemptOrdinal,
  selectAttempt, selectContract, selectLoop, selectLoopByContract, selectRun, selectTask,
  selectTaskForLoop, updateLoopRow, updateRunStatus, updateTaskStatus,
  type AttemptFilter, type AttemptRecord, type ContractRecord, type LoopRecord, type RunRecord,
  type TaskRecord, type TaskStatus,
} from "./loops.js";
import {
  insertLease, releaseLeaseRow, revokeLeaseRow, selectActiveLease, selectLease,
  selectLeaseByAttempt, type LeaseRecord,
} from "./leases.js";
import {
  aggregateLedgerTotals, countUncertainReceipts, insertReservation, insertUsageReceipt,
  listReservationRows, listUsageReceiptRows, selectGlobalCaps, selectReservation,
  selectReservationByAttempt, selectUsageReceipt, updateReservationRow, updateUsageReceiptRow,
  writeGlobalCaps,
  type LedgerFilter, type LedgerTotals, type ReservationFilter, type ReservationRecord,
  type UsageReceiptFilter, type UsageReceiptRecord,
} from "./ledger.js";
import {
  createCheckpointOperations, createCheckpointReader, insertCheckpointRow, insertWorkspaceRow,
  listCheckpointRows, listWorkspaceRows, nextCheckpointOrdinalRow, selectActiveCheckpointRow,
  selectCheckpointPointerRow, selectCheckpointRow, selectWorkspaceByBranchOrPath,
  selectWorkspaceRow, updateWorkspaceStatusRow, upsertCheckpointPointerRow,
  type CheckpointBackend, type CheckpointFilter, type CheckpointOperations,
  type CheckpointPointer, type CheckpointReadBackend, type CheckpointReader,
  type CheckpointRecord, type WorkspaceFilter, type WorkspaceRecord,
} from "./operations.js";
import {
  createEvidenceOperations, createEvidenceReader, insertCommitRow, insertEvidenceRow,
  listCommitRows, listEvidenceRows, selectCommitRow, selectEvidenceRow,
  selectLatestWorkerAttempt, updateCommitRow,
  type CommitOperationFilter, type CommitOperationRecord, type EvidenceBackend,
  type EvidenceFilter, type EvidenceOperations, type EvidenceReadBackend, type EvidenceReader,
  type EvidenceRecord,
} from "./evidence.js";

export const DEFAULT_READ_LIMIT = 100;
export const MAX_READ_LIMIT = 500;

const BUSY_TIMEOUT_MS = 5000;
const MAX_EVENTS_PER_MUTATION = 64;
const MAX_INTENTS_PER_MUTATION = 64;

export type StoreErrorCode =
  | "INVALID_INPUT"
  | "CONFLICT"
  | "GAP"
  | "SCHEMA_NEWER"
  | "MIGRATION_FAILED"
  | "STORE_CLOSED"
  | "INTERNAL";

export interface StoreErrorDetails {
  readonly firstSequence?: number;
  readonly lastSequence?: number;
}

export class StoreError extends Error {
  readonly code: StoreErrorCode;
  readonly details: StoreErrorDetails;

  constructor(
    code: StoreErrorCode,
    message: string,
    options: { details?: StoreErrorDetails; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "StoreError";
    this.code = code;
    this.details = options.details ?? {};
  }
}

export interface CommitFaultInfo {
  readonly scope: string;
  readonly key: string;
  readonly revision: number;
  readonly lastSequence: number;
  readonly events: number;
  readonly intents: number;
}

export interface StoreFaults {
  readonly beforeCommit?: (info: CommitFaultInfo) => void;
  readonly afterCommit?: (info: CommitFaultInfo) => void;
  readonly migration?: (info: MigrationFaultInfo) => void;
}

export interface OpenStoreOptions {
  readonly clock: () => Date;
  readonly faults?: StoreFaults;
  readonly migrations?: readonly Migration[];
}

export interface StoreHealth {
  readonly schemaVersion: number;
  readonly revision: number;
  readonly lastSequence: number;
  readonly journalMode: "wal";
  readonly foreignKeys: true;
  readonly synchronous: "full";
  readonly busyTimeoutMs: number;
}

export interface TransitionContext
  extends AdmissionOperations, CheckpointOperations, EvidenceOperations {
  readonly revision: number;
  readonly lastSequence: number;
  expectRevision(expected: number): void;
  getMetadata(key: string): string | undefined;
  setMetadata(key: string, value: string): void;
  emit(event: EventInput): void;
  enqueue(intent: OutboxIntentInput): void;
  setOutboxStatus(key: string, status: OutboxStatus): OutboxStatus;
}

export type Transition<T> = (context: TransitionContext) => T;

export interface Store extends DomainReader, CheckpointReader, EvidenceReader {
  health(): StoreHealth;
  applyOnce<T>(
    scope: string,
    key: string,
    payload: unknown,
    transition: Transition<T>,
  ): ApplyResult<T>;
  readEvents(after?: number, limit?: number): EventPage;
  readReceipt<T = unknown>(scope: string, key: string): ReceiptRecord<T> | undefined;
  listOutbox(limit?: number): OutboxIntent[];
  listOutboxForLoop(
    loopId: string,
    options?: {
      readonly afterSequence?: number;
      readonly limit?: number;
      readonly includeReconciled?: boolean;
    },
  ): OutboxLoopPage;
  listLoopsAfter(afterLoopId: string | undefined, limit?: number): readonly LoopRecord[];
  listLoopsForWire(
    projectId: string | undefined,
    limit: number,
  ): { readonly loops: readonly LoopRecord[]; readonly truncated: boolean };
  listWorkspacesAfter(
    afterWorkspaceId: string | undefined,
    limit?: number,
  ): readonly WorkspaceRecord[];
  listWorkspacesForLoopAfter(
    loopId: string,
    afterWorkspaceId: string | undefined,
    limit?: number,
  ): readonly WorkspaceRecord[];
  getLatestWorkspaceForLoop(loopId: string): WorkspaceRecord | undefined;
  getMetadata(key: string): string | undefined;
  close(): void;
}

interface DurabilityFacts {
  readonly journalMode: "wal";
  readonly foreignKeys: true;
  readonly synchronous: "full";
  readonly busyTimeoutMs: number;
}

class TransitionFailure {
  constructor(readonly cause: unknown) {}
}

class FaultFailure {
  constructor(readonly cause: unknown) {}
}

function mapError(error: unknown): Error {
  if (error instanceof StoreError) return error;
  if (error instanceof StorageInputError) {
    return new StoreError("INVALID_INPUT", error.message, { cause: error });
  }
  return new StoreError("INTERNAL", "Storage operation failed", { cause: error });
}

function validateHome(home: unknown): string {
  if (typeof home !== "string" || !isAbsolute(home) || home.includes("\0")) {
    throw new StoreError("INVALID_INPUT", "Invalid store home");
  }
  let canonicalHome: string;
  try {
    if (!statSync(home).isDirectory()) throw new Error("Not a directory");
    canonicalHome = realpathSync.native(home);
  } catch {
    throw new StoreError("INVALID_INPUT", "Invalid store home");
  }
  if (canonicalHome === parse(canonicalHome).root) {
    throw new StoreError("INVALID_INPUT", "Unsafe store home");
  }
  return canonicalHome;
}

function validateFaults(faults: unknown): StoreFaults | undefined {
  if (faults === undefined) return undefined;
  if (typeof faults !== "object" || faults === null || Array.isArray(faults)) {
    throw new StoreError("INVALID_INPUT", "Invalid store faults");
  }
  const record = faults as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!["beforeCommit", "afterCommit", "migration"].includes(key)) {
      throw new StoreError("INVALID_INPUT", "Invalid store faults");
    }
  }
  for (const key of ["beforeCommit", "afterCommit", "migration"] as const) {
    if (record[key] !== undefined && typeof record[key] !== "function") {
      throw new StoreError("INVALID_INPUT", "Invalid store faults");
    }
  }
  return {
    ...(typeof record.beforeCommit === "function"
      ? { beforeCommit: record.beforeCommit as (info: CommitFaultInfo) => void }
      : {}),
    ...(typeof record.afterCommit === "function"
      ? { afterCommit: record.afterCommit as (info: CommitFaultInfo) => void }
      : {}),
    ...(typeof record.migration === "function"
      ? { migration: record.migration as (info: MigrationFaultInfo) => void }
      : {}),
  };
}

function validateOptions(options: unknown): {
  readonly clock: () => Date;
  readonly faults: StoreFaults | undefined;
  readonly migrations: readonly Migration[];
} {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new StoreError("INVALID_INPUT", "Invalid store options");
  }
  const record = options as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!["clock", "faults", "migrations"].includes(key)) {
      throw new StoreError("INVALID_INPUT", "Invalid store options");
    }
  }
  if (typeof record.clock !== "function") {
    throw new StoreError("INVALID_INPUT", "Store clock is required");
  }
  const faults = validateFaults(record.faults);
  let migrations: readonly Migration[];
  try {
    migrations = validateMigrations(record.migrations ?? STORE_MIGRATIONS);
  } catch (error) {
    if (error instanceof MigrationError && error.reason === "invalid-config") {
      throw new StoreError("INVALID_INPUT", error.message, { cause: error });
    }
    throw error;
  }
  return { clock: record.clock as () => Date, faults, migrations };
}

function configureDurability(db: DatabaseSync): void {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA synchronous = FULL");
  const journal = db.prepare("PRAGMA journal_mode = WAL").get();
  if (String(journal?.journal_mode).toLowerCase() !== "wal") {
    throw new StoreError("INTERNAL", "WAL journal mode is unavailable");
  }
}

function verifyDurability(db: DatabaseSync): DurabilityFacts {
  const journal = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
  const foreignKeys = db.prepare("PRAGMA foreign_keys").get()?.foreign_keys;
  const synchronous = db.prepare("PRAGMA synchronous").get()?.synchronous;
  const timeout = db.prepare("PRAGMA busy_timeout").get()?.timeout;
  const fk = typeof foreignKeys === "bigint" ? Number(foreignKeys) : foreignKeys;
  const sync = typeof synchronous === "bigint" ? Number(synchronous) : synchronous;
  const busy = typeof timeout === "bigint" ? Number(timeout) : timeout;
  if (String(journal).toLowerCase() !== "wal" || fk !== 1 || sync !== 2 || busy !== BUSY_TIMEOUT_MS) {
    throw new StoreError("INTERNAL", "Unsupported storage durability settings");
  }
  return {
    journalMode: "wal",
    foreignKeys: true,
    synchronous: "full",
    busyTimeoutMs: BUSY_TIMEOUT_MS,
  };
}

function readMetadataValue(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM metadata WHERE key = ?").get(key);
  return row === undefined ? undefined : String(row.value);
}

function writeMetadataValue(db: DatabaseSync, key: string, value: string): void {
  db.prepare(`
    INSERT INTO metadata (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, value);
}

function readCounterMetadata(db: DatabaseSync, key: "revision" | "last_sequence"): number {
  const value = readMetadataValue(db, key);
  if (value === undefined || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new Error(`Invalid store ${key}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`Invalid store ${key}`);
  return parsed;
}

function readTimestamp(clock: () => Date): string {
  let value: unknown;
  try {
    value = clock();
  } catch (error) {
    throw new StorageInputError("Clock failed", { cause: error });
  }
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new StorageInputError("Clock must return a valid Date");
  }
  return value.toISOString();
}

function parseStoredResult(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch (error) {
    throw new Error("Stored result is invalid", { cause: error });
  }
}

export function openStore(home: string, options: OpenStoreOptions): Store {
  let db: DatabaseSync | undefined;
  try {
    const canonicalHome = validateHome(home);
    const { clock, faults, migrations } = validateOptions(options);
    const dbPath = join(canonicalHome, "looper.db");
    const existing = lstatSync(dbPath, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new StoreError("INVALID_INPUT", "Invalid store database file");
    }
    db = new DatabaseSync(dbPath, {
      timeout: BUSY_TIMEOUT_MS,
      enableForeignKeyConstraints: true,
    });
    const latest = migrations[migrations.length - 1]!.version;
    const current = readSchemaVersion(db);
    if (current > latest) {
      throw new MigrationError(
        "newer",
        `Store schema version ${current} is newer than supported version ${latest}`,
      );
    }
    configureDurability(db);
    const durability = verifyDurability(db);
    runMigrations(db, migrations, faults?.migration ? { migration: faults.migration } : undefined);
    const store = new OpenedStore(db, clock, faults, durability);
    db = undefined;
    return store;
  } catch (error) {
    if (db) {
      try {
        db.close();
      } catch {
        // Preserve the original open or migration failure.
      }
    }
    if (error instanceof StoreError) throw error;
    if (error instanceof MigrationError) {
      if (error.reason === "invalid-config") {
        throw new StoreError("INVALID_INPUT", error.message, { cause: error });
      }
      if (error.reason === "newer") {
        throw new StoreError("SCHEMA_NEWER", error.message, { cause: error });
      }
      throw new StoreError("MIGRATION_FAILED", error.message, { cause: error });
    }
    throw new StoreError("INTERNAL", "Failed to open store", { cause: error });
  }
}

function createCheckpointReadBackend(db: DatabaseSync): CheckpointReadBackend {
  return {
    workspaces: {
      get: (workspaceId) => selectWorkspaceRow(db, workspaceId),
      list: (filter, limit) => listWorkspaceRows(db, filter, limit),
    },
    checkpoints: {
      get: (checkpointId) => selectCheckpointRow(db, checkpointId),
      list: (filter, limit) => listCheckpointRows(db, filter, limit),
      getPointer: (workspaceId) => selectCheckpointPointerRow(db, workspaceId),
      getActive: (workspaceId) => selectActiveCheckpointRow(db, workspaceId),
    },
  };
}

function createEvidenceReadBackend(db: DatabaseSync): EvidenceReadBackend {
  return {
    evidence: {
      get: (evidenceId) => selectEvidenceRow(db, evidenceId),
      list: (filter, limit) => listEvidenceRows(db, filter, limit),
    },
    commits: {
      get: (operationId) => selectCommitRow(db, operationId),
      list: (filter, limit) => listCommitRows(db, filter, limit),
    },
    attempts: {
      getLatestWorkerAttempt: (taskId) => selectLatestWorkerAttempt(db, taskId),
    },
  };
}

function createReadBackend(db: DatabaseSync): AdmissionReadBackend {
  return {
    loops: {
      getLoop: (loopId) => selectLoop(db, loopId),
      getLoopByContract: (projectId, contentDigest) =>
        selectLoopByContract(db, projectId, contentDigest),
      listLoops: (limit) => listLoopRows(db, limit),
      getContract: (loopId, revision) => selectContract(db, loopId, revision),
      getRun: (runId) => selectRun(db, runId),
      getTask: (taskId) => selectTask(db, taskId),
      getTaskForLoop: (loopId) => selectTaskForLoop(db, loopId),
      getAttempt: (attemptId) => selectAttempt(db, attemptId),
      listAttempts: (filter, limit) => listAttemptRows(db, filter, limit),
      countAttemptsForTask: (taskId) => countAttemptsForTask(db, taskId),
      nextAttemptOrdinal: (taskId) => nextAttemptOrdinal(db, taskId),
    },
    leases: {
      get: (leaseId) => selectLease(db, leaseId),
      getByAttempt: (attemptId) => selectLeaseByAttempt(db, attemptId),
      getActive: () => selectActiveLease(db),
    },
    ledger: {
      getReservation: (reservationId) => selectReservation(db, reservationId),
      getReservationByAttempt: (attemptId) => selectReservationByAttempt(db, attemptId),
      listReservations: (filter, limit) => listReservationRows(db, filter, limit),
      getReceipt: (providerAttemptId) => selectUsageReceipt(db, providerAttemptId),
      listReceipts: (filter, limit) => listUsageReceiptRows(db, filter, limit),
      countUncertainReceipts: (reservationId) => countUncertainReceipts(db, reservationId),
      totals: (filter) => aggregateLedgerTotals(db, filter),
      getGlobalCaps: () => selectGlobalCaps(db),
    },
  };
}

class OpenedStore implements Store {
  private closed = false;
  private readonly beforeCommit?: (info: CommitFaultInfo) => void;
  private readonly afterCommit?: (info: CommitFaultInfo) => void;

  private readonly reader: DomainReader;
  private readonly checkpointReader: CheckpointReader;
  private readonly evidenceReader: EvidenceReader;

  constructor(
    private readonly db: DatabaseSync,
    private readonly clock: () => Date,
    faults: StoreFaults | undefined,
    private readonly durability: DurabilityFacts,
  ) {
    this.beforeCommit = faults?.beforeCommit;
    this.afterCommit = faults?.afterCommit;
    this.reader = createDomainReader(createReadBackend(db));
    this.checkpointReader = createCheckpointReader(createCheckpointReadBackend(db));
    this.evidenceReader = createEvidenceReader(createEvidenceReadBackend(db));
  }

  private ensureOpen(): void {
    if (this.closed) throw new StoreError("STORE_CLOSED", "Store is closed");
  }

  health(): StoreHealth {
    this.ensureOpen();
    try {
      return {
        schemaVersion: readSchemaVersion(this.db),
        revision: readCounterMetadata(this.db, "revision"),
        lastSequence: readCounterMetadata(this.db, "last_sequence"),
        ...this.durability,
      };
    } catch (error) {
      throw mapError(error);
    }
  }

  applyOnce<T>(
    scope: string,
    key: string,
    payload: unknown,
    transition: Transition<T>,
  ): ApplyResult<T> {
    this.ensureOpen();
    let canonicalPayload: string;
    let payloadHash: string;
    try {
      assertId(scope, "mutation scope");
      assertId(key, "mutation key");
      if (typeof transition !== "function") {
        throw new StorageInputError("Transition must be a function");
      }
      canonicalPayload = canonicalJson(payload);
      payloadHash = hashCanonical(canonicalPayload);
    } catch (error) {
      throw mapError(error);
    }
    if (this.db.isTransaction) {
      throw new StoreError("INVALID_INPUT", "Nested storage write transaction");
    }
    const db = this.db;
    try {
      db.exec("BEGIN IMMEDIATE");
      const existing = findReceiptRow(db, scope, key);
      if (existing) {
        // Exact replay identity is the SHA-256 payload hash. Legacy rows
        // store the raw canonical payload while new rows store only a
        // hash placeholder, so payload_json itself is not compared.
        if (existing.payloadHash !== payloadHash) {
          throw new StoreError("CONFLICT", "Mutation key was already used with a different payload");
        }
        const result = parseStoredResult(existing.resultJson) as T;
        db.exec("COMMIT");
        return {
          scope: existing.scope,
          key,
          payloadHash: existing.payloadHash,
          result,
          revision: existing.revision,
          lastSequence: existing.lastSequence,
          createdAt: existing.createdAt,
          replayed: true,
        };
      }
      const revision = readCounterMetadata(db, "revision");
      const previousLastSequence = readCounterMetadata(db, "last_sequence");
      const pendingEvents: NormalizedEvent[] = [];
      const pendingIntents: NormalizedIntent[] = [];
      let cachedTimestamp: string | undefined;
      const ensureTimestamp = (): string => {
        if (cachedTimestamp === undefined) cachedTimestamp = readTimestamp(this.clock);
        return cachedTimestamp;
      };
      let active = true;
      const assertActive = (): void => {
        if (!active) {
          throw new StoreError("INVALID_INPUT", "Transition context is no longer active");
        }
      };
      const emitEvent = (event: EventInput): void => {
        assertActive();
        if (pendingEvents.length >= MAX_EVENTS_PER_MUTATION) {
          throw new StorageInputError("Too many events in mutation");
        }
        pendingEvents.push(normalizeEvent(event));
      };
      const enqueueIntent = (intent: OutboxIntentInput): void => {
        assertActive();
        if (pendingIntents.length >= MAX_INTENTS_PER_MUTATION) {
          throw new StorageInputError("Too many outbox intents in mutation");
        }
        pendingIntents.push(normalizeIntent(intent));
      };
      const readBackend = createReadBackend(db);
      const backend: AdmissionBackend = {
        ...readBackend,
        now: ensureTimestamp,
        storeRevision: revision,
        getMetadata: (metadataKey) => {
          assertMetadataKey(metadataKey);
          return readMetadataValue(db, metadataKey);
        },
        setMetadata: (metadataKey, value) => {
          assertMetadataKey(metadataKey);
          assertMetadataValue(value);
          writeMetadataValue(db, metadataKey, value);
        },
        loops: {
          ...readBackend.loops,
          insertLoop: (record) => insertLoop(db, record),
          updateLoop: (record) => updateLoopRow(db, record),
          insertContract: (record) => insertContract(db, record),
          insertRun: (record) => insertRun(db, record),
          insertTask: (record) => insertTask(db, record),
          updateTaskStatus: (taskId, status, updatedAt) => {
            updateTaskStatus(db, taskId, status, updatedAt);
          },
          updateRunStatus: (runId, status, updatedAt) => {
            updateRunStatus(db, runId, status, updatedAt);
          },
          insertAttempt: (record) => insertAttempt(db, record),
          nextAttemptOrdinal: (taskId) => nextAttemptOrdinal(db, taskId),
          countAttemptsForTask: (taskId) => countAttemptsForTask(db, taskId),
        },
        leases: {
          ...readBackend.leases,
          insert: (record) => insertLease(db, record),
          release: (leaseId, releasedAt) => releaseLeaseRow(db, leaseId, releasedAt),
          revoke: (leaseId, revokedAt) => revokeLeaseRow(db, leaseId, revokedAt),
        },
        ledger: {
          ...readBackend.ledger,
          insertReservation: (record) => insertReservation(db, record),
          updateReservation: (record) => updateReservationRow(db, record),
          insertReceipt: (record) => insertUsageReceipt(db, record),
          updateReceipt: (record) => updateUsageReceiptRow(db, record),
          setGlobalCaps: (caps, updatedAt) => writeGlobalCaps(db, caps, updatedAt),
        },
        emit: emitEvent,
        enqueue: enqueueIntent,
      };
      const operations = createAdmissionOperations(backend);
      const checkpointReadBackend = createCheckpointReadBackend(db);
      const checkpointBackend: CheckpointBackend = {
        storeRevision: revision,
        now: ensureTimestamp,
        workspaces: {
          ...checkpointReadBackend.workspaces,
          findByBranchOrPath: (branchRef, worktreePath) =>
            selectWorkspaceByBranchOrPath(db, branchRef, worktreePath),
          insert: (record) => insertWorkspaceRow(db, record),
          updateStatus: (workspaceId, status, blockedReason, updatedAt) => {
            updateWorkspaceStatusRow(db, workspaceId, status, blockedReason, updatedAt);
          },
        },
        checkpoints: {
          ...checkpointReadBackend.checkpoints,
          nextOrdinal: (workspaceId) => nextCheckpointOrdinalRow(db, workspaceId),
          insert: (record) => insertCheckpointRow(db, record),
          setPointer: (workspaceId, checkpointId, updatedAt) => {
            upsertCheckpointPointerRow(db, workspaceId, checkpointId, updatedAt);
          },
        },
        loops: {
          getLoop: readBackend.loops.getLoop,
          getRun: readBackend.loops.getRun,
          getTask: readBackend.loops.getTask,
          getAttempt: readBackend.loops.getAttempt,
          updateTaskStatus: (taskId, status, updatedAt) => {
            updateTaskStatus(db, taskId, status, updatedAt);
          },
        },
        leases: {
          get: readBackend.leases.get,
          getByAttempt: readBackend.leases.getByAttempt,
        },
        emit: emitEvent,
      };
      const checkpointOperations = createCheckpointOperations(
        checkpointBackend,
        operations.settleUsage,
      );
      const guard = <A extends readonly unknown[], R>(
        operation: (...args: A) => R,
      ): ((...args: A) => R) => (...args: A): R => {
        assertActive();
        return operation(...args);
      };
      const evidenceReadBackend = createEvidenceReadBackend(db);
      const evidenceBackend: EvidenceBackend = {
        ...evidenceReadBackend,
        now: ensureTimestamp,
        evidence: {
          ...evidenceReadBackend.evidence,
          insert: (record) => insertEvidenceRow(db, record),
        },
        commits: {
          ...evidenceReadBackend.commits,
          insert: (record) => insertCommitRow(db, record),
          update: (record) => updateCommitRow(db, record),
        },
        workspaces: checkpointReadBackend.workspaces,
        loops: {
          getLoop: readBackend.loops.getLoop,
          getContract: readBackend.loops.getContract,
          getRun: readBackend.loops.getRun,
          getTask: readBackend.loops.getTask,
          getAttempt: readBackend.loops.getAttempt,
        },
        emit: emitEvent,
      };
      const evidenceOperations = createEvidenceOperations(evidenceBackend);
      const context: TransitionContext = {
        revision,
        lastSequence: previousLastSequence,
        expectRevision(expected: number): void {
          assertActive();
          if (typeof expected !== "number" || !Number.isSafeInteger(expected) || expected < 0) {
            throw new StorageInputError("Invalid expected revision");
          }
          if (expected !== revision) throw new StoreError("CONFLICT", "Revision conflict");
        },
        getMetadata: (metadataKey: string): string | undefined => {
          assertActive();
          assertMetadataKey(metadataKey);
          return readMetadataValue(db, metadataKey);
        },
        setMetadata: (metadataKey: string, value: string): void => {
          assertActive();
          assertMetadataKey(metadataKey);
          assertMetadataValue(value);
          writeMetadataValue(db, metadataKey, value);
        },
        emit: emitEvent,
        enqueue: enqueueIntent,
        startGoal: guard(operations.startGoal),
        reserveAttempt: guard(operations.reserveAttempt),
        settleUsage: guard(operations.settleUsage),
        releaseLease: guard(operations.releaseLease),
        getLoop: guard(operations.getLoop),
        getLoopByContract: guard(operations.getLoopByContract),
        listLoops: guard(operations.listLoops),
        getContract: guard(operations.getContract),
        getRun: guard(operations.getRun),
        getTask: guard(operations.getTask),
        getTaskForLoop: guard(operations.getTaskForLoop),
        getAttempt: guard(operations.getAttempt),
        listAttempts: guard(operations.listAttempts),
        countAttemptsForTask: guard(operations.countAttemptsForTask),
        nextAttemptOrdinal: guard(operations.nextAttemptOrdinal),
        getLease: guard(operations.getLease),
        getLeaseForAttempt: guard(operations.getLeaseForAttempt),
        getActiveLease: guard(operations.getActiveLease),
        getReservation: guard(operations.getReservation),
        listReservations: guard(operations.listReservations),
        getUsageReceipt: guard(operations.getUsageReceipt),
        listUsageReceipts: guard(operations.listUsageReceipts),
        getLedgerTotals: guard(operations.getLedgerTotals),
        getGlobalCaps: guard(operations.getGlobalCaps),
        beginWorkspaceSetup: guard(checkpointOperations.beginWorkspaceSetup),
        markWorkspaceReady: guard(checkpointOperations.markWorkspaceReady),
        markWorkspaceBlocked: guard(checkpointOperations.markWorkspaceBlocked),
        commitCheckpoint: guard(checkpointOperations.commitCheckpoint),
        getWorkspace: guard(checkpointOperations.getWorkspace),
        listWorkspaces: guard(checkpointOperations.listWorkspaces),
        getCheckpoint: guard(checkpointOperations.getCheckpoint),
        listCheckpoints: guard(checkpointOperations.listCheckpoints),
        getCheckpointPointer: guard(checkpointOperations.getCheckpointPointer),
        getActiveCheckpoint: guard(checkpointOperations.getActiveCheckpoint),
        recordEvidence: guard(evidenceOperations.recordEvidence),
        journalCommit: guard(evidenceOperations.journalCommit),
        completeCommit: guard(evidenceOperations.completeCommit),
        getEvidence: guard(evidenceOperations.getEvidence),
        listEvidence: guard(evidenceOperations.listEvidence),
        getCommitOperation: guard(evidenceOperations.getCommitOperation),
        listCommitOperations: guard(evidenceOperations.listCommitOperations),
        getLatestWorkerAttempt: guard(evidenceOperations.getLatestWorkerAttempt),
        transitionLoop: guard(operations.transitionLoop),
        markLoopInterrupted: guard(operations.markLoopInterrupted),
        revokeActiveLease: guard(operations.revokeActiveLease),
        setOutboxStatus(key: string, status: OutboxStatus): OutboxStatus {
          assertActive();
          return updateOutboxStatusRow(db, key, status);
        },
      };
      let result: T;
      try {
        result = transition(context);
      } catch (error) {
        active = false;
        throw new TransitionFailure(error);
      }
      active = false;
      if (
        result !== null &&
        (typeof result === "object" || typeof result === "function") &&
        typeof (result as { then?: unknown }).then === "function"
      ) {
        throw new StorageInputError("Transition must be synchronous");
      }
      const resultJson = canonicalJson(result);
      const timestamp = ensureTimestamp();
      const sequences: number[] = [];
      for (const event of pendingEvents) {
        sequences.push(appendEvent(db, event, timestamp));
      }
      const finalLastSequence = sequences.length > 0
        ? sequences[sequences.length - 1]!
        : previousLastSequence;
      for (const intent of pendingIntents) {
        if (intentExists(db, intent.key)) {
          throw new StoreError("CONFLICT", "Outbox intent key already exists");
        }
        insertIntent(db, intent, timestamp);
      }
      const newRevision = revision + 1;
      if (!Number.isSafeInteger(newRevision)) {
        throw new StoreError("INTERNAL", "Store revision limit reached");
      }
      if (sequences.length > 0) {
        writeMetadataValue(db, "last_sequence", String(finalLastSequence));
      }
      writeMetadataValue(db, "revision", String(newRevision));
      insertReceipt(db, {
        scope,
        key,
        payloadHash,
        payloadJson: safeReceiptPayloadJson(payloadHash),
        resultJson,
        revision: newRevision,
        lastSequence: finalLastSequence,
        createdAt: timestamp,
      });
      const info: CommitFaultInfo = {
        scope,
        key,
        revision: newRevision,
        lastSequence: finalLastSequence,
        events: sequences.length,
        intents: pendingIntents.length,
      };
      if (this.beforeCommit) {
        try {
          this.beforeCommit(info);
        } catch (error) {
          throw new FaultFailure(error);
        }
      }
      db.exec("COMMIT");
      const applied: ApplyResult<T> = {
        scope,
        key,
        payloadHash,
        result: parseStoredResult(resultJson) as T,
        revision: newRevision,
        lastSequence: finalLastSequence,
        createdAt: timestamp,
        replayed: false,
      };
      if (this.afterCommit) {
        try {
          this.afterCommit(info);
        } catch (error) {
          throw new FaultFailure(error);
        }
      }
      return applied;
    } catch (error) {
      if (db.isTransaction) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Preserve the original failure.
        }
      }
      if (error instanceof TransitionFailure) {
        if (error.cause instanceof StoreError) throw error.cause;
        if (error.cause instanceof StorageInputError) {
          throw new StoreError("INVALID_INPUT", error.cause.message, { cause: error.cause });
        }
        throw error.cause;
      }
      if (error instanceof FaultFailure) throw error.cause;
      if (error instanceof StoreError) throw error;
      if (error instanceof StorageInputError) {
        throw new StoreError("INVALID_INPUT", error.message, { cause: error });
      }
      throw new StoreError("INTERNAL", "Storage mutation failed", { cause: error });
    }
  }

  readEvents(after = 0, limit = DEFAULT_READ_LIMIT): EventPage {
    this.ensureOpen();
    try {
      if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) {
        throw new StorageInputError("Invalid event cursor");
      }
      if (
        typeof limit !== "number" || !Number.isSafeInteger(limit) ||
        limit < 1 || limit > MAX_READ_LIMIT
      ) {
        throw new StorageInputError("Invalid event read limit");
      }
      const lastSequence = readCounterMetadata(this.db, "last_sequence");
      const stats = eventStats(this.db);
      if (stats.maxSequence > lastSequence) {
        throw new Error("Event sequence exceeds recorded last sequence");
      }
      const firstSequence = stats.firstSequence;
      const gap = after > lastSequence ||
        (firstSequence !== null
          ? after < firstSequence - 1
          : after < lastSequence);
      if (gap) {
        const details: StoreErrorDetails = {
          ...(firstSequence !== null ? { firstSequence } : {}),
          lastSequence,
        };
        throw new StoreError("GAP", "Event cursor is no longer available", { details });
      }
      const rows = selectEvents(this.db, after, limit + 1);
      const hasMore = rows.length > limit;
      const events = hasMore ? rows.slice(0, limit) : rows;
      const nextCursor = events.length > 0 ? events[events.length - 1]!.sequence : after;
      return { events, nextCursor, hasMore, firstSequence, lastSequence };
    } catch (error) {
      throw mapError(error);
    }
  }

  readReceipt<T = unknown>(scope: string, key: string): ReceiptRecord<T> | undefined {
    this.ensureOpen();
    try {
      assertId(scope, "receipt scope");
      assertId(key, "receipt key");
      const row = findReceiptRow(this.db, scope, key);
      if (!row) return undefined;
      return {
        scope: row.scope,
        key,
        payloadHash: row.payloadHash,
        result: parseStoredResult(row.resultJson) as T,
        revision: row.revision,
        lastSequence: row.lastSequence,
        createdAt: row.createdAt,
      };
    } catch (error) {
      throw mapError(error);
    }
  }

  listOutbox(limit = DEFAULT_READ_LIMIT): OutboxIntent[] {
    this.ensureOpen();
    try {
      if (
        typeof limit !== "number" || !Number.isSafeInteger(limit) ||
        limit < 1 || limit > MAX_READ_LIMIT
      ) {
        throw new StorageInputError("Invalid outbox read limit");
      }
      return selectOutbox(this.db, limit);
    } catch (error) {
      throw mapError(error);
    }
  }

  listOutboxForLoop(
    loopId: string,
    options: {
      readonly afterSequence?: number;
      readonly limit?: number;
      readonly includeReconciled?: boolean;
    } = {},
  ): OutboxLoopPage {
    this.ensureOpen();
    try {
      return selectOutboxForLoop(this.db, loopId, options);
    } catch (error) {
      throw mapError(error);
    }
  }

  getMetadata(key: string): string | undefined {
    this.ensureOpen();
    try {
      assertMetadataKey(key);
      return readMetadataValue(this.db, key);
    } catch (error) {
      throw mapError(error);
    }
  }

  getLoop(loopId: string): LoopRecord | undefined {
    this.ensureOpen();
    try {
      return this.reader.getLoop(loopId);
    } catch (error) {
      throw mapError(error);
    }
  }

  getLoopByContract(projectId: string, contentDigest: string): LoopRecord | undefined {
    this.ensureOpen();
    try {
      return this.reader.getLoopByContract(projectId, contentDigest);
    } catch (error) {
      throw mapError(error);
    }
  }

  listLoops(limit = DEFAULT_READ_LIMIT): readonly LoopRecord[] {
    this.ensureOpen();
    try {
      return this.reader.listLoops(limit);
    } catch (error) {
      throw mapError(error);
    }
  }

  listLoopsAfter(
    afterLoopId: string | undefined,
    limit = 100,
  ): readonly LoopRecord[] {
    this.ensureOpen();
    try {
      return listLoopRowsAfter(this.db, afterLoopId, limit);
    } catch (error) {
      throw mapError(error);
    }
  }

  listLoopsForWire(
    projectId: string | undefined,
    limit: number,
  ): { readonly loops: readonly LoopRecord[]; readonly truncated: boolean } {
    this.ensureOpen();
    try {
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) ||
          limit < 1 || limit > MAX_READ_LIMIT - 1) {
        throw new StorageInputError("Invalid loop list limit");
      }
      const rows = listLoopRowsForWire(this.db, projectId, limit + 1);
      const truncated = rows.length > limit;
      return {
        loops: truncated ? rows.slice(0, limit) : rows,
        truncated,
      };
    } catch (error) {
      throw mapError(error);
    }
  }

  getContract(loopId: string, revision?: number): ContractRecord | undefined {
    this.ensureOpen();
    try {
      return this.reader.getContract(loopId, revision);
    } catch (error) {
      throw mapError(error);
    }
  }

  getRun(runId: string): RunRecord | undefined {
    this.ensureOpen();
    try {
      return this.reader.getRun(runId);
    } catch (error) {
      throw mapError(error);
    }
  }

  getTask(taskId: string): TaskRecord | undefined {
    this.ensureOpen();
    try {
      return this.reader.getTask(taskId);
    } catch (error) {
      throw mapError(error);
    }
  }

  getTaskForLoop(loopId: string): TaskRecord | undefined {
    this.ensureOpen();
    try {
      return this.reader.getTaskForLoop(loopId);
    } catch (error) {
      throw mapError(error);
    }
  }

  getAttempt(attemptId: string): AttemptRecord | undefined {
    this.ensureOpen();
    try {
      return this.reader.getAttempt(attemptId);
    } catch (error) {
      throw mapError(error);
    }
  }

  listAttempts(
    filter: AttemptFilter = {},
    limit = DEFAULT_READ_LIMIT,
  ): readonly AttemptRecord[] {
    this.ensureOpen();
    try {
      return this.reader.listAttempts(filter, limit);
    } catch (error) {
      throw mapError(error);
    }
  }

  countAttemptsForTask(taskId: string): number {
    this.ensureOpen();
    try {
      return this.reader.countAttemptsForTask(taskId);
    } catch (error) {
      throw mapError(error);
    }
  }

  nextAttemptOrdinal(taskId: string): number {
    this.ensureOpen();
    try {
      return this.reader.nextAttemptOrdinal(taskId);
    } catch (error) {
      throw mapError(error);
    }
  }

  getLease(leaseId: string): LeaseRecord | undefined {
    this.ensureOpen();
    try {
      return this.reader.getLease(leaseId);
    } catch (error) {
      throw mapError(error);
    }
  }

  getLeaseForAttempt(attemptId: string): LeaseRecord | undefined {
    this.ensureOpen();
    try {
      return this.reader.getLeaseForAttempt(attemptId);
    } catch (error) {
      throw mapError(error);
    }
  }

  getActiveLease(): LeaseRecord | undefined {
    this.ensureOpen();
    try {
      return this.reader.getActiveLease();
    } catch (error) {
      throw mapError(error);
    }
  }

  getReservation(reservationId: string): ReservationRecord | undefined {
    this.ensureOpen();
    try {
      return this.reader.getReservation(reservationId);
    } catch (error) {
      throw mapError(error);
    }
  }

  listReservations(
    filter: ReservationFilter = {},
    limit = DEFAULT_READ_LIMIT,
  ): readonly ReservationRecord[] {
    this.ensureOpen();
    try {
      return this.reader.listReservations(filter, limit);
    } catch (error) {
      throw mapError(error);
    }
  }

  getUsageReceipt(providerAttemptId: string): UsageReceiptRecord | undefined {
    this.ensureOpen();
    try {
      return this.reader.getUsageReceipt(providerAttemptId);
    } catch (error) {
      throw mapError(error);
    }
  }

  listUsageReceipts(
    filter: UsageReceiptFilter = {},
    limit = DEFAULT_READ_LIMIT,
  ): readonly UsageReceiptRecord[] {
    this.ensureOpen();
    try {
      return this.reader.listUsageReceipts(filter, limit);
    } catch (error) {
      throw mapError(error);
    }
  }

  getLedgerTotals(filter: LedgerFilter = {}): LedgerTotals {
    this.ensureOpen();
    try {
      return this.reader.getLedgerTotals(filter);
    } catch (error) {
      throw mapError(error);
    }
  }

  getGlobalCaps(): ReturnType<DomainReader["getGlobalCaps"]> {
    this.ensureOpen();
    try {
      return this.reader.getGlobalCaps();
    } catch (error) {
      throw mapError(error);
    }
  }

  getWorkspace(workspaceId: string): WorkspaceRecord | undefined {
    this.ensureOpen();
    try {
      return this.checkpointReader.getWorkspace(workspaceId);
    } catch (error) {
      throw mapError(error);
    }
  }

  listWorkspaces(
    filter: WorkspaceFilter = {},
    limit = DEFAULT_READ_LIMIT,
  ): readonly WorkspaceRecord[] {
    this.ensureOpen();
    try {
      return this.checkpointReader.listWorkspaces(filter, limit);
    } catch (error) {
      throw mapError(error);
    }
  }

  private workspacePage(
    sql: string,
    params: readonly (string | number)[],
    limit: number,
  ): readonly WorkspaceRecord[] {
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new StorageInputError("Invalid workspace page limit");
    }
    const rows = this.db.prepare(sql).all(...params, limit);
    const result: WorkspaceRecord[] = [];
    for (const row of rows) {
      const workspaceId = String(row.workspace_id);
      const record = selectWorkspaceRow(this.db, workspaceId);
      if (record === undefined) throw new Error("Workspace row disappeared");
      result.push(record);
    }
    return result;
  }

  listWorkspacesAfter(
    afterWorkspaceId: string | undefined,
    limit = 100,
  ): readonly WorkspaceRecord[] {
    this.ensureOpen();
    try {
      if (afterWorkspaceId !== undefined) assertId(afterWorkspaceId, "workspace id cursor");
      return afterWorkspaceId === undefined
        ? this.workspacePage(
          "SELECT workspace_id FROM workspaces ORDER BY workspace_id ASC LIMIT ?",
          [],
          limit,
        )
        : this.workspacePage(
          "SELECT workspace_id FROM workspaces WHERE workspace_id > ? ORDER BY workspace_id ASC LIMIT ?",
          [afterWorkspaceId],
          limit,
        );
    } catch (error) {
      throw mapError(error);
    }
  }

  listWorkspacesForLoopAfter(
    loopId: string,
    afterWorkspaceId: string | undefined,
    limit = 100,
  ): readonly WorkspaceRecord[] {
    this.ensureOpen();
    try {
      assertId(loopId, "loop id");
      if (afterWorkspaceId !== undefined) assertId(afterWorkspaceId, "workspace id cursor");
      return afterWorkspaceId === undefined
        ? this.workspacePage(
          "SELECT workspace_id FROM workspaces WHERE loop_id = ? ORDER BY workspace_id ASC LIMIT ?",
          [loopId],
          limit,
        )
        : this.workspacePage(
          "SELECT workspace_id FROM workspaces WHERE loop_id = ? AND workspace_id > ? ORDER BY workspace_id ASC LIMIT ?",
          [loopId, afterWorkspaceId],
          limit,
        );
    } catch (error) {
      throw mapError(error);
    }
  }

  getLatestWorkspaceForLoop(loopId: string): WorkspaceRecord | undefined {
    this.ensureOpen();
    try {
      assertId(loopId, "loop id");
      const row = this.db.prepare(`
        SELECT workspace_id FROM workspaces WHERE loop_id = ?
        ORDER BY created_at DESC, workspace_id DESC LIMIT 1
      `).get(loopId);
      return row === undefined ? undefined : selectWorkspaceRow(this.db, String(row.workspace_id));
    } catch (error) {
      throw mapError(error);
    }
  }

  getCheckpoint(checkpointId: string): CheckpointRecord | undefined {
    this.ensureOpen();
    try {
      return this.checkpointReader.getCheckpoint(checkpointId);
    } catch (error) {
      throw mapError(error);
    }
  }

  listCheckpoints(
    filter: CheckpointFilter = {},
    limit = DEFAULT_READ_LIMIT,
  ): readonly CheckpointRecord[] {
    this.ensureOpen();
    try {
      return this.checkpointReader.listCheckpoints(filter, limit);
    } catch (error) {
      throw mapError(error);
    }
  }

  getCheckpointPointer(workspaceId: string): CheckpointPointer | undefined {
    this.ensureOpen();
    try {
      return this.checkpointReader.getCheckpointPointer(workspaceId);
    } catch (error) {
      throw mapError(error);
    }
  }

  getActiveCheckpoint(workspaceId: string): CheckpointRecord | undefined {
    this.ensureOpen();
    try {
      return this.checkpointReader.getActiveCheckpoint(workspaceId);
    } catch (error) {
      throw mapError(error);
    }
  }

  getEvidence(evidenceId: string): EvidenceRecord | undefined {
    this.ensureOpen();
    try {
      return this.evidenceReader.getEvidence(evidenceId);
    } catch (error) {
      throw mapError(error);
    }
  }

  listEvidence(
    filter: EvidenceFilter = {},
    limit = DEFAULT_READ_LIMIT,
  ): readonly EvidenceRecord[] {
    this.ensureOpen();
    try {
      return this.evidenceReader.listEvidence(filter, limit);
    } catch (error) {
      throw mapError(error);
    }
  }

  getCommitOperation(operationId: string): CommitOperationRecord | undefined {
    this.ensureOpen();
    try {
      return this.evidenceReader.getCommitOperation(operationId);
    } catch (error) {
      throw mapError(error);
    }
  }

  listCommitOperations(
    filter: CommitOperationFilter = {},
    limit = DEFAULT_READ_LIMIT,
  ): readonly CommitOperationRecord[] {
    this.ensureOpen();
    try {
      return this.evidenceReader.listCommitOperations(filter, limit);
    } catch (error) {
      throw mapError(error);
    }
  }

  getLatestWorkerAttempt(taskId: string): AttemptRecord | undefined {
    this.ensureOpen();
    try {
      return this.evidenceReader.getLatestWorkerAttempt(taskId);
    } catch (error) {
      throw mapError(error);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch (error) {
      throw mapError(error);
    }
  }
}
