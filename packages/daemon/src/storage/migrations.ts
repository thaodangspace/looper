import type { DatabaseSync } from "node:sqlite";

const MIGRATION_NAME = /^[a-zA-Z0-9._:-]+$/;

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly up: (db: DatabaseSync) => void;
}

export interface MigrationFaultInfo {
  readonly version: number;
  readonly name: string;
  readonly stage: "before" | "after";
}

export type MigrationErrorReason = "invalid-config" | "newer" | "failed";

export class MigrationError extends Error {
  constructor(
    readonly reason: MigrationErrorReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "MigrationError";
  }
}

export const STORE_MIGRATIONS: readonly Migration[] = Object.freeze([
  Object.freeze({
    version: 1,
    name: "initial-storage-schema",
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL
        ) STRICT;

        CREATE TABLE metadata (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        ) STRICT;

        CREATE TABLE receipts (
          scope TEXT NOT NULL,
          key TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          result_json TEXT NOT NULL,
          revision INTEGER NOT NULL,
          last_sequence INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (scope, key)
        ) STRICT;

        CREATE TABLE events (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          type TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          correlation_id TEXT NOT NULL,
          causation_id TEXT,
          data_json TEXT
        ) STRICT;

        CREATE TABLE outbox (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          key TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK (status IN ('pending', 'executing', 'observed', 'reconciled', 'uncertain')),
          created_at TEXT NOT NULL
        ) STRICT;

        INSERT INTO metadata (key, value) VALUES
          ('revision', '0'),
          ('last_sequence', '0');
      `);
    },
  }),
]);

export const STORE_SCHEMA_VERSION = STORE_MIGRATIONS[STORE_MIGRATIONS.length - 1]!.version;

export function validateMigrations(migrations: unknown): readonly Migration[] {
  if (!Array.isArray(migrations) || migrations.length === 0) {
    throw new MigrationError("invalid-config", "At least one store migration is required");
  }
  const validated: Migration[] = [];
  const names = new Set<string>();
  for (let index = 0; index < migrations.length; index += 1) {
    const entry = migrations[index] as unknown;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new MigrationError("invalid-config", "Invalid store migration");
    }
    const record = entry as Record<string, unknown>;
    if (Object.keys(record).some((key) => !["version", "name", "up"].includes(key))) {
      throw new MigrationError("invalid-config", "Invalid store migration");
    }
    if (record.version !== index + 1) {
      throw new MigrationError("invalid-config", "Store migrations must be consecutively numbered from 1");
    }
    if (
      typeof record.name !== "string" || record.name.length < 1 ||
      record.name.length > 128 || !MIGRATION_NAME.test(record.name)
    ) {
      throw new MigrationError("invalid-config", "Invalid store migration name");
    }
    if (names.has(record.name)) {
      throw new MigrationError("invalid-config", "Store migration names must be unique");
    }
    if (typeof record.up !== "function") {
      throw new MigrationError("invalid-config", "Store migration must define up()");
    }
    names.add(record.name);
    validated.push(record as unknown as Migration);
  }
  return validated;
}

export function readSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get();
  const value = row?.user_version;
  const version = typeof value === "bigint" ? Number(value) : value;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) {
    throw new MigrationError("failed", "Invalid store schema version");
  }
  return version;
}

function validateHistory(
  db: DatabaseSync,
  migrations: readonly Migration[],
  current: number,
): void {
  let rows: Record<string, unknown>[];
  try {
    rows = db.prepare("SELECT version, name FROM schema_migrations ORDER BY version ASC").all();
  } catch (error) {
    throw new MigrationError("failed", "Store schema history is unreadable", { cause: error });
  }
  if (rows.length !== current) {
    throw new MigrationError("failed", "Store schema history does not match its version");
  }
  for (let index = 0; index < current; index += 1) {
    const expected = migrations[index]!;
    const row = rows[index]!;
    const version = typeof row.version === "bigint" ? Number(row.version) : row.version;
    if (version !== expected.version || row.name !== expected.name) {
      throw new MigrationError("failed", "Store schema history does not match migrations");
    }
  }
}

export function runMigrations(
  db: DatabaseSync,
  migrations: readonly Migration[],
  faults?: { readonly migration?: (info: MigrationFaultInfo) => void },
): void {
  const validated = validateMigrations(migrations);
  const latest = validated[validated.length - 1]!.version;
  const current = readSchemaVersion(db);
  if (current > latest) {
    throw new MigrationError(
      "newer",
      `Store schema version ${current} is newer than supported version ${latest}`,
    );
  }
  if (current > 0) validateHistory(db, validated, current);
  for (const migration of validated) {
    if (migration.version <= current) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      faults?.migration?.({
        version: migration.version,
        name: migration.name,
        stage: "before",
      });
      const result = migration.up(db) as unknown;
      if (
        result !== undefined &&
        (typeof result === "object" || typeof result === "function") &&
        typeof (result as { then?: unknown }).then === "function"
      ) {
        throw new MigrationError("failed", "Store migrations must be synchronous");
      }
      db.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)")
        .run(migration.version, migration.name);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      faults?.migration?.({
        version: migration.version,
        name: migration.name,
        stage: "after",
      });
      db.exec("COMMIT");
    } catch (error) {
      try {
        if (db.isTransaction) db.exec("ROLLBACK");
      } catch {
        // Preserve the original migration failure.
      }
      if (error instanceof MigrationError) throw error;
      throw new MigrationError(
        "failed",
        `Store schema migration ${migration.version} failed`,
        { cause: error },
      );
    }
  }
}
