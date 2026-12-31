import { lstatSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, parse } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  appendEvent, eventStats, normalizeEvent, selectEvents,
  type EventInput, type EventPage, type NormalizedEvent,
} from "./events.js";
import {
  MigrationError, readSchemaVersion, runMigrations, STORE_MIGRATIONS, validateMigrations,
  type Migration, type MigrationFaultInfo,
} from "./migrations.js";
import {
  insertIntent, intentExists, normalizeIntent, selectOutbox,
  type NormalizedIntent, type OutboxIntent, type OutboxIntentInput,
} from "./outbox.js";
import {
  assertId, assertMetadataKey, assertMetadataValue, canonicalJson, findReceiptRow,
  hashCanonical, insertReceipt, StorageInputError,
  type ApplyResult, type JsonValue, type ReceiptRecord,
} from "./receipts.js";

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

export interface TransitionContext {
  readonly revision: number;
  readonly lastSequence: number;
  expectRevision(expected: number): void;
  getMetadata(key: string): string | undefined;
  setMetadata(key: string, value: string): void;
  emit(event: EventInput): void;
  enqueue(intent: OutboxIntentInput): void;
}

export type Transition<T> = (context: TransitionContext) => T;

export interface Store {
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

class OpenedStore implements Store {
  private closed = false;
  private readonly beforeCommit?: (info: CommitFaultInfo) => void;
  private readonly afterCommit?: (info: CommitFaultInfo) => void;

  constructor(
    private readonly db: DatabaseSync,
    private readonly clock: () => Date,
    faults: StoreFaults | undefined,
    private readonly durability: DurabilityFacts,
  ) {
    this.beforeCommit = faults?.beforeCommit;
    this.afterCommit = faults?.afterCommit;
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
        if (existing.payloadHash !== payloadHash || existing.payloadJson !== canonicalPayload) {
          throw new StoreError("CONFLICT", "Mutation key was already used with a different payload");
        }
        const result = parseStoredResult(existing.resultJson) as T;
        db.exec("COMMIT");
        return {
          scope: existing.scope,
          key: existing.key,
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
      let active = true;
      const assertActive = (): void => {
        if (!active) {
          throw new StoreError("INVALID_INPUT", "Transition context is no longer active");
        }
      };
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
        emit(event: EventInput): void {
          assertActive();
          if (pendingEvents.length >= MAX_EVENTS_PER_MUTATION) {
            throw new StorageInputError("Too many events in mutation");
          }
          pendingEvents.push(normalizeEvent(event));
        },
        enqueue(intent: OutboxIntentInput): void {
          assertActive();
          if (pendingIntents.length >= MAX_INTENTS_PER_MUTATION) {
            throw new StorageInputError("Too many outbox intents in mutation");
          }
          pendingIntents.push(normalizeIntent(intent));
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
      const timestamp = readTimestamp(this.clock);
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
        payloadJson: canonicalPayload,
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
        key: row.key,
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

  getMetadata(key: string): string | undefined {
    this.ensureOpen();
    try {
      assertMetadataKey(key);
      return readMetadataValue(this.db, key);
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
