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
  return rows.map((row) => {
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
  });
}
