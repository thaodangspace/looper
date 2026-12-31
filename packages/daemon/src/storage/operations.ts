import type { DatabaseSync } from "node:sqlite";
import type { SettleUsageInput, SettleUsageResult } from "../admission.js";
import { redactText } from "../redaction.js";
import { canonicalJson, assertId, StorageInputError, toSafeInt } from "./receipts.js";
import type { EventInput } from "./events.js";
import type {
  AttemptRecord, LoopRecord, RunRecord, TaskRecord, TaskStatus,
} from "./loops.js";
import type { LeaseRecord } from "./leases.js";

export const DEFAULT_WORKSPACE_READ_LIMIT = 100;
export const MAX_WORKSPACE_READ_LIMIT = 500;
export const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
export const MAX_HANDOFF_BYTES = 16 * 1024;
export const MAX_HANDOFF_TEXT_BYTES = 4096;
export const MAX_HANDOFF_ITEM_BYTES = 1024;
export const MAX_HANDOFF_ITEMS = 32;
export const MAX_CAPTURED_FILES = 2048;
export const MAX_CHECKPOINT_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_CAPTURED_TOTAL_BYTES = 64 * 1024 * 1024;

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DIGEST = /^[0-9a-f]{64}$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const HANDOFF_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const BRANCH_REF = /^refs\/heads\/looper\/[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;

const HANDOFF_FIELDS = [
  "summary", "completed", "remaining", "decisions", "failedApproaches",
  "relevantFiles", "artifacts", "warnings",
] as const;
type HandoffField = (typeof HANDOFF_FIELDS)[number];
const HANDOFF_ARRAYS = new Set<HandoffField>([
  "completed", "remaining", "decisions", "failedApproaches",
  "relevantFiles", "artifacts", "warnings",
]);

export type WorkspaceStatus = "pending" | "ready" | "blocked";
export type CheckpointKind = "baseline" | "checkpoint";

export interface CheckpointHandoffInput {
  readonly summary?: string;
  readonly completed?: readonly string[];
  readonly remaining?: readonly string[];
  readonly decisions?: readonly string[];
  readonly failedApproaches?: readonly string[];
  readonly relevantFiles?: readonly string[];
  readonly artifacts?: readonly string[];
  readonly warnings?: readonly string[];
}

export interface CheckpointHandoff {
  readonly summary: string;
  readonly completed: readonly string[];
  readonly remaining: readonly string[];
  readonly decisions: readonly string[];
  readonly failedApproaches: readonly string[];
  readonly relevantFiles: readonly string[];
  readonly artifacts: readonly string[];
  readonly warnings: readonly string[];
  readonly missingFields: readonly HandoffField[];
}

export interface WorkspaceRecord {
  readonly workspaceId: string;
  readonly loopId: string;
  readonly runId: string;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly commonDir: string;
  readonly baseSha: string;
  readonly branchRef: string;
  readonly worktreePath: string;
  readonly status: WorkspaceStatus;
  readonly blockedReason?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BeginWorkspaceSetupInput {
  readonly workspaceId: string;
  readonly loopId: string;
  readonly runId: string;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly commonDir: string;
  readonly baseSha: string;
  readonly branchRef: string;
  readonly worktreePath: string;
}

export interface MarkWorkspaceReadyInput {
  readonly workspaceId: string;
}

export interface MarkWorkspaceBlockedInput {
  readonly workspaceId: string;
  readonly reason: string;
}

export interface WorkspaceFilter {
  readonly loopId?: string;
  readonly runId?: string;
}

export interface CheckpointRecord {
  readonly checkpointId: string;
  readonly workspaceId: string;
  readonly loopId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly kind: CheckpointKind;
  readonly ordinal: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly manifestPath: string;
  readonly manifestDigest: string;
  readonly manifestBytes: number;
  readonly requestDigest: string;
  readonly handoff: CheckpointHandoff | null;
  readonly pendingEffects: readonly string[];
  readonly unsafeRestore: boolean;
  readonly createdAt: string;
}

export interface CheckpointPointer {
  readonly workspaceId: string;
  readonly checkpointId: string;
  readonly updatedAt: string;
}

export interface CommitCheckpointInput {
  readonly checkpointId: string;
  readonly workspaceId: string;
  readonly attemptId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly expectedRevision?: number;
  readonly kind: CheckpointKind;
  readonly baseSha: string;
  readonly headSha: string;
  readonly manifestPath: string;
  readonly manifestDigest: string;
  readonly manifestBytes: number;
  readonly requestDigest: string;
  readonly handoff: CheckpointHandoff | null;
  readonly pendingEffects: readonly string[];
  readonly unsafeRestore: boolean;
  readonly usage?: readonly SettleUsageInput[];
  readonly taskStatus?: TaskStatus;
}

export interface CommitCheckpointResult {
  readonly checkpoint: CheckpointRecord;
  readonly pointer: CheckpointPointer;
}

export interface CheckpointFilter {
  readonly workspaceId?: string;
  readonly loopId?: string;
  readonly attemptId?: string;
}

export interface CheckpointReadBackend {
  readonly workspaces: {
    get(workspaceId: string): WorkspaceRecord | undefined;
    list(filter: WorkspaceFilter, limit: number): WorkspaceRecord[];
  };
  readonly checkpoints: {
    get(checkpointId: string): CheckpointRecord | undefined;
    list(filter: CheckpointFilter, limit: number): CheckpointRecord[];
    getPointer(workspaceId: string): CheckpointPointer | undefined;
    getActive(workspaceId: string): CheckpointRecord | undefined;
  };
}

export interface CheckpointReader {
  getWorkspace(workspaceId: string): WorkspaceRecord | undefined;
  listWorkspaces(filter?: WorkspaceFilter, limit?: number): readonly WorkspaceRecord[];
  getCheckpoint(checkpointId: string): CheckpointRecord | undefined;
  listCheckpoints(filter?: CheckpointFilter, limit?: number): readonly CheckpointRecord[];
  getCheckpointPointer(workspaceId: string): CheckpointPointer | undefined;
  getActiveCheckpoint(workspaceId: string): CheckpointRecord | undefined;
}

export interface CheckpointBackend extends CheckpointReadBackend {
  readonly storeRevision: number;
  now(): string;
  readonly workspaces: CheckpointReadBackend["workspaces"] & {
    findByBranchOrPath(branchRef: string, worktreePath: string): WorkspaceRecord | undefined;
    insert(record: WorkspaceRecord): void;
    updateStatus(
      workspaceId: string,
      status: WorkspaceStatus,
      blockedReason: string | undefined,
      updatedAt: string,
    ): void;
  };
  readonly checkpoints: CheckpointReadBackend["checkpoints"] & {
    nextOrdinal(workspaceId: string): number;
    insert(record: CheckpointRecord): void;
    setPointer(workspaceId: string, checkpointId: string, updatedAt: string): void;
  };
  readonly loops: {
    getLoop(loopId: string): LoopRecord | undefined;
    getRun(runId: string): RunRecord | undefined;
    getTask(taskId: string): TaskRecord | undefined;
    getAttempt(attemptId: string): AttemptRecord | undefined;
    updateTaskStatus(taskId: string, status: TaskStatus, updatedAt: string): void;
  };
  readonly leases: {
    get(leaseId: string): LeaseRecord | undefined;
    getByAttempt(attemptId: string): LeaseRecord | undefined;
  };
  emit(event: EventInput): void;
}

export interface CheckpointOperations extends CheckpointReader {
  beginWorkspaceSetup(input: BeginWorkspaceSetupInput): WorkspaceRecord;
  markWorkspaceReady(input: MarkWorkspaceReadyInput): WorkspaceRecord;
  markWorkspaceBlocked(input: MarkWorkspaceBlockedInput): WorkspaceRecord;
  commitCheckpoint(input: CommitCheckpointInput): CommitCheckpointResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertObject(
  value: unknown,
  label: string,
  allowed?: readonly string[],
): Record<string, unknown> {
  if (!isRecord(value)) throw new StorageInputError(`Invalid ${label}`);
  if (allowed !== undefined) {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) throw new StorageInputError(`Invalid ${label}`);
    }
  }
  return value;
}

function assertSafeSegment(value: unknown, label: string): asserts value is string {
  if (
    typeof value !== "string" || value === "." || value === ".." ||
    !SAFE_SEGMENT.test(value)
  ) {
    throw new StorageInputError(`Invalid ${label}`);
  }
}

function assertIdentifier(value: unknown, label: string): asserts value is string {
  assertId(value, label);
  if (value === "." || value === "..") throw new StorageInputError(`Invalid ${label}`);
}

function assertNonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new StorageInputError(`Invalid ${label}`);
  }
  return value;
}

function assertPositiveInt(value: unknown, label: string): number {
  const number = assertNonNegativeInt(value, label);
  if (number < 1) throw new StorageInputError(`Invalid ${label}`);
  return number;
}

function assertBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new StorageInputError(`Invalid ${label}`);
  return value;
}

function assertPath(value: unknown, label: string): string {
  if (
    typeof value !== "string" || value.length < 2 || value.length > 4096 ||
    !value.startsWith("/") || value === "/" || value.endsWith("/") ||
    CONTROL.test(value) || value.includes("\\")
  ) {
    throw new StorageInputError(`Invalid ${label}`);
  }
  for (const segment of value.split("/").slice(1)) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new StorageInputError(`Invalid ${label}`);
    }
  }
  return value;
}

function assertObjectId(value: unknown, label: string): string {
  if (typeof value !== "string" || !OBJECT_ID.test(value)) {
    throw new StorageInputError(`Invalid ${label}`);
  }
  return value;
}

function assertDigest(value: unknown, label: string): string {
  if (typeof value !== "string" || !DIGEST.test(value)) {
    throw new StorageInputError(`Invalid ${label}`);
  }
  return value;
}

function normalizeText(value: unknown, label: string, maxBytes: number): string {
  if (
    typeof value !== "string" || value.length === 0 || value.length > maxBytes * 2 ||
    HANDOFF_TEXT.test(value)
  ) {
    throw new StorageInputError(`Invalid ${label}`);
  }
  const redacted = redactText(value);
  if (Buffer.byteLength(redacted, "utf8") > maxBytes) {
    throw new StorageInputError(`${label} is too large`);
  }
  return redacted;
}

export function normalizePendingEffects(value: unknown): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > 64) {
    throw new StorageInputError("Invalid pending effects");
  }
  const ids: string[] = [];
  for (const item of value) {
    assertIdentifier(item, "pending effect key");
    if (!ids.includes(item)) ids.push(item);
  }
  ids.sort();
  return Object.freeze(ids);
}

/** Redacts and bounds a model-authored handoff before it is staged or stored. */
export function normalizeCheckpointHandoff(input: unknown): CheckpointHandoff | null {
  if (input === undefined || input === null) return null;
  const record = assertObject(input, "checkpoint handoff", HANDOFF_FIELDS);
  const normalized: Record<string, unknown> = {};
  const missingFields: HandoffField[] = [];
  for (const field of HANDOFF_FIELDS) {
    const value = record[field];
    if (value === undefined) {
      missingFields.push(field);
      normalized[field] = HANDOFF_ARRAYS.has(field) ? Object.freeze([]) : "";
      continue;
    }
    if (HANDOFF_ARRAYS.has(field)) {
      if (!Array.isArray(value) || value.length > MAX_HANDOFF_ITEMS) {
        throw new StorageInputError(`Invalid handoff ${field}`);
      }
      const items: string[] = [];
      for (const item of value) {
        if (typeof item !== "string" || item.length === 0 || item.length > MAX_HANDOFF_ITEM_BYTES * 2 ||
            HANDOFF_TEXT.test(item)) {
          throw new StorageInputError(`Invalid handoff ${field}`);
        }
        const redacted = redactText(item);
        if (Buffer.byteLength(redacted, "utf8") > MAX_HANDOFF_ITEM_BYTES) {
          throw new StorageInputError(`Handoff ${field} item is too large`);
        }
        items.push(redacted);
      }
      normalized[field] = Object.freeze(items);
    } else {
      if (
        typeof value !== "string" || value.length === 0 ||
        value.length > MAX_HANDOFF_TEXT_BYTES * 2 || HANDOFF_TEXT.test(value)
      ) {
        throw new StorageInputError(`Invalid handoff ${field}`);
      }
      const redacted = redactText(value);
      if (Buffer.byteLength(redacted, "utf8") > MAX_HANDOFF_TEXT_BYTES) {
        throw new StorageInputError(`Handoff ${field} is too large`);
      }
      normalized[field] = redacted;
    }
  }
  const handoff = {
    summary: normalized.summary as string,
    completed: normalized.completed as readonly string[],
    remaining: normalized.remaining as readonly string[],
    decisions: normalized.decisions as readonly string[],
    failedApproaches: normalized.failedApproaches as readonly string[],
    relevantFiles: normalized.relevantFiles as readonly string[],
    artifacts: normalized.artifacts as readonly string[],
    warnings: normalized.warnings as readonly string[],
    missingFields: Object.freeze(missingFields),
  } satisfies CheckpointHandoff;
  if (Buffer.byteLength(canonicalJson(handoff), "utf8") > MAX_HANDOFF_BYTES) {
    throw new StorageInputError("Handoff is too large");
  }
  return handoff;
}

function assertNormalizedHandoff(value: unknown): CheckpointHandoff | null {
  if (value === null) return null;
  const record = assertObject(value, "normalized handoff", [
    ...HANDOFF_FIELDS, "missingFields",
  ]);
  for (const field of HANDOFF_FIELDS) {
    const fieldValue = record[field];
    if (HANDOFF_ARRAYS.has(field)) {
      if (!Array.isArray(fieldValue) || fieldValue.length > MAX_HANDOFF_ITEMS) {
        throw new StorageInputError("Invalid stored handoff");
      }
      for (const item of fieldValue) {
        if (
          typeof item !== "string" || item.length === 0 ||
          Buffer.byteLength(item, "utf8") > MAX_HANDOFF_ITEM_BYTES
        ) {
          throw new StorageInputError("Invalid stored handoff");
        }
      }
    } else if (
      typeof fieldValue !== "string" ||
      Buffer.byteLength(fieldValue, "utf8") > MAX_HANDOFF_TEXT_BYTES
    ) {
      throw new StorageInputError("Invalid stored handoff");
    }
  }
  const missing = record.missingFields;
  if (!Array.isArray(missing) || missing.some((field) => !HANDOFF_FIELDS.includes(field as HandoffField))) {
    throw new StorageInputError("Invalid stored handoff");
  }
  const handoff = value as CheckpointHandoff;
  if (Buffer.byteLength(canonicalJson(handoff), "utf8") > MAX_HANDOFF_BYTES) {
    throw new StorageInputError("Stored handoff is too large");
  }
  return handoff;
}

function parseJson(json: string, label: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch (error) {
    throw new Error(`Stored ${label} is invalid`, { cause: error });
  }
}

function mapWorkspaceRow(row: Record<string, unknown>): WorkspaceRecord {
  const status = String(row.status);
  if (status !== "pending" && status !== "ready" && status !== "blocked") {
    throw new Error("Stored workspace status is invalid");
  }
  const blockedReason = row.blocked_reason;
  return {
    workspaceId: String(row.workspace_id),
    loopId: String(row.loop_id),
    runId: String(row.run_id),
    projectId: String(row.project_id),
    projectRoot: String(row.project_root),
    commonDir: String(row.common_dir),
    baseSha: String(row.base_sha),
    branchRef: String(row.branch_ref),
    worktreePath: String(row.worktree_path),
    status,
    ...(blockedReason === null || blockedReason === undefined
      ? {}
      : { blockedReason: String(blockedReason) }),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapCheckpointRow(row: Record<string, unknown>): CheckpointRecord {
  const kind = String(row.kind);
  if (kind !== "baseline" && kind !== "checkpoint") {
    throw new Error("Stored checkpoint kind is invalid");
  }
  const handoffJson = row.handoff_json;
  const pendingJson = row.pending_effects_json;
  let handoff: CheckpointHandoff | null = null;
  if (handoffJson !== null && handoffJson !== undefined) {
    handoff = assertNormalizedHandoff(parseJson(String(handoffJson), "checkpoint handoff"));
  }
  const parsedPending = parseJson(String(pendingJson), "checkpoint pending effects");
  if (!Array.isArray(parsedPending)) throw new Error("Stored checkpoint pending effects are invalid");
  const pendingEffects: string[] = [];
  for (const item of parsedPending) {
    if (typeof item !== "string") throw new Error("Stored checkpoint pending effects are invalid");
    pendingEffects.push(item);
  }
  return {
    checkpointId: String(row.checkpoint_id),
    workspaceId: String(row.workspace_id),
    loopId: String(row.loop_id),
    runId: String(row.run_id),
    taskId: String(row.task_id),
    attemptId: String(row.attempt_id),
    leaseId: String(row.lease_id),
    epoch: toSafeInt(row.epoch, "checkpoint epoch"),
    kind,
    ordinal: toSafeInt(row.ordinal, "checkpoint ordinal"),
    baseSha: String(row.base_sha),
    headSha: String(row.head_sha),
    manifestPath: String(row.manifest_path),
    manifestDigest: String(row.manifest_digest),
    manifestBytes: toSafeInt(row.manifest_bytes, "checkpoint manifest bytes"),
    requestDigest: assertDigest(row.request_digest, "checkpoint request digest"),
    handoff,
    pendingEffects: Object.freeze(pendingEffects),
    unsafeRestore: toSafeInt(row.unsafe_restore, "checkpoint unsafe restore flag") === 1,
    createdAt: String(row.created_at),
  };
}

function mapPointerRow(row: Record<string, unknown>): CheckpointPointer {
  return {
    workspaceId: String(row.workspace_id),
    checkpointId: String(row.checkpoint_id),
    updatedAt: String(row.updated_at),
  };
}

export function insertWorkspaceRow(db: DatabaseSync, record: WorkspaceRecord): void {
  db.prepare(`
    INSERT INTO workspaces (
      workspace_id, loop_id, run_id, project_id, project_root, common_dir,
      base_sha, branch_ref, worktree_path, status, blocked_reason,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.workspaceId,
    record.loopId,
    record.runId,
    record.projectId,
    record.projectRoot,
    record.commonDir,
    record.baseSha,
    record.branchRef,
    record.worktreePath,
    record.status,
    record.blockedReason ?? null,
    record.createdAt,
    record.updatedAt,
  );
}

export function updateWorkspaceStatusRow(
  db: DatabaseSync,
  workspaceId: string,
  status: WorkspaceStatus,
  blockedReason: string | undefined,
  updatedAt: string,
): void {
  const result = db.prepare(`
    UPDATE workspaces
    SET status = ?, blocked_reason = ?, updated_at = ?
    WHERE workspace_id = ?
  `).run(status, blockedReason ?? null, updatedAt, workspaceId);
  if (Number(result.changes) !== 1) throw new Error("Workspace update did not match one row");
}

export function selectWorkspaceRow(
  db: DatabaseSync,
  workspaceId: string,
): WorkspaceRecord | undefined {
  assertSafeSegment(workspaceId, "workspace id");
  const row = db.prepare("SELECT * FROM workspaces WHERE workspace_id = ?").get(workspaceId);
  return row === undefined ? undefined : mapWorkspaceRow(row);
}

export function selectWorkspaceByBranchOrPath(
  db: DatabaseSync,
  branchRef: string,
  worktreePath: string,
): WorkspaceRecord | undefined {
  const row = db.prepare(`
    SELECT * FROM workspaces WHERE branch_ref = ? OR worktree_path = ? LIMIT 1
  `).get(branchRef, worktreePath);
  return row === undefined ? undefined : mapWorkspaceRow(row);
}

export function listWorkspaceRows(
  db: DatabaseSync,
  filter: WorkspaceFilter,
  limit: number,
): WorkspaceRecord[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.loopId !== undefined) {
    assertSafeSegment(filter.loopId, "loop id");
    clauses.push("loop_id = ?");
    params.push(filter.loopId);
  }
  if (filter.runId !== undefined) {
    assertIdentifier(filter.runId, "run id");
    clauses.push("run_id = ?");
    params.push(filter.runId);
  }
  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
  const rows = db.prepare(`
    SELECT * FROM workspaces ${where} ORDER BY created_at ASC, workspace_id ASC LIMIT ?
  `).all(...params, limit);
  return rows.map(mapWorkspaceRow);
}

export function insertCheckpointRow(db: DatabaseSync, record: CheckpointRecord): void {
  db.prepare(`
    INSERT INTO checkpoints (
      checkpoint_id, workspace_id, loop_id, run_id, task_id, attempt_id, lease_id,
      epoch, kind, ordinal, base_sha, head_sha, manifest_path, manifest_digest,
      manifest_bytes, request_digest, handoff_json, pending_effects_json,
      unsafe_restore, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.checkpointId,
    record.workspaceId,
    record.loopId,
    record.runId,
    record.taskId,
    record.attemptId,
    record.leaseId,
    record.epoch,
    record.kind,
    record.ordinal,
    record.baseSha,
    record.headSha,
    record.manifestPath,
    record.manifestDigest,
    record.manifestBytes,
    record.requestDigest,
    record.handoff === null ? null : canonicalJson(record.handoff),
    canonicalJson(record.pendingEffects),
    record.unsafeRestore ? 1 : 0,
    record.createdAt,
  );
}

export function selectCheckpointRow(
  db: DatabaseSync,
  checkpointId: string,
): CheckpointRecord | undefined {
  assertSafeSegment(checkpointId, "checkpoint id");
  const row = db.prepare("SELECT * FROM checkpoints WHERE checkpoint_id = ?").get(checkpointId);
  return row === undefined ? undefined : mapCheckpointRow(row);
}

export function listCheckpointRows(
  db: DatabaseSync,
  filter: CheckpointFilter,
  limit: number,
): CheckpointRecord[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.workspaceId !== undefined) {
    assertSafeSegment(filter.workspaceId, "workspace id");
    clauses.push("workspace_id = ?");
    params.push(filter.workspaceId);
  }
  if (filter.loopId !== undefined) {
    assertSafeSegment(filter.loopId, "loop id");
    clauses.push("loop_id = ?");
    params.push(filter.loopId);
  }
  if (filter.attemptId !== undefined) {
    assertIdentifier(filter.attemptId, "attempt id");
    clauses.push("attempt_id = ?");
    params.push(filter.attemptId);
  }
  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
  const rows = db.prepare(`
    SELECT * FROM checkpoints ${where}
    ORDER BY created_at ASC, checkpoint_id ASC LIMIT ?
  `).all(...params, limit);
  return rows.map(mapCheckpointRow);
}

export function nextCheckpointOrdinalRow(db: DatabaseSync, workspaceId: string): number {
  assertSafeSegment(workspaceId, "workspace id");
  const row = db.prepare(`
    SELECT COALESCE(MAX(ordinal), 0) AS ordinal FROM checkpoints WHERE workspace_id = ?
  `).get(workspaceId);
  return toSafeInt(row?.ordinal ?? 0, "checkpoint ordinal") + 1;
}

export function selectCheckpointPointerRow(
  db: DatabaseSync,
  workspaceId: string,
): CheckpointPointer | undefined {
  assertSafeSegment(workspaceId, "workspace id");
  const row = db.prepare(`
    SELECT workspace_id, checkpoint_id, updated_at
    FROM checkpoint_pointers WHERE workspace_id = ?
  `).get(workspaceId);
  return row === undefined ? undefined : mapPointerRow(row);
}

export function upsertCheckpointPointerRow(
  db: DatabaseSync,
  workspaceId: string,
  checkpointId: string,
  updatedAt: string,
): void {
  db.prepare(`
    INSERT INTO checkpoint_pointers (workspace_id, checkpoint_id, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(workspace_id) DO UPDATE SET
      checkpoint_id = excluded.checkpoint_id,
      updated_at = excluded.updated_at
  `).run(workspaceId, checkpointId, updatedAt);
}

export function selectActiveCheckpointRow(
  db: DatabaseSync,
  workspaceId: string,
): CheckpointRecord | undefined {
  assertSafeSegment(workspaceId, "workspace id");
  const row = db.prepare(`
    SELECT c.* FROM checkpoint_pointers p
    JOIN checkpoints c ON c.checkpoint_id = p.checkpoint_id
    WHERE p.workspace_id = ?
  `).get(workspaceId);
  return row === undefined ? undefined : mapCheckpointRow(row);
}

function readLimit(limit: unknown): number {
  if (limit === undefined) return DEFAULT_WORKSPACE_READ_LIMIT;
  if (
    typeof limit !== "number" || !Number.isSafeInteger(limit) ||
    limit < 1 || limit > MAX_WORKSPACE_READ_LIMIT
  ) {
    throw new StorageInputError("Invalid read limit");
  }
  return limit;
}

function readWorkspaceFilter(value: unknown): WorkspaceFilter {
  if (value === undefined) return {};
  const record = assertObject(value, "workspace filter", ["loopId", "runId"]);
  if (record.loopId !== undefined) assertSafeSegment(record.loopId, "loop id");
  if (record.runId !== undefined) assertIdentifier(record.runId, "run id");
  return record as WorkspaceFilter;
}

function readCheckpointFilter(value: unknown): CheckpointFilter {
  if (value === undefined) return {};
  const record = assertObject(value, "checkpoint filter", [
    "workspaceId", "loopId", "attemptId",
  ]);
  if (record.workspaceId !== undefined) assertSafeSegment(record.workspaceId, "workspace id");
  if (record.loopId !== undefined) assertSafeSegment(record.loopId, "loop id");
  if (record.attemptId !== undefined) assertIdentifier(record.attemptId, "attempt id");
  return record as CheckpointFilter;
}

export function createCheckpointReader(backend: CheckpointReadBackend): CheckpointReader {
  return {
    getWorkspace(workspaceId) {
      assertSafeSegment(workspaceId, "workspace id");
      return backend.workspaces.get(workspaceId);
    },
    listWorkspaces(filter, limit) {
      return backend.workspaces.list(readWorkspaceFilter(filter), readLimit(limit));
    },
    getCheckpoint(checkpointId) {
      assertSafeSegment(checkpointId, "checkpoint id");
      return backend.checkpoints.get(checkpointId);
    },
    listCheckpoints(filter, limit) {
      return backend.checkpoints.list(readCheckpointFilter(filter), readLimit(limit));
    },
    getCheckpointPointer(workspaceId) {
      assertSafeSegment(workspaceId, "workspace id");
      return backend.checkpoints.getPointer(workspaceId);
    },
    getActiveCheckpoint(workspaceId) {
      assertSafeSegment(workspaceId, "workspace id");
      return backend.checkpoints.getActive(workspaceId);
    },
  };
}

const TASK_STATUSES = new Set<TaskStatus>([
  "pending", "ready", "running", "verifying", "verified",
  "blocked", "skipped", "superseded",
]);
const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  pending: ["pending", "ready", "blocked"],
  ready: ["ready", "running", "blocked", "skipped"],
  running: ["running", "verifying", "blocked", "ready"],
  verifying: ["verifying", "verified", "running", "blocked"],
  verified: ["verified"],
  blocked: ["blocked", "ready", "skipped"],
  skipped: ["skipped"],
  superseded: ["superseded"],
};

function validateWorkspaceSetupInput(input: unknown): BeginWorkspaceSetupInput {
  const record = assertObject(input, "workspace setup input", [
    "workspaceId", "loopId", "runId", "projectId", "projectRoot",
    "commonDir", "baseSha", "branchRef", "worktreePath",
  ]);
  for (const key of [
    "workspaceId", "loopId", "runId", "projectId", "projectRoot",
    "commonDir", "baseSha", "branchRef", "worktreePath",
  ]) {
    if (!Object.hasOwn(record, key)) throw new StorageInputError(`Missing ${key}`);
  }
  assertSafeSegment(record.workspaceId, "workspace id");
  assertSafeSegment(record.loopId, "loop id");
  assertIdentifier(record.runId, "run id");
  assertIdentifier(record.projectId, "project id");
  const projectRoot = assertPath(record.projectRoot, "project root");
  const commonDir = assertPath(record.commonDir, "git common directory");
  const baseSha = assertObjectId(record.baseSha, "base commit");
  if (
    typeof record.branchRef !== "string" || !BRANCH_REF.test(record.branchRef) ||
    record.branchRef !== `refs/heads/looper/${record.workspaceId}`
  ) {
    throw new StorageInputError("Invalid branch reference");
  }
  const worktreePath = assertPath(record.worktreePath, "worktree path");
  return {
    workspaceId: record.workspaceId as string,
    loopId: record.loopId as string,
    runId: record.runId as string,
    projectId: record.projectId as string,
    projectRoot,
    commonDir,
    baseSha,
    branchRef: record.branchRef,
    worktreePath,
  };
}

function beginWorkspaceSetup(
  backend: CheckpointBackend,
  input: BeginWorkspaceSetupInput,
): WorkspaceRecord {
  const validated = validateWorkspaceSetupInput(input);
  const loop = backend.loops.getLoop(validated.loopId);
  if (loop === undefined) throw new StorageInputError("Loop was not found");
  const run = backend.loops.getRun(validated.runId);
  if (run === undefined || run.loopId !== loop.loopId) {
    throw new StorageInputError("Run was not found for the loop");
  }
  if (
    loop.projectId !== validated.projectId || loop.projectRoot !== validated.projectRoot ||
    run.baseSha !== validated.baseSha
  ) {
    throw new StorageInputError("Workspace does not match the confirmed loop");
  }
  if (backend.workspaces.get(validated.workspaceId) !== undefined) {
    throw new StorageInputError("Workspace already exists");
  }
  if (backend.workspaces.findByBranchOrPath(validated.branchRef, validated.worktreePath) !== undefined) {
    throw new StorageInputError("Workspace branch or path already exists");
  }
  const timestamp = backend.now();
  const record: WorkspaceRecord = {
    ...validated,
    status: "pending",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  backend.workspaces.insert(record);
  backend.emit({
    type: "workspace.setupPending",
    correlationId: record.workspaceId,
    causationId: record.loopId,
    data: {
      workspaceId: record.workspaceId,
      loopId: record.loopId,
      runId: record.runId,
      projectId: record.projectId,
      baseSha: record.baseSha,
      branchRef: record.branchRef,
    },
  });
  return record;
}

function markWorkspaceReady(
  backend: CheckpointBackend,
  input: MarkWorkspaceReadyInput,
): WorkspaceRecord {
  const record = assertObject(input, "workspace ready input", ["workspaceId"]);
  if (!Object.hasOwn(record, "workspaceId")) throw new StorageInputError("Missing workspaceId");
  assertSafeSegment(record.workspaceId, "workspace id");
  const workspace = backend.workspaces.get(record.workspaceId);
  if (workspace === undefined) throw new StorageInputError("Workspace was not found");
  if (workspace.status === "ready") return workspace;
  if (workspace.status === "blocked") throw new StorageInputError("Workspace is blocked");
  const timestamp = backend.now();
  backend.workspaces.updateStatus(workspace.workspaceId, "ready", undefined, timestamp);
  const updated: WorkspaceRecord = {
    workspaceId: workspace.workspaceId,
    loopId: workspace.loopId,
    runId: workspace.runId,
    projectId: workspace.projectId,
    projectRoot: workspace.projectRoot,
    commonDir: workspace.commonDir,
    baseSha: workspace.baseSha,
    branchRef: workspace.branchRef,
    worktreePath: workspace.worktreePath,
    status: "ready",
    createdAt: workspace.createdAt,
    updatedAt: timestamp,
  };
  backend.emit({
    type: "workspace.ready",
    correlationId: updated.workspaceId,
    causationId: updated.loopId,
    data: {
      workspaceId: updated.workspaceId,
      loopId: updated.loopId,
      runId: updated.runId,
      baseSha: updated.baseSha,
      branchRef: updated.branchRef,
    },
  });
  return updated;
}

function markWorkspaceBlocked(
  backend: CheckpointBackend,
  input: MarkWorkspaceBlockedInput,
): WorkspaceRecord {
  const record = assertObject(input, "workspace blocked input", ["workspaceId", "reason"]);
  if (!Object.hasOwn(record, "workspaceId") || !Object.hasOwn(record, "reason")) {
    throw new StorageInputError("Missing workspace block fields");
  }
  assertSafeSegment(record.workspaceId, "workspace id");
  if (
    typeof record.reason !== "string" || record.reason.length < 1 ||
    record.reason.length > 1024 || CONTROL.test(record.reason)
  ) {
    throw new StorageInputError("Invalid workspace block reason");
  }
  const reason = redactText(record.reason);
  const workspace = backend.workspaces.get(record.workspaceId);
  if (workspace === undefined) throw new StorageInputError("Workspace was not found");
  if (workspace.status === "blocked") {
    if (workspace.blockedReason === reason) return workspace;
    throw new StorageInputError("Workspace is already blocked");
  }
  const timestamp = backend.now();
  backend.workspaces.updateStatus(workspace.workspaceId, "blocked", reason, timestamp);
  const updated: WorkspaceRecord = {
    workspaceId: workspace.workspaceId,
    loopId: workspace.loopId,
    runId: workspace.runId,
    projectId: workspace.projectId,
    projectRoot: workspace.projectRoot,
    commonDir: workspace.commonDir,
    baseSha: workspace.baseSha,
    branchRef: workspace.branchRef,
    worktreePath: workspace.worktreePath,
    status: "blocked",
    blockedReason: reason,
    createdAt: workspace.createdAt,
    updatedAt: timestamp,
  };
  backend.emit({
    type: "workspace.blocked",
    correlationId: updated.workspaceId,
    causationId: updated.loopId,
    data: {
      workspaceId: updated.workspaceId,
      loopId: updated.loopId,
      reason,
    },
  });
  return updated;
}

interface CheckpointAuthority {
  readonly workspace: WorkspaceRecord;
  readonly loop: LoopRecord;
  readonly task: TaskRecord;
  readonly attempt: AttemptRecord;
  readonly lease: LeaseRecord;
}

function checkpointAuthority(
  backend: CheckpointBackend,
  input: {
    readonly workspaceId: string;
    readonly attemptId: string;
    readonly leaseId: string;
    readonly epoch: number;
    readonly expectedRevision?: number;
  },
): CheckpointAuthority {
  const workspace = backend.workspaces.get(input.workspaceId);
  if (workspace === undefined) throw new StorageInputError("Workspace was not found");
  if (workspace.status !== "ready") throw new StorageInputError("Workspace is not ready");
  const loop = backend.loops.getLoop(workspace.loopId);
  if (loop === undefined) throw new StorageInputError("Loop was not found");
  const attempt = backend.loops.getAttempt(input.attemptId);
  if (
    attempt === undefined || attempt.loopId !== workspace.loopId ||
    attempt.runId !== workspace.runId
  ) {
    throw new StorageInputError("Attempt does not belong to the workspace");
  }
  const task = backend.loops.getTask(attempt.taskId);
  if (task === undefined || task.loopId !== workspace.loopId) {
    throw new StorageInputError("Task does not belong to the workspace");
  }
  const lease = backend.leases.get(input.leaseId);
  if (
    lease === undefined || lease.attemptId !== attempt.attemptId ||
    lease.loopId !== workspace.loopId || lease.taskId !== task.taskId ||
    lease.status !== "active"
  ) {
    throw new StorageInputError("Checkpoint authority is stale or missing");
  }
  if (
    attempt.leaseId !== lease.leaseId || lease.epoch !== input.epoch ||
    attempt.epoch !== input.epoch || loop.epoch !== input.epoch
  ) {
    throw new StorageInputError("Checkpoint epoch is stale");
  }
  if (
    input.expectedRevision !== undefined && input.expectedRevision !== loop.revision
  ) {
    throw new StorageInputError("Checkpoint revision is stale");
  }
  return { workspace, loop, task, attempt, lease };
}

function validateCommitCheckpointInput(input: unknown): CommitCheckpointInput {
  const record = assertObject(input, "commit checkpoint input", [
    "checkpointId", "workspaceId", "attemptId", "leaseId", "epoch",
    "expectedRevision", "kind", "baseSha", "headSha", "manifestPath",
    "manifestDigest", "manifestBytes", "requestDigest", "handoff",
    "pendingEffects", "unsafeRestore", "usage", "taskStatus",
  ]);
  const required = [
    "checkpointId", "workspaceId", "attemptId", "leaseId", "epoch", "kind",
    "baseSha", "headSha", "manifestPath", "manifestDigest", "manifestBytes",
    "requestDigest", "handoff", "pendingEffects", "unsafeRestore",
  ];
  for (const key of required) {
    if (!Object.hasOwn(record, key)) throw new StorageInputError(`Missing ${key}`);
  }
  assertSafeSegment(record.checkpointId, "checkpoint id");
  assertSafeSegment(record.workspaceId, "workspace id");
  assertIdentifier(record.attemptId, "attempt id");
  assertIdentifier(record.leaseId, "lease id");
  const epoch = assertPositiveInt(record.epoch, "checkpoint epoch");
  const expectedRevision = record.expectedRevision === undefined
    ? undefined
    : assertNonNegativeInt(record.expectedRevision, "expected revision");
  if (record.kind !== "baseline" && record.kind !== "checkpoint") {
    throw new StorageInputError("Invalid checkpoint kind");
  }
  const baseSha = assertObjectId(record.baseSha, "checkpoint base commit");
  const headSha = assertObjectId(record.headSha, "checkpoint head commit");
  const manifestDigest = assertDigest(record.manifestDigest, "manifest digest");
  const requestDigest = assertDigest(record.requestDigest, "checkpoint request digest");
  const manifestBytes = assertPositiveInt(record.manifestBytes, "manifest bytes");
  if (manifestBytes > MAX_MANIFEST_BYTES) throw new StorageInputError("Manifest is too large");
  if (
    typeof record.manifestPath !== "string" ||
    !/^runs\/[A-Za-z0-9][A-Za-z0-9._:-]{0,95}\/checkpoints\/manifests\/[A-Za-z0-9][A-Za-z0-9._:-]{0,95}\.json$/.test(
      record.manifestPath,
    )
  ) {
    throw new StorageInputError("Invalid manifest path");
  }
  const handoff = assertNormalizedHandoff(record.handoff);
  const pendingEffects = normalizePendingEffects(record.pendingEffects);
  const unsafeRestore = assertBoolean(record.unsafeRestore, "unsafe restore flag");
  let usage: readonly SettleUsageInput[] | undefined;
  if (record.usage !== undefined) {
    if (!Array.isArray(record.usage) || record.usage.length > 32) {
      throw new StorageInputError("Invalid checkpoint usage reconciliation");
    }
    usage = record.usage.map((entry) => {
      const item = assertObject(entry, "usage settlement", [
        "loopId", "attemptId", "providerAttemptId", "epoch", "usage",
        "certainty", "final", "decision",
      ]);
      assertSafeSegment(item.loopId, "loop id");
      assertIdentifier(item.attemptId, "attempt id");
      assertIdentifier(item.providerAttemptId, "provider attempt id");
      assertNonNegativeInt(item.epoch, "usage epoch");
      return item as unknown as SettleUsageInput;
    });
  }
  let taskStatus: TaskStatus | undefined;
  if (record.taskStatus !== undefined) {
    if (typeof record.taskStatus !== "string" || !TASK_STATUSES.has(record.taskStatus as TaskStatus)) {
      throw new StorageInputError("Invalid task status");
    }
    taskStatus = record.taskStatus as TaskStatus;
  }
  return {
    checkpointId: record.checkpointId as string,
    workspaceId: record.workspaceId as string,
    attemptId: record.attemptId as string,
    leaseId: record.leaseId as string,
    epoch,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    kind: record.kind,
    baseSha,
    headSha,
    manifestPath: record.manifestPath as string,
    manifestDigest,
    manifestBytes,
    requestDigest,
    handoff,
    pendingEffects,
    unsafeRestore,
    ...(usage === undefined ? {} : { usage }),
    ...(taskStatus === undefined ? {} : { taskStatus }),
  };
}

function commitCheckpoint(
  backend: CheckpointBackend,
  settleUsage: ((input: SettleUsageInput) => SettleUsageResult) | undefined,
  input: CommitCheckpointInput,
): CommitCheckpointResult {
  const validated = validateCommitCheckpointInput(input);
  const authority = checkpointAuthority(backend, validated);
  const { workspace, loop, task, attempt, lease } = authority;
  if (validated.baseSha !== workspace.baseSha) {
    throw new StorageInputError("Checkpoint base does not match the workspace");
  }
  if (
    validated.manifestPath !==
      `runs/${workspace.loopId}/checkpoints/manifests/${validated.checkpointId}.json`
  ) {
    throw new StorageInputError("Manifest path does not match the workspace");
  }
  if (backend.checkpoints.get(validated.checkpointId) !== undefined) {
    throw new StorageInputError("Checkpoint already exists");
  }
  if (validated.usage !== undefined && validated.usage.length > 0) {
    if (settleUsage === undefined) throw new StorageInputError("Usage settlement is unavailable");
    for (const usage of validated.usage) {
      if (
        usage.loopId !== loop.loopId || usage.attemptId !== attempt.attemptId ||
        usage.epoch !== validated.epoch
      ) {
        throw new StorageInputError("Usage does not match checkpoint authority");
      }
    }
  }
  if (validated.taskStatus !== undefined) {
    if (!TASK_TRANSITIONS[task.status].includes(validated.taskStatus)) {
      throw new StorageInputError("Invalid task transition");
    }
  }
  const timestamp = backend.now();
  const ordinal = backend.checkpoints.nextOrdinal(workspace.workspaceId);
  const checkpoint: CheckpointRecord = {
    checkpointId: validated.checkpointId,
    workspaceId: workspace.workspaceId,
    loopId: workspace.loopId,
    runId: workspace.runId,
    taskId: task.taskId,
    attemptId: validated.attemptId,
    leaseId: lease.leaseId,
    epoch: validated.epoch,
    kind: validated.kind,
    ordinal,
    baseSha: validated.baseSha,
    headSha: validated.headSha,
    manifestPath: validated.manifestPath,
    manifestDigest: validated.manifestDigest,
    manifestBytes: validated.manifestBytes,
    requestDigest: validated.requestDigest,
    handoff: validated.handoff,
    pendingEffects: validated.pendingEffects,
    unsafeRestore: validated.unsafeRestore,
    createdAt: timestamp,
  };
  backend.checkpoints.insert(checkpoint);
  backend.checkpoints.setPointer(workspace.workspaceId, checkpoint.checkpointId, timestamp);
  const pointer: CheckpointPointer = {
    workspaceId: workspace.workspaceId,
    checkpointId: checkpoint.checkpointId,
    updatedAt: timestamp,
  };
  if (validated.usage !== undefined) {
    for (const usage of validated.usage) {
      const settled = settleUsage!(usage);
      if (!settled.accepted) {
        throw new StorageInputError("Usage reconciliation was rejected");
      }
    }
  }
  if (validated.taskStatus !== undefined && validated.taskStatus !== task.status) {
    backend.loops.updateTaskStatus(task.taskId, validated.taskStatus, timestamp);
    backend.emit({
      type: "task.statusChanged",
      correlationId: task.taskId,
      causationId: checkpoint.checkpointId,
      data: {
        loopId: workspace.loopId,
        runId: workspace.runId,
        taskId: task.taskId,
        previous: task.status,
        status: validated.taskStatus,
      },
    });
  }
  backend.emit({
    type: "checkpoint.committed",
    correlationId: checkpoint.checkpointId,
    causationId: workspace.workspaceId,
    data: {
      checkpointId: checkpoint.checkpointId,
      workspaceId: workspace.workspaceId,
      loopId: workspace.loopId,
      runId: workspace.runId,
      taskId: checkpoint.taskId,
      attemptId: checkpoint.attemptId,
      leaseId: checkpoint.leaseId,
      epoch: checkpoint.epoch,
      kind: checkpoint.kind,
      ordinal: checkpoint.ordinal,
      baseSha: checkpoint.baseSha,
      headSha: checkpoint.headSha,
      manifestDigest: checkpoint.manifestDigest,
      manifestBytes: checkpoint.manifestBytes,
      pendingEffects: [...checkpoint.pendingEffects],
      unsafeRestore: checkpoint.unsafeRestore,
    },
  });
  return { checkpoint, pointer };
}

/** Builds typed, transaction-scoped workspace and checkpoint operations. */
export function createCheckpointOperations(
  backend: CheckpointBackend,
  settleUsage?: (input: SettleUsageInput) => SettleUsageResult,
): CheckpointOperations {
  const reader = createCheckpointReader(backend);
  return {
    ...reader,
    beginWorkspaceSetup(input) {
      return beginWorkspaceSetup(backend, input);
    },
    markWorkspaceReady(input) {
      return markWorkspaceReady(backend, input);
    },
    markWorkspaceBlocked(input) {
      return markWorkspaceBlocked(backend, input);
    },
    commitCheckpoint(input) {
      return commitCheckpoint(backend, settleUsage, input);
    },
  };
}
