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
  Object.freeze({
    version: 2,
    name: "goal-runs-admission-ledger",
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE loops (
          loop_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          project_root TEXT NOT NULL,
          mode TEXT NOT NULL CHECK (mode = 'goal'),
          desired_state TEXT NOT NULL
            CHECK (desired_state IN ('pending', 'running', 'paused', 'stopped', 'completed')),
          observed_state TEXT NOT NULL
            CHECK (observed_state IN (
              'draft', 'active', 'waiting', 'pausing', 'paused',
              'blocked', 'stopping', 'stopped', 'completed'
            )),
          revision INTEGER NOT NULL CHECK (revision >= 0),
          contract_revision INTEGER NOT NULL CHECK (contract_revision >= 1),
          content_digest TEXT NOT NULL,
          epoch INTEGER NOT NULL CHECK (epoch >= 0),
          caps_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE global_caps (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          caps_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE contracts (
          loop_id TEXT NOT NULL REFERENCES loops(loop_id) ON DELETE CASCADE,
          revision INTEGER NOT NULL CHECK (revision >= 1),
          content_digest TEXT NOT NULL,
          contract_json TEXT NOT NULL,
          actor TEXT NOT NULL CHECK (actor = 'user'),
          created_at TEXT NOT NULL,
          PRIMARY KEY (loop_id, revision)
        ) STRICT;

        CREATE TABLE runs (
          run_id TEXT PRIMARY KEY,
          loop_id TEXT NOT NULL REFERENCES loops(loop_id) ON DELETE CASCADE,
          contract_revision INTEGER NOT NULL,
          content_digest TEXT NOT NULL,
          actor TEXT NOT NULL CHECK (actor = 'user'),
          base_revision INTEGER NOT NULL CHECK (base_revision >= 0),
          base_sha TEXT NOT NULL,
          profile_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN (
            'queued', 'running', 'verifying', 'succeeded',
            'blocked', 'failed', 'cancelled'
          )),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (loop_id, contract_revision)
            REFERENCES contracts(loop_id, revision)
        ) STRICT;

        CREATE TABLE tasks (
          task_id TEXT PRIMARY KEY,
          loop_id TEXT NOT NULL REFERENCES loops(loop_id) ON DELETE CASCADE,
          run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
          ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
          kind TEXT NOT NULL CHECK (kind = 'goal'),
          status TEXT NOT NULL CHECK (status IN (
            'pending', 'ready', 'running', 'verifying',
            'verified', 'blocked', 'skipped', 'superseded'
          )),
          required INTEGER NOT NULL CHECK (required IN (0, 1)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (run_id, ordinal)
        ) STRICT;

        CREATE TABLE attempts (
          attempt_id TEXT PRIMARY KEY,
          loop_id TEXT NOT NULL REFERENCES loops(loop_id) ON DELETE CASCADE,
          run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
          ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
          role TEXT NOT NULL CHECK (role IN ('worker', 'reviewer')),
          status TEXT NOT NULL CHECK (status IN (
            'reserved', 'running', 'checkpointing', 'finished',
            'interrupted', 'reconciling', 'recovered', 'blocked', 'cancelled'
          )),
          epoch INTEGER NOT NULL CHECK (epoch >= 1),
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          lease_id TEXT NOT NULL,
          reservation_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (task_id, ordinal)
        ) STRICT;

        CREATE TABLE leases (
          lease_id TEXT PRIMARY KEY,
          loop_id TEXT NOT NULL REFERENCES loops(loop_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
          attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(attempt_id) ON DELETE CASCADE,
          slot TEXT NOT NULL CHECK (slot = 'writer'),
          epoch INTEGER NOT NULL CHECK (epoch >= 1),
          status TEXT NOT NULL CHECK (status IN ('active', 'released', 'revoked')),
          acquired_at TEXT NOT NULL,
          released_at TEXT,
          CHECK (
            (status = 'active' AND released_at IS NULL) OR
            (status <> 'active' AND released_at IS NOT NULL)
          )
        ) STRICT;

        CREATE UNIQUE INDEX leases_one_active_writer
          ON leases(slot) WHERE status = 'active';
        CREATE INDEX leases_loop_idx ON leases(loop_id);

        CREATE TABLE reservations (
          reservation_id TEXT PRIMARY KEY,
          loop_id TEXT NOT NULL REFERENCES loops(loop_id) ON DELETE CASCADE,
          run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
          attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(attempt_id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('worker', 'reviewer')),
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('held', 'settled', 'uncertain')),
          requested_attempts INTEGER NOT NULL CHECK (requested_attempts >= 1),
          requested_iterations INTEGER NOT NULL CHECK (requested_iterations >= 0),
          requested_tool_calls INTEGER NOT NULL CHECK (requested_tool_calls >= 0),
          requested_duration_ms INTEGER NOT NULL CHECK (requested_duration_ms >= 0),
          requested_cost_micros INTEGER NOT NULL CHECK (requested_cost_micros >= 0),
          outstanding_attempts INTEGER NOT NULL CHECK (outstanding_attempts >= 0),
          outstanding_iterations INTEGER NOT NULL CHECK (outstanding_iterations >= 0),
          outstanding_tool_calls INTEGER NOT NULL CHECK (outstanding_tool_calls >= 0),
          outstanding_duration_ms INTEGER NOT NULL CHECK (outstanding_duration_ms >= 0),
          outstanding_cost_micros INTEGER NOT NULL CHECK (outstanding_cost_micros >= 0),
          pricing_kind TEXT NOT NULL CHECK (pricing_kind IN ('priced', 'bounded')),
          pricing_upper_bound_micros INTEGER
            CHECK (pricing_upper_bound_micros IS NULL OR pricing_upper_bound_micros >= 1),
          final_reported INTEGER NOT NULL CHECK (final_reported IN (0, 1)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK (outstanding_attempts <= requested_attempts),
          CHECK (outstanding_iterations <= requested_iterations),
          CHECK (outstanding_tool_calls <= requested_tool_calls),
          CHECK (outstanding_duration_ms <= requested_duration_ms),
          CHECK (outstanding_cost_micros <= requested_cost_micros)
        ) STRICT;

        CREATE INDEX reservations_loop_idx ON reservations(loop_id);
        CREATE INDEX reservations_attempt_idx ON reservations(attempt_id);

        CREATE TABLE usage_receipts (
          provider_attempt_id TEXT PRIMARY KEY,
          reservation_id TEXT NOT NULL REFERENCES reservations(reservation_id) ON DELETE CASCADE,
          attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id) ON DELETE CASCADE,
          loop_id TEXT NOT NULL REFERENCES loops(loop_id) ON DELETE CASCADE,
          run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
          status TEXT NOT NULL CHECK (status IN ('settled', 'uncertain', 'reconciled')),
          certainty TEXT NOT NULL CHECK (certainty IN ('exact', 'estimated', 'uncertain')),
          charged INTEGER NOT NULL CHECK (charged IN (0, 1)),
          attempts INTEGER NOT NULL CHECK (attempts >= 0),
          iterations INTEGER NOT NULL CHECK (iterations >= 0),
          tool_calls INTEGER NOT NULL CHECK (tool_calls >= 0),
          duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
          cost_micros INTEGER NOT NULL CHECK (cost_micros >= 0),
          assignment_epoch INTEGER NOT NULL CHECK (assignment_epoch >= 0),
          stale INTEGER NOT NULL CHECK (stale IN (0, 1)),
          final INTEGER NOT NULL CHECK (final IN (0, 1)),
          decision_applied INTEGER NOT NULL CHECK (decision_applied IN (0, 1)),
          stale_decision INTEGER NOT NULL CHECK (stale_decision IN (0, 1)),
          received_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX usage_receipts_reservation_idx ON usage_receipts(reservation_id);
        CREATE INDEX usage_receipts_loop_idx ON usage_receipts(loop_id);
      `);
    },
  }),
  Object.freeze({
    version: 3,
    name: "workspaces-checkpoints",
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE workspaces (
          workspace_id TEXT PRIMARY KEY,
          loop_id TEXT NOT NULL REFERENCES loops(loop_id) ON DELETE CASCADE,
          run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
          project_id TEXT NOT NULL,
          project_root TEXT NOT NULL,
          common_dir TEXT NOT NULL,
          base_sha TEXT NOT NULL,
          branch_ref TEXT NOT NULL UNIQUE,
          worktree_path TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'blocked')),
          blocked_reason TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK (
            (status = 'blocked' AND blocked_reason IS NOT NULL) OR
            (status <> 'blocked' AND blocked_reason IS NULL)
          )
        ) STRICT;

        CREATE INDEX workspaces_loop_idx ON workspaces(loop_id);
        CREATE INDEX workspaces_run_idx ON workspaces(run_id);

        CREATE TABLE checkpoints (
          checkpoint_id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
          loop_id TEXT NOT NULL REFERENCES loops(loop_id) ON DELETE CASCADE,
          run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
          attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id) ON DELETE CASCADE,
          lease_id TEXT NOT NULL REFERENCES leases(lease_id) ON DELETE CASCADE,
          epoch INTEGER NOT NULL CHECK (epoch >= 1),
          kind TEXT NOT NULL CHECK (kind IN ('baseline', 'checkpoint')),
          ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
          base_sha TEXT NOT NULL,
          head_sha TEXT NOT NULL,
          manifest_path TEXT NOT NULL UNIQUE,
          manifest_digest TEXT NOT NULL,
          manifest_bytes INTEGER NOT NULL CHECK (manifest_bytes >= 1),
          request_digest TEXT NOT NULL,
          handoff_json TEXT,
          pending_effects_json TEXT NOT NULL,
          unsafe_restore INTEGER NOT NULL CHECK (unsafe_restore IN (0, 1)),
          created_at TEXT NOT NULL,
          UNIQUE (workspace_id, ordinal)
        ) STRICT;

        CREATE INDEX checkpoints_workspace_idx ON checkpoints(workspace_id);
        CREATE INDEX checkpoints_attempt_idx ON checkpoints(attempt_id);

        CREATE TABLE checkpoint_pointers (
          workspace_id TEXT PRIMARY KEY
            REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
          checkpoint_id TEXT NOT NULL
            REFERENCES checkpoints(checkpoint_id) ON DELETE CASCADE,
          updated_at TEXT NOT NULL
        ) STRICT;
      `);
    },
  }),
  Object.freeze({
    version: 4,
    name: "verification-evidence-commits",
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE evidence (
          evidence_id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
          loop_id TEXT NOT NULL REFERENCES loops(loop_id) ON DELETE CASCADE,
          run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
          worker_attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id) ON DELETE CASCADE,
          worker_id TEXT,
          reviewer_attempt_id TEXT,
          reviewer_id TEXT,
          contract_revision INTEGER NOT NULL CHECK (contract_revision >= 1),
          content_digest TEXT NOT NULL,
          base_sha TEXT NOT NULL,
          head_sha TEXT NOT NULL,
          subject_digest TEXT NOT NULL,
          snapshot_digest TEXT NOT NULL,
          input_digest TEXT NOT NULL,
          request_digest TEXT NOT NULL,
          loop_epoch INTEGER NOT NULL CHECK (loop_epoch >= 0),
          loop_revision INTEGER NOT NULL CHECK (loop_revision >= 0),
          decision TEXT NOT NULL CHECK (decision IN ('passed', 'failed')),
          reason TEXT,
          detail TEXT,
          current INTEGER NOT NULL CHECK (current IN (0, 1)),
          complete INTEGER NOT NULL CHECK (complete IN (0, 1)),
          changed INTEGER NOT NULL CHECK (changed IN (0, 1)),
          checks_json TEXT NOT NULL,
          acceptance_json TEXT NOT NULL,
          review_json TEXT,
          created_at TEXT NOT NULL,
          CHECK (
            (decision = 'passed' AND reason IS NULL AND detail IS NULL) OR
            (decision = 'failed' AND reason IS NOT NULL)
          )
        ) STRICT;

        CREATE INDEX evidence_loop_idx ON evidence(loop_id);
        CREATE INDEX evidence_workspace_idx ON evidence(workspace_id);

        CREATE TABLE commit_operations (
          operation_id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
          loop_id TEXT NOT NULL REFERENCES loops(loop_id) ON DELETE CASCADE,
          run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
          evidence_id TEXT NOT NULL REFERENCES evidence(evidence_id) ON DELETE CASCADE,
          branch_ref TEXT NOT NULL,
          base_sha TEXT NOT NULL,
          parent_sha TEXT NOT NULL,
          subject_digest TEXT NOT NULL,
          request_digest TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN (
            'pending', 'committed', 'unchanged', 'blocked', 'uncertain'
          )),
          commit_sha TEXT,
          tree_sha TEXT,
          blocked_reason TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK (
            (status = 'pending' AND commit_sha IS NULL AND tree_sha IS NULL AND blocked_reason IS NULL) OR
            (status = 'committed' AND commit_sha IS NOT NULL AND tree_sha IS NOT NULL AND blocked_reason IS NULL) OR
            (status = 'unchanged' AND commit_sha IS NULL AND tree_sha IS NOT NULL AND blocked_reason IS NULL) OR
            (status IN ('blocked', 'uncertain') AND commit_sha IS NULL AND tree_sha IS NULL AND blocked_reason IS NOT NULL)
          )
        ) STRICT;

        CREATE INDEX commit_operations_workspace_idx ON commit_operations(workspace_id);
        CREATE INDEX commit_operations_evidence_idx ON commit_operations(evidence_id);
        CREATE INDEX commit_operations_loop_idx ON commit_operations(loop_id);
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
