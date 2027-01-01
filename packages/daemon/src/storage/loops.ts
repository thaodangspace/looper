import type { DatabaseSync } from "node:sqlite";
import {
  normalizeAdmissionCaps,
  type AdmissionCaps,
  type AttemptLimits,
  type GoalContract,
  type GoalDesiredState,
  type GoalObservedState,
} from "@looper/core";
import { assertId, canonicalJson, StorageInputError, toSafeInt } from "./receipts.js";

export type AttemptRole = "worker" | "reviewer";
export type TaskStatus =
  | "pending" | "ready" | "running" | "verifying"
  | "verified" | "blocked" | "skipped" | "superseded";
export type AttemptStatus =
  | "reserved" | "running" | "checkpointing" | "finished"
  | "interrupted" | "reconciling" | "recovered" | "blocked" | "cancelled";

export interface LoopRecord {
  readonly loopId: string;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly mode: "goal";
  readonly desired: GoalDesiredState;
  readonly observed: GoalObservedState;
  readonly revision: number;
  readonly contractRevision: number;
  readonly contentDigest: string;
  readonly epoch: number;
  readonly caps: AdmissionCaps;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ContractRecord {
  readonly loopId: string;
  readonly revision: number;
  readonly contentDigest: string;
  readonly contract: GoalContract;
  readonly actor: "user";
  readonly createdAt: string;
}

export interface RunProfileSnapshot {
  readonly provider: string;
  readonly model: string;
  readonly limits: AttemptLimits;
}

export interface RunRecord {
  readonly runId: string;
  readonly loopId: string;
  readonly contractRevision: number;
  readonly contentDigest: string;
  readonly actor: "user";
  readonly baseRevision: number;
  readonly baseSha: string;
  readonly profile: RunProfileSnapshot;
  readonly status:
    | "queued" | "running" | "verifying" | "succeeded"
    | "blocked" | "failed" | "cancelled";
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TaskRecord {
  readonly taskId: string;
  readonly loopId: string;
  readonly runId: string;
  readonly ordinal: number;
  readonly kind: "goal";
  readonly status: TaskStatus;
  readonly required: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AttemptRecord {
  readonly attemptId: string;
  readonly loopId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly ordinal: number;
  readonly role: AttemptRole;
  readonly status: AttemptStatus;
  readonly epoch: number;
  readonly provider: string;
  readonly model: string;
  readonly leaseId: string;
  readonly reservationId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AttemptFilter {
  readonly loopId?: string;
  readonly taskId?: string;
}

const TASK_STATUSES = new Set<TaskStatus>([
  "pending", "ready", "running", "verifying", "verified", "blocked", "skipped", "superseded",
]);
const ATTEMPT_ROLES = new Set<AttemptRole>(["worker", "reviewer"]);
const ATTEMPT_STATUSES = new Set<AttemptStatus>([
  "reserved", "running", "checkpointing", "finished", "interrupted",
  "reconciling", "recovered", "blocked", "cancelled",
]);

function parseJson(json: string, label: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch (error) {
    throw new Error(`Stored ${label} is invalid`, { cause: error });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCaps(json: string): AdmissionCaps {
  const parsed = parseJson(json, "loop caps");
  try {
    return normalizeAdmissionCaps(parsed);
  } catch (error) {
    throw new Error("Stored loop caps are invalid", { cause: error });
  }
}

function parseProfile(json: string): RunProfileSnapshot {
  const parsed = parseJson(json, "run profile");
  if (!isRecord(parsed)) throw new Error("Stored run profile is invalid");
  const limits = parsed.limits;
  if (
    typeof parsed.provider !== "string" ||
    typeof parsed.model !== "string" ||
    !isRecord(limits)
  ) {
    throw new Error("Stored run profile is invalid");
  }
  const readLimit = (key: keyof AttemptLimits): number => {
    const value = limits[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      throw new Error("Stored run profile limits are invalid");
    }
    return value;
  };
  return {
    provider: parsed.provider,
    model: parsed.model,
    limits: {
      maxAttempts: readLimit("maxAttempts"),
      maxIterations: readLimit("maxIterations"),
      maxToolCalls: readLimit("maxToolCalls"),
      maxDurationMs: readLimit("maxDurationMs"),
      maxCostMicros: readLimit("maxCostMicros"),
    },
  };
}

function parseContract(json: string, revision: number, digest: string): GoalContract {
  const parsed = parseJson(json, "goal contract");
  if (
    !isRecord(parsed) ||
    parsed.revision !== revision ||
    parsed.contentDigest !== digest
  ) {
    throw new Error("Stored goal contract does not match its row");
  }
  return parsed as unknown as GoalContract;
}

function mapLoopRow(row: Record<string, unknown>): LoopRecord {
  const desired = String(row.desired_state) as GoalDesiredState;
  const observed = String(row.observed_state) as GoalObservedState;
  return {
    loopId: String(row.loop_id),
    projectId: String(row.project_id),
    projectRoot: String(row.project_root),
    mode: "goal",
    desired,
    observed,
    revision: toSafeInt(row.revision, "loop revision"),
    contractRevision: toSafeInt(row.contract_revision, "contract revision"),
    contentDigest: String(row.content_digest),
    epoch: toSafeInt(row.epoch, "loop epoch"),
    caps: parseCaps(String(row.caps_json)),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapContractRow(row: Record<string, unknown>): ContractRecord {
  const revision = toSafeInt(row.revision, "contract revision");
  const contentDigest = String(row.content_digest);
  return {
    loopId: String(row.loop_id),
    revision,
    contentDigest,
    contract: parseContract(String(row.contract_json), revision, contentDigest),
    actor: "user",
    createdAt: String(row.created_at),
  };
}

function mapRunRow(row: Record<string, unknown>): RunRecord {
  return {
    runId: String(row.run_id),
    loopId: String(row.loop_id),
    contractRevision: toSafeInt(row.contract_revision, "run contract revision"),
    contentDigest: String(row.content_digest),
    actor: "user",
    baseRevision: toSafeInt(row.base_revision, "run base revision"),
    baseSha: String(row.base_sha),
    profile: parseProfile(String(row.profile_json)),
    status: String(row.status) as RunRecord["status"],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapTaskRow(row: Record<string, unknown>): TaskRecord {
  const status = String(row.status) as TaskStatus;
  if (!TASK_STATUSES.has(status)) throw new Error("Stored task status is invalid");
  return {
    taskId: String(row.task_id),
    loopId: String(row.loop_id),
    runId: String(row.run_id),
    ordinal: toSafeInt(row.ordinal, "task ordinal"),
    kind: "goal",
    status,
    required: toSafeInt(row.required, "task required flag") === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapAttemptRow(row: Record<string, unknown>): AttemptRecord {
  const role = String(row.role) as AttemptRole;
  const status = String(row.status) as AttemptStatus;
  if (!ATTEMPT_ROLES.has(role)) throw new Error("Stored attempt role is invalid");
  if (!ATTEMPT_STATUSES.has(status)) throw new Error("Stored attempt status is invalid");
  return {
    attemptId: String(row.attempt_id),
    loopId: String(row.loop_id),
    runId: String(row.run_id),
    taskId: String(row.task_id),
    ordinal: toSafeInt(row.ordinal, "attempt ordinal"),
    role,
    status,
    epoch: toSafeInt(row.epoch, "attempt epoch"),
    provider: String(row.provider),
    model: String(row.model),
    leaseId: String(row.lease_id),
    reservationId: String(row.reservation_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function insertLoop(db: DatabaseSync, record: LoopRecord): void {
  db.prepare(`
    INSERT INTO loops (
      loop_id, project_id, project_root, mode, desired_state, observed_state,
      revision, contract_revision, content_digest, epoch, caps_json,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.loopId,
    record.projectId,
    record.projectRoot,
    record.mode,
    record.desired,
    record.observed,
    record.revision,
    record.contractRevision,
    record.contentDigest,
    record.epoch,
    canonicalJson(record.caps),
    record.createdAt,
    record.updatedAt,
  );
}

export function updateLoopRow(db: DatabaseSync, record: LoopRecord): void {
  const result = db.prepare(`
    UPDATE loops
    SET desired_state = ?, observed_state = ?, revision = ?, epoch = ?, updated_at = ?
    WHERE loop_id = ?
  `).run(
    record.desired,
    record.observed,
    record.revision,
    record.epoch,
    record.updatedAt,
    record.loopId,
  );
  if (Number(result.changes) !== 1) throw new Error("Loop update did not match one row");
}

export function selectLoop(db: DatabaseSync, loopId: string): LoopRecord | undefined {
  assertId(loopId, "loop id");
  const row = db.prepare("SELECT * FROM loops WHERE loop_id = ?").get(loopId);
  return row === undefined ? undefined : mapLoopRow(row);
}

export function listLoopRows(db: DatabaseSync, limit: number): LoopRecord[] {
  const rows = db.prepare(`
    SELECT * FROM loops ORDER BY created_at ASC, loop_id ASC LIMIT ?
  `).all(limit);
  return rows.map(mapLoopRow);
}

/** Keyset page over loops for full recovery without scanning the whole store. */
export function listLoopRowsAfter(
  db: DatabaseSync,
  afterLoopId: string | undefined,
  limit: number,
): LoopRecord[] {
  if (limit < 1 || limit > 200 || !Number.isSafeInteger(limit)) {
    throw new StorageInputError("Invalid loop page limit");
  }
  if (afterLoopId !== undefined) assertId(afterLoopId, "loop id cursor");
  const rows = afterLoopId === undefined
    ? db.prepare(`
        SELECT * FROM loops ORDER BY loop_id ASC LIMIT ?
      `).all(limit)
    : db.prepare(`
        SELECT * FROM loops WHERE loop_id > ? ORDER BY loop_id ASC LIMIT ?
      `).all(afterLoopId, limit);
  return rows.map(mapLoopRow);
}

export function selectLoopByContract(
  db: DatabaseSync,
  projectId: string,
  contentDigest: string,
): LoopRecord | undefined {
  assertId(projectId, "project id");
  if (typeof contentDigest !== "string" || !/^[0-9a-f]{64}$/.test(contentDigest)) {
    throw new StorageInputError("Invalid content digest");
  }
  const row = db.prepare(`
    SELECT * FROM loops
    WHERE project_id = ? AND content_digest = ?
    ORDER BY created_at ASC, loop_id ASC LIMIT 1
  `).get(projectId, contentDigest);
  return row === undefined ? undefined : mapLoopRow(row);
}

/** Bounded list page ordered newest first for explicit wire truncation. */
export function listLoopRowsForWire(
  db: DatabaseSync,
  projectId: string | undefined,
  limit: number,
): LoopRecord[] {
  if (limit < 1 || limit > 500 || !Number.isSafeInteger(limit)) {
    throw new StorageInputError("Invalid loop list limit");
  }
  if (projectId !== undefined) assertId(projectId, "project id");
  const rows = projectId === undefined
    ? db.prepare(`
        SELECT * FROM loops ORDER BY created_at DESC, loop_id DESC LIMIT ?
      `).all(limit)
    : db.prepare(`
        SELECT * FROM loops WHERE project_id = ?
        ORDER BY created_at DESC, loop_id DESC LIMIT ?
      `).all(projectId, limit);
  return rows.map(mapLoopRow);
}

export function insertContract(db: DatabaseSync, record: ContractRecord): void {
  if (record.actor !== "user") throw new StorageInputError("Contract actor must be user");
  db.prepare(`
    INSERT INTO contracts (
      loop_id, revision, content_digest, contract_json, actor, created_at
    ) VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    record.loopId,
    record.revision,
    record.contentDigest,
    canonicalJson(record.contract),
    record.actor,
    record.createdAt,
  );
}

export function selectContract(
  db: DatabaseSync,
  loopId: string,
  revision: number,
): ContractRecord | undefined {
  assertId(loopId, "loop id");
  const row = db.prepare(`
    SELECT * FROM contracts WHERE loop_id = ? AND revision = ?
  `).get(loopId, revision);
  return row === undefined ? undefined : mapContractRow(row);
}

export function insertRun(db: DatabaseSync, record: RunRecord): void {
  if (record.actor !== "user") throw new StorageInputError("Run actor must be user");
  db.prepare(`
    INSERT INTO runs (
      run_id, loop_id, contract_revision, content_digest, actor, base_revision,
      base_sha, profile_json, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.runId,
    record.loopId,
    record.contractRevision,
    record.contentDigest,
    record.actor,
    record.baseRevision,
    record.baseSha,
    canonicalJson(record.profile),
    record.status,
    record.createdAt,
    record.updatedAt,
  );
}

export function selectRun(db: DatabaseSync, runId: string): RunRecord | undefined {
  assertId(runId, "run id");
  const row = db.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId);
  return row === undefined ? undefined : mapRunRow(row);
}

export function insertTask(db: DatabaseSync, record: TaskRecord): void {
  db.prepare(`
    INSERT INTO tasks (
      task_id, loop_id, run_id, ordinal, kind, status, required, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.taskId,
    record.loopId,
    record.runId,
    record.ordinal,
    record.kind,
    record.status,
    record.required ? 1 : 0,
    record.createdAt,
    record.updatedAt,
  );
}

export function selectTask(db: DatabaseSync, taskId: string): TaskRecord | undefined {
  assertId(taskId, "task id");
  const row = db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId);
  return row === undefined ? undefined : mapTaskRow(row);
}

export function selectTaskForLoop(
  db: DatabaseSync,
  loopId: string,
): TaskRecord | undefined {
  assertId(loopId, "loop id");
  const row = db.prepare(`
    SELECT * FROM tasks WHERE loop_id = ? ORDER BY ordinal ASC, task_id ASC LIMIT 1
  `).get(loopId);
  return row === undefined ? undefined : mapTaskRow(row);
}

export function updateTaskStatus(
  db: DatabaseSync,
  taskId: string,
  status: TaskStatus,
  updatedAt: string,
): void {
  if (!TASK_STATUSES.has(status)) throw new StorageInputError("Invalid task status");
  const result = db.prepare(`
    UPDATE tasks SET status = ?, updated_at = ? WHERE task_id = ?
  `).run(status, updatedAt, taskId);
  if (Number(result.changes) !== 1) throw new Error("Task update did not match one row");
}

const RUN_STATUSES = new Set<RunRecord["status"]>([
  "queued", "running", "verifying", "succeeded", "blocked", "failed", "cancelled",
]);

export function updateRunStatus(
  db: DatabaseSync,
  runId: string,
  status: RunRecord["status"],
  updatedAt: string,
): void {
  assertId(runId, "run id");
  if (!RUN_STATUSES.has(status)) throw new StorageInputError("Invalid run status");
  const result = db.prepare(`
    UPDATE runs SET status = ?, updated_at = ? WHERE run_id = ?
  `).run(status, updatedAt, runId);
  if (Number(result.changes) !== 1) throw new Error("Run update did not match one row");
}

export function insertAttempt(db: DatabaseSync, record: AttemptRecord): void {
  db.prepare(`
    INSERT INTO attempts (
      attempt_id, loop_id, run_id, task_id, ordinal, role, status, epoch,
      provider, model, lease_id, reservation_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.attemptId,
    record.loopId,
    record.runId,
    record.taskId,
    record.ordinal,
    record.role,
    record.status,
    record.epoch,
    record.provider,
    record.model,
    record.leaseId,
    record.reservationId,
    record.createdAt,
    record.updatedAt,
  );
}

export function selectAttempt(db: DatabaseSync, attemptId: string): AttemptRecord | undefined {
  assertId(attemptId, "attempt id");
  const row = db.prepare("SELECT * FROM attempts WHERE attempt_id = ?").get(attemptId);
  return row === undefined ? undefined : mapAttemptRow(row);
}

export function listAttemptRows(
  db: DatabaseSync,
  filter: AttemptFilter,
  limit: number,
): AttemptRecord[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.loopId !== undefined) {
    assertId(filter.loopId, "loop id");
    clauses.push("loop_id = ?");
    params.push(filter.loopId);
  }
  if (filter.taskId !== undefined) {
    assertId(filter.taskId, "task id");
    clauses.push("task_id = ?");
    params.push(filter.taskId);
  }
  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
  const rows = db.prepare(`
    SELECT * FROM attempts ${where}
    ORDER BY created_at ASC, attempt_id ASC LIMIT ?
  `).all(...params, limit);
  return rows.map(mapAttemptRow);
}

export function nextAttemptOrdinal(db: DatabaseSync, taskId: string): number {
  assertId(taskId, "task id");
  const row = db.prepare(`
    SELECT COALESCE(MAX(ordinal), 0) AS ordinal FROM attempts WHERE task_id = ?
  `).get(taskId);
  return toSafeInt(row?.ordinal ?? 0, "attempt ordinal") + 1;
}

export function countAttemptsForTask(db: DatabaseSync, taskId: string): number {
  assertId(taskId, "task id");
  const row = db.prepare(`
    SELECT COUNT(*) AS count FROM attempts WHERE task_id = ?
  `).get(taskId);
  return toSafeInt(row?.count ?? 0, "attempt count");
}
