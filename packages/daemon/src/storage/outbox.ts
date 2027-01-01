import type { DatabaseSync } from "node:sqlite";
import {
  assertId, canonicalJson, StorageInputError, toSafeInt, type JsonValue,
} from "./receipts.js";

const INTENT_KEYS = new Set(["key", "kind", "payload"]);
const OUTBOX_STATUSES = new Set(["pending", "executing", "observed", "reconciled", "uncertain"]);

export type OutboxStatus = "pending" | "executing" | "observed" | "reconciled" | "uncertain";

export interface OutboxIntentInput {
  readonly key: string;
  readonly kind: string;
  readonly payload: JsonValue;
}

export interface OutboxIntent {
  readonly sequence: number;
  readonly key: string;
  readonly kind: string;
  readonly payload: JsonValue;
  readonly status: OutboxStatus;
  readonly createdAt: string;
}

export interface OutboxLoopPage {
  readonly intents: readonly OutboxIntent[];
  readonly nextSequence: number;
  readonly hasMore: boolean;
}

export interface NormalizedIntent {
  readonly key: string;
  readonly kind: string;
  readonly payloadJson: string;
}

export function normalizeIntent(input: unknown): NormalizedIntent {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new StorageInputError("Invalid outbox intent");
  }
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!INTENT_KEYS.has(key)) throw new StorageInputError("Invalid outbox intent");
  }
  assertId(record.key, "outbox intent key");
  assertId(record.kind, "outbox intent kind");
  if (!Object.hasOwn(record, "payload")) {
    throw new StorageInputError("Outbox intent payload is required");
  }
  return {
    key: record.key,
    kind: record.kind,
    payloadJson: canonicalJson(record.payload),
  };
}

export function intentExists(db: DatabaseSync, key: string): boolean {
  return db.prepare("SELECT 1 AS present FROM outbox WHERE key = ?").get(key) !== undefined;
}

export function insertIntent(
  db: DatabaseSync,
  intent: NormalizedIntent,
  createdAt: string,
): void {
  db.prepare(`
    INSERT INTO outbox (key, kind, payload_json, created_at)
    VALUES (?, ?, ?, ?)
  `).run(intent.key, intent.kind, intent.payloadJson, createdAt);
}

export function selectOutbox(db: DatabaseSync, limit: number): OutboxIntent[] {
  const rows = db.prepare(`
    SELECT sequence, key, kind, payload_json, status, created_at
    FROM outbox
    ORDER BY sequence ASC
    LIMIT ?
  `).all(limit);
  return rows.map(mapOutboxRow);
}

function mapOutboxRow(row: Record<string, unknown>): OutboxIntent {
  const status = String(row.status);
  if (!OUTBOX_STATUSES.has(status)) throw new Error("Invalid outbox status");
  return {
    sequence: toSafeInt(row.sequence, "outbox sequence"),
    key: String(row.key),
    kind: String(row.kind),
    payload: JSON.parse(String(row.payload_json)) as JsonValue,
    status: status as OutboxStatus,
    createdAt: String(row.created_at),
  };
}

/** Exact loop-scoped outbox page; unrelated rows cannot hide pending effects. */
export function selectOutboxForLoop(
  db: DatabaseSync,
  loopId: string,
  options: {
    readonly afterSequence?: number;
    readonly limit?: number;
    readonly includeReconciled?: boolean;
  } = {},
): OutboxLoopPage {
  assertId(loopId, "loop id");
  const allowed = ["afterSequence", "limit", "includeReconciled"];
  if (typeof options !== "object" || options === null || Array.isArray(options) ||
      Object.keys(options).some((key) => !allowed.includes(key))) {
    throw new StorageInputError("Invalid outbox page options");
  }
  const after = options.afterSequence ?? 0;
  if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) {
    throw new StorageInputError("Invalid outbox cursor");
  }
  const limit = options.limit ?? 100;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw new StorageInputError("Invalid outbox page limit");
  }
  if (options.includeReconciled !== undefined && typeof options.includeReconciled !== "boolean") {
    throw new StorageInputError("Invalid outbox status option");
  }
  const includeReconciled = options.includeReconciled === true;
  const rows = includeReconciled
    ? db.prepare(`
        SELECT sequence, key, kind, payload_json, status, created_at
        FROM outbox
        WHERE json_extract(payload_json, '$.loopId') = ? AND sequence > ?
        ORDER BY sequence ASC LIMIT ?
      `).all(loopId, after, limit + 1)
    : db.prepare(`
        SELECT sequence, key, kind, payload_json, status, created_at
        FROM outbox
        WHERE json_extract(payload_json, '$.loopId') = ? AND sequence > ?
          AND status <> 'reconciled'
        ORDER BY sequence ASC LIMIT ?
      `).all(loopId, after, limit + 1);
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const intents = pageRows.map(mapOutboxRow);
  return {
    intents,
    nextSequence: intents.length === 0 ? after : intents[intents.length - 1]!.sequence,
    hasMore,
  };
}

const OUTBOX_TRANSITIONS: Record<OutboxStatus, readonly OutboxStatus[]> = {
  pending: ["pending", "executing", "observed", "reconciled", "uncertain"],
  executing: ["executing", "observed", "reconciled", "uncertain"],
  observed: ["observed", "reconciled", "uncertain"],
  uncertain: ["uncertain", "reconciled"],
  reconciled: ["reconciled"],
};

/**
 * Advances one dispatch/effect intent along its durable lifecycle. Uncertain
 * intents remain visible and are never silently retried as pending work.
 */
export function updateOutboxStatusRow(
  db: DatabaseSync,
  key: string,
  status: OutboxStatus,
): OutboxStatus {
  assertId(key, "outbox intent key");
  if (!OUTBOX_STATUSES.has(status)) throw new StorageInputError("Invalid outbox status");
  const row = db.prepare("SELECT status FROM outbox WHERE key = ?").get(key);
  if (row === undefined) throw new StorageInputError("Outbox intent was not found");
  const current = String(row.status) as OutboxStatus;
  if (!OUTBOX_STATUSES.has(current)) throw new Error("Invalid outbox status");
  if (!OUTBOX_TRANSITIONS[current].includes(status)) {
    throw new StorageInputError("Invalid outbox status transition");
  }
  if (current !== status) {
    db.prepare("UPDATE outbox SET status = ? WHERE key = ?").run(status, key);
  }
  return status;
}
