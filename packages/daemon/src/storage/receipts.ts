import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

const MAX_JSON_BYTES = 1024 * 1024;
const MAX_JSON_DEPTH = 64;
const ID_PATTERN = /^[a-zA-Z0-9._:-]+$/;
const RESERVED_METADATA_KEYS = new Set(["revision", "last_sequence"]);

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export class StorageInputError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StorageInputError";
  }
}

export interface ReceiptRecord<T = unknown> {
  readonly scope: string;
  readonly key: string;
  readonly payloadHash: string;
  readonly result: T;
  readonly revision: number;
  readonly lastSequence: number;
  readonly createdAt: string;
}

export interface ApplyResult<T = unknown> extends ReceiptRecord<T> {
  readonly replayed: boolean;
}

export interface StoredReceiptRow {
  readonly scope: string;
  readonly key: string;
  readonly payloadHash: string;
  readonly payloadJson: string;
  readonly resultJson: string;
  readonly revision: number;
  readonly lastSequence: number;
  readonly createdAt: string;
}

export function assertId(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 128 || !ID_PATTERN.test(value)) {
    throw new StorageInputError(`Invalid ${label}`);
  }
}

export function assertMetadataKey(key: unknown): asserts key is string {
  assertId(key, "metadata key");
  if (RESERVED_METADATA_KEYS.has(key)) throw new StorageInputError("Reserved metadata key");
}

export function assertMetadataValue(value: unknown): asserts value is string {
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > MAX_JSON_BYTES) {
    throw new StorageInputError("Invalid metadata value");
  }
}

export function toSafeInt(value: unknown, label: string): number {
  if (typeof value === "bigint") {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`Invalid ${label}`);
    return Number(value);
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error(`Invalid ${label}`);
  return value;
}

function encodeJson(value: unknown, depth: number, seen: WeakSet<object>): string {
  if (depth > MAX_JSON_DEPTH) throw new StorageInputError("JSON value is nested too deeply");
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new StorageInputError("JSON numbers must be finite");
      return Object.is(value, -0) ? "0" : JSON.stringify(value);
    case "object":
      break;
    default:
      throw new StorageInputError("Value is not valid JSON data");
  }
  const object = value as object;
  if (Array.isArray(object)) {
    if (seen.has(object)) throw new StorageInputError("JSON value contains a cycle");
    if (Object.getOwnPropertySymbols(object).length > 0) {
      throw new StorageInputError("JSON arrays cannot have symbol properties");
    }
    seen.add(object);
    const parts: string[] = [];
    for (let index = 0; index < object.length; index += 1) {
      if (!Object.hasOwn(object, index)) throw new StorageInputError("JSON arrays must not be sparse");
      parts.push(encodeJson(object[index], depth + 1, seen));
    }
    if (Object.keys(object).length !== object.length) {
      throw new StorageInputError("JSON arrays cannot have non-index properties");
    }
    seen.delete(object);
    return `[${parts.join(",")}]`;
  }
  const prototype = Object.getPrototypeOf(object);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new StorageInputError("Value is not a plain JSON object");
  }
  if (seen.has(object)) throw new StorageInputError("JSON value contains a cycle");
  if (Object.getOwnPropertySymbols(object).length > 0) {
    throw new StorageInputError("JSON objects cannot have symbol properties");
  }
  seen.add(object);
  const record = object as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${encodeJson(record[key], depth + 1, seen)}`);
  seen.delete(object);
  return `{${entries.join(",")}}`;
}

/** Canonical JSON for payload hashing and durable replay comparison. */
export function canonicalJson(value: unknown): string {
  const encoded = encodeJson(value, 0, new WeakSet());
  if (Buffer.byteLength(encoded, "utf8") > MAX_JSON_BYTES) {
    throw new StorageInputError("JSON value is too large");
  }
  return encoded;
}

export function hashCanonical(canonical: string): string {
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Storage key for a receipt row. The raw caller key is never persisted:
 * it may itself bear a secret, so only a scope-bound SHA-256 digest is
 * stored. Callers still see their original key through the Store API.
 */
export function receiptStorageKey(scope: string, key: string): string {
  const digest = createHash("sha256")
    .update(scope, "utf8")
    .update("\0", "utf8")
    .update(key, "utf8")
    .digest("hex");
  return `h1-${digest}`;
}

/**
 * Safe payload_json placeholder for new receipts. The exact request
 * identity is payload_hash (SHA-256 of the canonical payload); the raw
 * payload itself, which may contain comments or credentials, is not stored.
 */
export function safeReceiptPayloadJson(payloadHash: string): string {
  return canonicalJson({ version: 1, payloadHash });
}

function findReceiptRowByStoredKey(
  db: DatabaseSync,
  scope: string,
  storedKey: string,
): StoredReceiptRow | undefined {
  const row = db.prepare(`
    SELECT scope, key, payload_hash, payload_json, result_json, revision, last_sequence, created_at
    FROM receipts
    WHERE scope = ? AND key = ?
  `).get(scope, storedKey);
  if (!row) return undefined;
  return {
    scope: String(row.scope),
    key: String(row.key),
    payloadHash: String(row.payload_hash),
    payloadJson: String(row.payload_json),
    resultJson: String(row.result_json),
    revision: toSafeInt(row.revision, "receipt revision"),
    lastSequence: toSafeInt(row.last_sequence, "receipt last sequence"),
    createdAt: String(row.created_at),
  };
}

/**
 * Finds a receipt by its hashed storage key, falling back to a legacy row
 * stored under the raw caller key by an earlier version. Legacy rows are
 * read and replayed as-is; they are never rewritten or discarded here.
 */
export function findReceiptRow(
  db: DatabaseSync,
  scope: string,
  key: string,
): StoredReceiptRow | undefined {
  const storageKey = receiptStorageKey(scope, key);
  const hashed = findReceiptRowByStoredKey(db, scope, storageKey);
  if (hashed !== undefined) return hashed;
  if (storageKey !== key) return findReceiptRowByStoredKey(db, scope, key);
  return undefined;
}

export function insertReceipt(
  db: DatabaseSync,
  row: StoredReceiptRow,
): void {
  db.prepare(`
    INSERT INTO receipts (
      scope, key, payload_hash, payload_json, result_json, revision, last_sequence, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.scope,
    receiptStorageKey(row.scope, row.key),
    row.payloadHash,
    row.payloadJson,
    row.resultJson,
    row.revision,
    row.lastSequence,
    row.createdAt,
  );
}
