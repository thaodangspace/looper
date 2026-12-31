import type { DatabaseSync } from "node:sqlite";
import {
  assertId, canonicalJson, StorageInputError, toSafeInt, type JsonValue,
} from "./receipts.js";

const EVENT_KEYS = new Set(["type", "correlationId", "causationId", "data"]);

export interface EventInput {
  readonly type: string;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly data?: JsonValue;
}

export interface StoredEvent {
  readonly sequence: number;
  readonly type: string;
  readonly timestamp: string;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly data?: JsonValue;
}

export interface EventPage {
  readonly events: StoredEvent[];
  readonly nextCursor: number;
  readonly hasMore: boolean;
  readonly firstSequence: number | null;
  readonly lastSequence: number;
}

export interface NormalizedEvent {
  readonly type: string;
  readonly correlationId: string;
  readonly causationId: string | null;
  readonly dataJson: string | null;
}

export function normalizeEvent(input: unknown): NormalizedEvent {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new StorageInputError("Invalid event input");
  }
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!EVENT_KEYS.has(key)) throw new StorageInputError("Invalid event input");
  }
  assertId(record.type, "event type");
  assertId(record.correlationId, "event correlation id");
  let causationId: string | null = null;
  if (record.causationId !== undefined) {
    assertId(record.causationId, "event causation id");
    causationId = record.causationId;
  }
  return {
    type: record.type,
    correlationId: record.correlationId,
    causationId,
    dataJson: record.data === undefined ? null : canonicalJson(record.data),
  };
}

export function appendEvent(
  db: DatabaseSync,
  event: NormalizedEvent,
  timestamp: string,
): number {
  const result = db.prepare(`
    INSERT INTO events (type, timestamp, correlation_id, causation_id, data_json)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    event.type,
    timestamp,
    event.correlationId,
    event.causationId,
    event.dataJson,
  );
  const sequence = typeof result.lastInsertRowid === "bigint"
    ? Number(result.lastInsertRowid)
    : result.lastInsertRowid;
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error("Invalid event sequence");
  return sequence;
}

export function eventStats(
  db: DatabaseSync,
): { readonly firstSequence: number | null; readonly maxSequence: number } {
  const row = db.prepare(`
    SELECT MIN(sequence) AS first_sequence, MAX(sequence) AS last_sequence FROM events
  `).get();
  const first = row?.first_sequence;
  const last = row?.last_sequence;
  return {
    firstSequence: first === null || first === undefined ? null : toSafeInt(first, "event sequence"),
    maxSequence: last === null || last === undefined ? 0 : toSafeInt(last, "event sequence"),
  };
}

export function selectEvents(
  db: DatabaseSync,
  after: number,
  limit: number,
): StoredEvent[] {
  const rows = db.prepare(`
    SELECT sequence, type, timestamp, correlation_id, causation_id, data_json
    FROM events
    WHERE sequence > ?
    ORDER BY sequence ASC
    LIMIT ?
  `).all(after, limit);
  return rows.map((row) => {
    const causationId = row.causation_id;
    const dataJson = row.data_json;
    return {
      sequence: toSafeInt(row.sequence, "event sequence"),
      type: String(row.type),
      timestamp: String(row.timestamp),
      correlationId: String(row.correlation_id),
      ...(causationId === null ? {} : { causationId: String(causationId) }),
      ...(dataJson === null ? {} : { data: JSON.parse(String(dataJson)) as JsonValue }),
    };
  });
}
