import type { DatabaseSync } from "node:sqlite";
import {
  evaluateEvidence,
  verificationInputDigest,
  type EvidenceCheckRecord,
  type EvidenceEvaluation,
  type GoalAcceptanceEvidence,
  type ReviewCriteriaResult,
  type ReviewEvidenceRecord,
  type ReviewVerdict,
  type EvidenceCheckStatus,
  type EvidenceCheckScope,
} from "@looper/core";
import { redactBoundedText, redactText } from "../redaction.js";
import type { EventInput } from "./events.js";
import {
  selectAttempt,
  type AttemptRecord,
  type ContractRecord,
  type LoopRecord,
  type RunRecord,
  type TaskRecord,
} from "./loops.js";
import {
  assertId,
  canonicalJson,
  hashCanonical,
  StorageInputError,
  toSafeInt,
} from "./receipts.js";
import type { WorkspaceRecord } from "./operations.js";

export const DEFAULT_EVIDENCE_READ_LIMIT = 100;
export const MAX_EVIDENCE_READ_LIMIT = 500;
export const MAX_EVIDENCE_CAPTURE_BYTES = 4096;
export const MAX_EVIDENCE_REASON_BYTES = 1024;

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DIGEST = /^[0-9a-f]{64}$/;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const CHECK_KEYS = [
  "id", "scope", "status", "complete", "contractRevision", "contentDigest",
  "baseSha", "subjectDigest", "snapshotDigest", "inputDigest", "outputDigest",
  "exitCode", "timedOut", "missingBinary", "truncated", "stdout", "stderr",
] as const;
const REVIEW_KEYS = [
  "independent", "reviewerId", "reviewerAttemptId", "verdict", "complete",
  "contractRevision", "contentDigest", "baseSha", "subjectDigest", "inputDigest",
  "criteria", "findings",
] as const;

export type EvidenceDecision = "passed" | "failed";
export type CommitOperationStatus = "pending" | "committed" | "unchanged" | "blocked" | "uncertain";
export type CommitCompletionStatus = Exclude<CommitOperationStatus, "pending">;

export interface EvidenceRecord {
  readonly evidenceId: string;
  readonly workspaceId: string;
  readonly loopId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly workerAttemptId: string;
  readonly workerId?: string;
  readonly reviewerAttemptId?: string;
  readonly reviewerId?: string;
  readonly contractRevision: number;
  readonly contentDigest: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly subjectDigest: string;
  readonly snapshotDigest: string;
  readonly inputDigest: string;
  readonly requestDigest: string;
  readonly loopEpoch: number;
  readonly loopRevision: number;
  readonly decision: EvidenceDecision;
  readonly reason?: string;
  readonly detail?: string;
  readonly current: boolean;
  readonly complete: boolean;
  readonly changed: boolean;
  readonly checks: readonly EvidenceCheckRecord[];
  readonly acceptance: readonly GoalAcceptanceEvidence[];
  readonly review: ReviewEvidenceRecord | null;
  readonly createdAt: string;
}

export interface RecordEvidenceInput {
  readonly evidenceId: string;
  readonly workspaceId: string;
  readonly loopId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly workerAttemptId: string;
  readonly workerId?: string;
  readonly contractRevision: number;
  readonly contentDigest: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly subjectDigest: string;
  readonly snapshotDigest: string;
  readonly requestDigest: string;
  readonly current: boolean;
  readonly complete: boolean;
  readonly changed: boolean;
  readonly checks: readonly EvidenceCheckRecord[];
  readonly review?: ReviewEvidenceRecord | null;
  readonly targetCheckIds?: readonly string[];
  /**
   * Literal configured secrets to redact from captured text before storage.
   * Callers must never include this in a durable receipt payload; it is
   * consumed only while normalizing this record and is never stored.
   */
  readonly redactionSecrets?: readonly string[];
}

export interface EvidenceFilter {
  readonly workspaceId?: string;
  readonly loopId?: string;
}

export interface EvidenceReadBackend {
  readonly evidence: {
    get(evidenceId: string): EvidenceRecord | undefined;
    list(filter: EvidenceFilter, limit: number): EvidenceRecord[];
  };
  readonly commits: {
    get(operationId: string): CommitOperationRecord | undefined;
    list(filter: CommitOperationFilter, limit: number): CommitOperationRecord[];
  };
  readonly attempts: {
    getLatestWorkerAttempt(taskId: string): AttemptRecord | undefined;
  };
}

export interface EvidenceReader {
  getEvidence(evidenceId: string): EvidenceRecord | undefined;
  listEvidence(filter?: EvidenceFilter, limit?: number): readonly EvidenceRecord[];
  getCommitOperation(operationId: string): CommitOperationRecord | undefined;
  listCommitOperations(
    filter?: CommitOperationFilter,
    limit?: number,
  ): readonly CommitOperationRecord[];
  getLatestWorkerAttempt(taskId: string): AttemptRecord | undefined;
}

export interface EvidenceOperations extends EvidenceReader {
  recordEvidence(input: RecordEvidenceInput): EvidenceRecord;
  journalCommit(input: JournalCommitInput): CommitOperationRecord;
  completeCommit(input: CompleteCommitInput): CommitOperationRecord;
}

export interface CommitOperationRecord {
  readonly operationId: string;
  readonly workspaceId: string;
  readonly loopId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly evidenceId: string;
  readonly branchRef: string;
  readonly baseSha: string;
  readonly parentSha: string;
  readonly subjectDigest: string;
  readonly requestDigest: string;
  readonly status: CommitOperationStatus;
  readonly commitSha?: string;
  readonly treeSha?: string;
  readonly blockedReason?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface JournalCommitInput {
  readonly operationId: string;
  readonly workspaceId: string;
  readonly evidenceId: string;
  readonly expectedRevision?: number;
  readonly expectedEpoch?: number;
  readonly message?: string;
}

export interface CompleteCommitInput {
  readonly operationId: string;
  readonly status: CommitCompletionStatus;
  readonly commitSha?: string;
  readonly treeSha?: string;
  readonly reason?: string;
}

export interface CommitOperationFilter {
  readonly workspaceId?: string;
  readonly loopId?: string;
  readonly evidenceId?: string;
}

export interface EvidenceBackend extends EvidenceReadBackend {
  now(): string;
  readonly evidence: EvidenceReadBackend["evidence"] & {
    insert(record: EvidenceRecord): void;
  };
  readonly commits: EvidenceReadBackend["commits"] & {
    insert(record: CommitOperationRecord): void;
    update(record: CommitOperationRecord): void;
  };
  readonly workspaces: {
    get(workspaceId: string): WorkspaceRecord | undefined;
  };
  readonly loops: {
    getLoop(loopId: string): LoopRecord | undefined;
    getContract(loopId: string, revision: number): ContractRecord | undefined;
    getRun(runId: string): RunRecord | undefined;
    getTask(taskId: string): TaskRecord | undefined;
    getAttempt(attemptId: string): AttemptRecord | undefined;
  };
  emit(event: EventInput): void;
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

function sanitizeCapture(
  value: unknown,
  label: string,
  secrets?: readonly string[],
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new StorageInputError(`Invalid ${label}`);
  const clean = value.replace(/\u0000/g, "");
  return redactBoundedText(clean, {
    maxBytes: MAX_EVIDENCE_CAPTURE_BYTES,
    ...(secrets === undefined ? {} : { secrets }),
  });
}

function normalizeReason(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 4096) {
    throw new StorageInputError("Invalid commit reason");
  }
  const cleaned = redactText(value)
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .trim();
  if (cleaned.length === 0) throw new StorageInputError("Invalid commit reason");
  return cleaned.slice(0, MAX_EVIDENCE_REASON_BYTES);
}

function normalizeCriteria(
  value: unknown,
  label: string,
  secrets?: readonly string[],
): readonly ReviewCriteriaResult[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) {
    throw new StorageInputError(`Invalid ${label}`);
  }
  return value.map((item) => {
    const record = assertObject(item, label, ["id", "passed", "complete", "note"]);
    if (typeof record.id !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(record.id)) {
      throw new StorageInputError(`Invalid ${label}`);
    }
    const passed = assertBoolean(record.passed, `${label} passed`);
    const complete = assertBoolean(record.complete, `${label} complete`);
    let note: string | undefined;
    if (record.note !== undefined) {
      note = sanitizeCapture(record.note, `${label} note`, secrets);
      if (note === undefined || Buffer.byteLength(note, "utf8") > 512) {
        throw new StorageInputError(`Invalid ${label} note`);
      }
      if (CONTROL.test(note)) throw new StorageInputError(`Invalid ${label} note`);
    }
    return {
      id: record.id,
      passed,
      complete,
      ...(note === undefined ? {} : { note }),
    };
  });
}

function normalizeFindings(
  value: unknown,
  label: string,
  secrets?: readonly string[],
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 16) {
    throw new StorageInputError(`Invalid ${label}`);
  }
  return value.map((item) => {
    if (typeof item !== "string" || item.length === 0 || item.length > 1024) {
      throw new StorageInputError(`Invalid ${label}`);
    }
    const clean = redactBoundedText(item.replace(/\u0000/g, ""), {
      maxBytes: 256,
      ...(secrets === undefined ? {} : { secrets }),
    });
    if (clean.length === 0 || CONTROL.test(clean)) {
      throw new StorageInputError(`Invalid ${label}`);
    }
    return clean;
  });
}

function normalizeCheck(value: unknown, secrets?: readonly string[]): EvidenceCheckRecord {
  const record = assertObject(value, "check evidence", CHECK_KEYS);
  if (typeof record.id !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(record.id) ||
      (record.scope !== "targeted" && record.scope !== "full") ||
      !["passed", "failed", "timeout", "missing", "skipped"].includes(record.status as string)) {
    throw new StorageInputError("Invalid check evidence");
  }
  const complete = assertBoolean(record.complete, "check complete");
  const contractRevision = assertPositiveInt(record.contractRevision, "check contract revision");
  const contentDigest = assertDigest(record.contentDigest, "check content digest");
  const baseSha = assertObjectId(record.baseSha, "check base");
  const subjectDigest = assertObjectId(record.subjectDigest, "check subject");
  const snapshotDigest = assertDigest(record.snapshotDigest, "check snapshot digest");
  const inputDigest = assertDigest(record.inputDigest, "check input digest");
  const outputDigest = assertDigest(record.outputDigest, "check output digest");
  let exitCode: number | null | undefined;
  if (record.exitCode !== undefined) {
    if (record.exitCode === null) exitCode = null;
    else if (typeof record.exitCode === "number" && Number.isSafeInteger(record.exitCode)) {
      exitCode = record.exitCode;
    } else {
      throw new StorageInputError("Invalid check exit code");
    }
  }
  const flags: Record<string, boolean> = {};
  for (const flag of ["timedOut", "missingBinary", "truncated"] as const) {
    if (record[flag] !== undefined) flags[flag] = assertBoolean(record[flag], `check ${flag}`);
  }
  const stdout = sanitizeCapture(record.stdout, "check stdout", secrets);
  const stderr = sanitizeCapture(record.stderr, "check stderr", secrets);
  return {
    id: record.id,
    scope: record.scope as EvidenceCheckScope,
    status: record.status as EvidenceCheckStatus,
    complete,
    contractRevision,
    contentDigest,
    baseSha,
    subjectDigest,
    snapshotDigest,
    inputDigest,
    outputDigest,
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(flags.timedOut === undefined ? {} : { timedOut: flags.timedOut }),
    ...(flags.missingBinary === undefined ? {} : { missingBinary: flags.missingBinary }),
    ...(flags.truncated === undefined ? {} : { truncated: flags.truncated }),
    ...(stdout === undefined ? {} : { stdout }),
    ...(stderr === undefined ? {} : { stderr }),
  };
}

function normalizeReview(value: unknown, secrets?: readonly string[]): ReviewEvidenceRecord | null {
  if (value === undefined || value === null) return null;
  const record = assertObject(value, "review evidence", REVIEW_KEYS);
  const independent = assertBoolean(record.independent, "review independent");
  if (typeof record.reviewerId !== "string" || record.reviewerId.length === 0 ||
      record.reviewerId.length > 128) {
    throw new StorageInputError("Invalid reviewer id");
  }
  if (typeof record.reviewerAttemptId !== "string" ||
      !/^[a-zA-Z0-9._:-]{1,128}$/.test(record.reviewerAttemptId)) {
    throw new StorageInputError("Invalid reviewer attempt id");
  }
  if (record.verdict !== "approved" && record.verdict !== "rejected" &&
      record.verdict !== "inconclusive") {
    throw new StorageInputError("Invalid review verdict");
  }
  const complete = assertBoolean(record.complete, "review complete");
  const criteria = normalizeCriteria(record.criteria, "review criteria", secrets);
  const findings = normalizeFindings(record.findings, "review findings", secrets);
  return {
    independent,
    reviewerId: record.reviewerId,
    reviewerAttemptId: record.reviewerAttemptId,
    verdict: record.verdict as ReviewVerdict,
    complete,
    contractRevision: assertPositiveInt(record.contractRevision, "review contract revision"),
    contentDigest: assertDigest(record.contentDigest, "review content digest"),
    baseSha: assertObjectId(record.baseSha, "review base"),
    subjectDigest: assertObjectId(record.subjectDigest, "review subject"),
    inputDigest: assertDigest(record.inputDigest, "review input digest"),
    criteria,
    ...(findings === undefined ? {} : { findings }),
  };
}

function mapEvidenceRow(row: Record<string, unknown>): EvidenceRecord {
  const checksRaw = JSON.parse(String(row.checks_json)) as unknown;
  if (!Array.isArray(checksRaw)) throw new Error("Stored evidence checks are invalid");
  const checks = checksRaw.map((item) => normalizeCheck(item));
  const acceptanceRaw = JSON.parse(String(row.acceptance_json)) as unknown;
  if (!Array.isArray(acceptanceRaw)) throw new Error("Stored evidence acceptance is invalid");
  const acceptance: GoalAcceptanceEvidence[] = acceptanceRaw.map((item) => {
    const record = assertObject(item, "stored acceptance", ["id", "passed", "complete"]);
    return {
      id: String(record.id),
      passed: assertBoolean(record.passed, "stored acceptance passed"),
      ...(record.complete === undefined
        ? {}
        : { complete: assertBoolean(record.complete, "stored acceptance complete") }),
    };
  });
  const reviewJson = row.review_json;
  const review = reviewJson === null || reviewJson === undefined
    ? null
    : normalizeReview(JSON.parse(String(reviewJson)) as unknown);
  const decision = String(row.decision);
  if (decision !== "passed" && decision !== "failed") {
    throw new Error("Stored evidence decision is invalid");
  }
  const reason = row.reason;
  const detail = row.detail;
  const workerId = row.worker_id;
  const reviewerAttemptId = row.reviewer_attempt_id;
  const reviewerId = row.reviewer_id;
  const readBool = (value: unknown, label: string): boolean => {
    const number = toSafeInt(value, label);
    if (number !== 0 && number !== 1) throw new Error(`Stored ${label} is invalid`);
    return number === 1;
  };
  return {
    evidenceId: String(row.evidence_id),
    workspaceId: String(row.workspace_id),
    loopId: String(row.loop_id),
    runId: String(row.run_id),
    taskId: String(row.task_id),
    workerAttemptId: String(row.worker_attempt_id),
    ...(workerId === null || workerId === undefined ? {} : { workerId: String(workerId) }),
    ...(reviewerAttemptId === null || reviewerAttemptId === undefined
      ? {}
      : { reviewerAttemptId: String(reviewerAttemptId) }),
    ...(reviewerId === null || reviewerId === undefined
      ? {}
      : { reviewerId: String(reviewerId) }),
    contractRevision: toSafeInt(row.contract_revision, "evidence contract revision"),
    contentDigest: String(row.content_digest),
    baseSha: String(row.base_sha),
    headSha: String(row.head_sha),
    subjectDigest: String(row.subject_digest),
    snapshotDigest: String(row.snapshot_digest),
    inputDigest: String(row.input_digest),
    requestDigest: String(row.request_digest),
    loopEpoch: toSafeInt(row.loop_epoch, "evidence loop epoch"),
    loopRevision: toSafeInt(row.loop_revision, "evidence loop revision"),
    decision,
    ...(reason === null || reason === undefined ? {} : { reason: String(reason) }),
    ...(detail === null || detail === undefined ? {} : { detail: String(detail) }),
    current: readBool(row.current, "evidence current"),
    complete: readBool(row.complete, "evidence complete"),
    changed: readBool(row.changed, "evidence changed"),
    checks,
    acceptance,
    review,
    createdAt: String(row.created_at),
  };
}

function mapCommitRow(row: Record<string, unknown>): CommitOperationRecord {
  const status = String(row.status);
  if (!["pending", "committed", "unchanged", "blocked", "uncertain"].includes(status)) {
    throw new Error("Stored commit status is invalid");
  }
  const commitSha = row.commit_sha;
  const treeSha = row.tree_sha;
  const blockedReason = row.blocked_reason;
  return {
    operationId: String(row.operation_id),
    workspaceId: String(row.workspace_id),
    loopId: String(row.loop_id),
    runId: String(row.run_id),
    taskId: String(row.task_id),
    evidenceId: String(row.evidence_id),
    branchRef: String(row.branch_ref),
    baseSha: String(row.base_sha),
    parentSha: String(row.parent_sha),
    subjectDigest: String(row.subject_digest),
    requestDigest: String(row.request_digest),
    status: status as CommitOperationStatus,
    ...(commitSha === null || commitSha === undefined ? {} : { commitSha: String(commitSha) }),
    ...(treeSha === null || treeSha === undefined ? {} : { treeSha: String(treeSha) }),
    ...(blockedReason === null || blockedReason === undefined
      ? {}
      : { blockedReason: String(blockedReason) }),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function insertEvidenceRow(db: DatabaseSync, record: EvidenceRecord): void {
  db.prepare(`
    INSERT INTO evidence (
      evidence_id, workspace_id, loop_id, run_id, task_id, worker_attempt_id,
      worker_id, reviewer_attempt_id, reviewer_id, contract_revision, content_digest,
      base_sha, head_sha, subject_digest, snapshot_digest, input_digest,
      request_digest, loop_epoch, loop_revision, decision, reason, detail,
      current, complete, changed, checks_json, acceptance_json, review_json,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.evidenceId,
    record.workspaceId,
    record.loopId,
    record.runId,
    record.taskId,
    record.workerAttemptId,
    record.workerId ?? null,
    record.reviewerAttemptId ?? null,
    record.reviewerId ?? null,
    record.contractRevision,
    record.contentDigest,
    record.baseSha,
    record.headSha,
    record.subjectDigest,
    record.snapshotDigest,
    record.inputDigest,
    record.requestDigest,
    record.loopEpoch,
    record.loopRevision,
    record.decision,
    record.reason ?? null,
    record.detail ?? null,
    record.current ? 1 : 0,
    record.complete ? 1 : 0,
    record.changed ? 1 : 0,
    canonicalJson(record.checks),
    canonicalJson(record.acceptance),
    record.review === null ? null : canonicalJson(record.review),
    record.createdAt,
  );
}

export function selectEvidenceRow(
  db: DatabaseSync,
  evidenceId: string,
): EvidenceRecord | undefined {
  assertId(evidenceId, "evidence id");
  const row = db.prepare("SELECT * FROM evidence WHERE evidence_id = ?").get(evidenceId);
  return row === undefined ? undefined : mapEvidenceRow(row);
}

export function listEvidenceRows(
  db: DatabaseSync,
  filter: EvidenceFilter,
  limit: number,
): EvidenceRecord[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.workspaceId !== undefined) {
    assertId(filter.workspaceId, "workspace id");
    clauses.push("workspace_id = ?");
    params.push(filter.workspaceId);
  }
  if (filter.loopId !== undefined) {
    assertId(filter.loopId, "loop id");
    clauses.push("loop_id = ?");
    params.push(filter.loopId);
  }
  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
  const rows = db.prepare(`
    SELECT * FROM evidence ${where}
    ORDER BY created_at ASC, evidence_id ASC LIMIT ?
  `).all(...params, limit);
  return rows.map(mapEvidenceRow);
}

export function insertCommitRow(db: DatabaseSync, record: CommitOperationRecord): void {
  db.prepare(`
    INSERT INTO commit_operations (
      operation_id, workspace_id, loop_id, run_id, task_id, evidence_id,
      branch_ref, base_sha, parent_sha, subject_digest, request_digest, status,
      commit_sha, tree_sha, blocked_reason, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.operationId,
    record.workspaceId,
    record.loopId,
    record.runId,
    record.taskId,
    record.evidenceId,
    record.branchRef,
    record.baseSha,
    record.parentSha,
    record.subjectDigest,
    record.requestDigest,
    record.status,
    record.commitSha ?? null,
    record.treeSha ?? null,
    record.blockedReason ?? null,
    record.createdAt,
    record.updatedAt,
  );
}

export function updateCommitRow(db: DatabaseSync, record: CommitOperationRecord): void {
  const result = db.prepare(`
    UPDATE commit_operations
    SET status = ?, commit_sha = ?, tree_sha = ?, blocked_reason = ?, updated_at = ?
    WHERE operation_id = ?
  `).run(
    record.status,
    record.commitSha ?? null,
    record.treeSha ?? null,
    record.blockedReason ?? null,
    record.updatedAt,
    record.operationId,
  );
  if (Number(result.changes) !== 1) throw new Error("Commit operation update did not match one row");
}

export function selectCommitRow(
  db: DatabaseSync,
  operationId: string,
): CommitOperationRecord | undefined {
  assertId(operationId, "commit operation id");
  const row = db.prepare("SELECT * FROM commit_operations WHERE operation_id = ?").get(operationId);
  return row === undefined ? undefined : mapCommitRow(row);
}

export function listCommitRows(
  db: DatabaseSync,
  filter: CommitOperationFilter,
  limit: number,
): CommitOperationRecord[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.workspaceId !== undefined) {
    assertId(filter.workspaceId, "workspace id");
    clauses.push("workspace_id = ?");
    params.push(filter.workspaceId);
  }
  if (filter.loopId !== undefined) {
    assertId(filter.loopId, "loop id");
    clauses.push("loop_id = ?");
    params.push(filter.loopId);
  }
  if (filter.evidenceId !== undefined) {
    assertId(filter.evidenceId, "evidence id");
    clauses.push("evidence_id = ?");
    params.push(filter.evidenceId);
  }
  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
  const rows = db.prepare(`
    SELECT * FROM commit_operations ${where}
    ORDER BY created_at ASC, operation_id ASC LIMIT ?
  `).all(...params, limit);
  return rows.map(mapCommitRow);
}

export function selectLatestWorkerAttempt(
  db: DatabaseSync,
  taskId: string,
): AttemptRecord | undefined {
  assertId(taskId, "task id");
  const row = db.prepare(`
    SELECT attempt_id FROM attempts
    WHERE task_id = ? AND role = 'worker'
    ORDER BY ordinal DESC, epoch DESC, attempt_id DESC
    LIMIT 1
  `).get(taskId);
  if (row === undefined) return undefined;
  if (!isRecord(row) || typeof row.attempt_id !== "string") {
    throw new Error("Stored worker attempt id is invalid");
  }
  return selectAttempt(db, row.attempt_id);
}

function readLimit(limit: unknown): number {
  if (limit === undefined) return DEFAULT_EVIDENCE_READ_LIMIT;
  if (
    typeof limit !== "number" || !Number.isSafeInteger(limit) ||
    limit < 1 || limit > MAX_EVIDENCE_READ_LIMIT
  ) {
    throw new StorageInputError("Invalid read limit");
  }
  return limit;
}

function validateEvidenceFilter(value: unknown): EvidenceFilter {
  if (value === undefined) return {};
  const record = assertObject(value, "evidence filter", ["workspaceId", "loopId"]);
  if (record.workspaceId !== undefined) assertId(record.workspaceId, "workspace id");
  if (record.loopId !== undefined) assertId(record.loopId, "loop id");
  return record as EvidenceFilter;
}

function validateCommitFilter(value: unknown): CommitOperationFilter {
  if (value === undefined) return {};
  const record = assertObject(value, "commit filter", ["workspaceId", "loopId", "evidenceId"]);
  if (record.workspaceId !== undefined) assertId(record.workspaceId, "workspace id");
  if (record.loopId !== undefined) assertId(record.loopId, "loop id");
  if (record.evidenceId !== undefined) assertId(record.evidenceId, "evidence id");
  return record as CommitOperationFilter;
}

export function createEvidenceReader(backend: EvidenceReadBackend): EvidenceReader {
  return {
    getEvidence(evidenceId) {
      assertId(evidenceId, "evidence id");
      return backend.evidence.get(evidenceId);
    },
    listEvidence(filter, limit) {
      return backend.evidence.list(validateEvidenceFilter(filter), readLimit(limit));
    },
    getCommitOperation(operationId) {
      assertId(operationId, "commit operation id");
      return backend.commits.get(operationId);
    },
    listCommitOperations(filter, limit) {
      return backend.commits.list(validateCommitFilter(filter), readLimit(limit));
    },
    getLatestWorkerAttempt(taskId) {
      assertId(taskId, "task id");
      return backend.attempts.getLatestWorkerAttempt(taskId);
    },
  };
}

function recordEvidence(
  backend: EvidenceBackend,
  input: RecordEvidenceInput,
): EvidenceRecord {
  const record = assertObject(input, "evidence input", [
    "evidenceId", "workspaceId", "loopId", "runId", "taskId", "workerAttemptId",
    "workerId", "contractRevision", "contentDigest", "baseSha", "headSha",
    "subjectDigest", "snapshotDigest", "requestDigest", "current", "complete",
    "changed", "checks", "review", "targetCheckIds", "redactionSecrets",
  ]);
  assertId(record.evidenceId, "evidence id");
  assertId(record.workspaceId, "workspace id");
  assertId(record.loopId, "loop id");
  assertId(record.runId, "run id");
  assertId(record.taskId, "task id");
  assertId(record.workerAttemptId, "worker attempt id");
  const evidenceId = record.evidenceId;
  const workspaceId = record.workspaceId;
  const loopId = record.loopId;
  const contractRevision = assertPositiveInt(record.contractRevision, "contract revision");
  const contentDigest = assertDigest(record.contentDigest, "content digest");
  const baseSha = assertObjectId(record.baseSha, "base commit");
  const headSha = assertObjectId(record.headSha, "head commit");
  const subjectDigest = assertObjectId(record.subjectDigest, "subject digest");
  const snapshotDigest = assertDigest(record.snapshotDigest, "snapshot digest");
  const requestDigest = assertDigest(record.requestDigest, "request digest");
  const current = assertBoolean(record.current, "current flag");
  const complete = assertBoolean(record.complete, "complete flag");
  const changed = assertBoolean(record.changed, "changed flag");
  const workerAttemptId = record.workerAttemptId;
  let workerId: string | undefined;
  if (record.workerId !== undefined) {
    if (typeof record.workerId !== "string" || record.workerId.length === 0 ||
        record.workerId.length > 128) {
      throw new StorageInputError("Invalid worker id");
    }
    workerId = record.workerId;
  }
  let redactionSecrets: readonly string[] | undefined;
  if (record.redactionSecrets !== undefined) {
    if (!Array.isArray(record.redactionSecrets) || record.redactionSecrets.length > 64 ||
        record.redactionSecrets.some((secret) =>
          typeof secret !== "string" || secret.length === 0 ||
          Buffer.byteLength(secret, "utf8") > 32768)) {
      throw new StorageInputError("Invalid evidence redaction secrets");
    }
    redactionSecrets = Object.freeze([...record.redactionSecrets] as string[]);
  }
  if (!Array.isArray(record.checks)) throw new StorageInputError("Invalid check evidence list");
  const checks = record.checks.map((item) => normalizeCheck(item, redactionSecrets));
  const review = normalizeReview(record.review, redactionSecrets);
  let targetCheckIds: readonly string[] | undefined;
  if (record.targetCheckIds !== undefined) {
    if (!Array.isArray(record.targetCheckIds) ||
        record.targetCheckIds.some((id) => typeof id !== "string")) {
      throw new StorageInputError("Invalid targeted check ids");
    }
    targetCheckIds = Object.freeze([...record.targetCheckIds] as string[]);
  }
  const workspace = backend.workspaces.get(workspaceId);
  if (workspace === undefined) throw new StorageInputError("Evidence workspace was not found");
  if (workspace.loopId !== loopId || workspace.runId !== record.runId) {
    throw new StorageInputError("Evidence workspace does not match the loop/run");
  }
  if (workspace.status !== "ready") throw new StorageInputError("Evidence workspace is not ready");
  const loop = backend.loops.getLoop(loopId);
  if (loop === undefined) throw new StorageInputError("Evidence loop was not found");
  const contractRecord = backend.loops.getContract(loopId, contractRevision);
  if (contractRecord === undefined) throw new StorageInputError("Evidence contract revision was not found");
  if (contractRecord.contentDigest !== contentDigest) {
    throw new StorageInputError("Evidence contract digest does not match the stored contract");
  }
  if (current && (loop.contractRevision !== contractRevision || loop.contentDigest !== contentDigest)) {
    throw new StorageInputError("Evidence does not match the current loop contract");
  }
  const run = backend.loops.getRun(record.runId);
  if (run === undefined || run.loopId !== loopId) {
    throw new StorageInputError("Evidence run was not found for the loop");
  }
  const task = backend.loops.getTask(record.taskId);
  if (task === undefined || task.loopId !== loopId || task.runId !== run.runId) {
    throw new StorageInputError("Evidence task does not belong to the run");
  }
  const workerAttempt = backend.loops.getAttempt(workerAttemptId);
  if (
    workerAttempt === undefined || workerAttempt.loopId !== loopId ||
    workerAttempt.runId !== run.runId || workerAttempt.taskId !== task.taskId ||
    workerAttempt.role !== "worker"
  ) {
    throw new StorageInputError("Evidence worker attempt does not belong to the task");
  }
  if (baseSha !== workspace.baseSha || baseSha !== contractRecord.contract.baseSha) {
    throw new StorageInputError("Evidence base does not match the workspace contract");
  }
  if (headSha !== baseSha) {
    throw new StorageInputError("Evidence head is not the authorized base commit");
  }
  if (review !== null) {
    const reviewerAttempt = backend.loops.getAttempt(review.reviewerAttemptId);
    if (
      reviewerAttempt === undefined || reviewerAttempt.loopId !== loopId ||
      reviewerAttempt.runId !== run.runId || reviewerAttempt.taskId !== task.taskId ||
      reviewerAttempt.role !== "reviewer" ||
      reviewerAttempt.attemptId === workerAttemptId
    ) {
      throw new StorageInputError("Review is not bound to a separate reviewer attempt");
    }
  }
  if (backend.evidence.get(evidenceId) !== undefined) {
    throw new StorageInputError("Evidence already exists");
  }
  const inputDigest = verificationInputDigest({
    contract: contractRecord.contract,
    baseSha,
    subjectDigest,
    snapshotDigest,
  });
  const evaluation: EvidenceEvaluation = evaluateEvidence({
    id: evidenceId,
    loopId,
    contract: contractRecord.contract,
    baseSha,
    subjectDigest,
    snapshotDigest,
    current,
    complete,
    checks,
    review,
    workerAttemptId,
    ...(workerId === undefined ? {} : { workerId }),
    ...(targetCheckIds === undefined ? {} : { targetCheckIds }),
  });
  const decision: EvidenceDecision = evaluation.ok ? "passed" : "failed";
  const reason = evaluation.ok ? undefined : evaluation.reason;
  const detail = evaluation.ok
    ? undefined
    : redactBoundedText(evaluation.detail, {
      maxBytes: MAX_EVIDENCE_REASON_BYTES,
      ...(redactionSecrets === undefined ? {} : { secrets: redactionSecrets }),
    });
  const acceptance = evaluation.ok ? evaluation.acceptance : Object.freeze([]);
  const timestamp = backend.now();
  const stored: EvidenceRecord = {
    evidenceId,
    workspaceId,
    loopId,
    runId: run.runId,
    taskId: task.taskId,
    workerAttemptId,
    ...(workerId === undefined ? {} : { workerId }),
    ...(review === null
      ? {}
      : { reviewerAttemptId: review.reviewerAttemptId, reviewerId: review.reviewerId }),
    contractRevision,
    contentDigest,
    baseSha,
    headSha,
    subjectDigest,
    snapshotDigest,
    inputDigest,
    requestDigest,
    loopEpoch: loop.epoch,
    loopRevision: loop.revision,
    decision,
    ...(reason === undefined ? {} : { reason }),
    ...(detail === undefined ? {} : { detail }),
    current,
    complete,
    changed,
    checks: Object.freeze(checks),
    acceptance,
    review,
    createdAt: timestamp,
  };
  backend.evidence.insert(stored);
  backend.emit({
    type: "evidence.recorded",
    correlationId: evidenceId,
    causationId: workspaceId,
    data: {
      evidenceId,
      workspaceId,
      loopId,
      runId: run.runId,
      taskId: task.taskId,
      workerAttemptId,
      decision,
      ...(reason === undefined ? {} : { reason }),
      contractRevision,
      contentDigest,
      baseSha,
      headSha,
      subjectDigest,
      snapshotDigest,
      changed,
      ...(review === null ? {} : {
        reviewerAttemptId: review.reviewerAttemptId,
        reviewerId: review.reviewerId,
        verdict: review.verdict,
      }),
      checkCount: checks.length,
    },
  });
  return stored;
}

function journalCommit(
  backend: EvidenceBackend,
  input: JournalCommitInput,
): CommitOperationRecord {
  const record = assertObject(input, "commit journal input", [
    "operationId", "workspaceId", "evidenceId", "expectedRevision", "expectedEpoch", "message",
  ]);
  assertId(record.operationId, "commit operation id");
  assertId(record.workspaceId, "workspace id");
  assertId(record.evidenceId, "evidence id");
  const expectedRevision = record.expectedRevision === undefined
    ? undefined
    : assertNonNegativeInt(record.expectedRevision, "expected revision");
  const expectedEpoch = record.expectedEpoch === undefined
    ? undefined
    : assertNonNegativeInt(record.expectedEpoch, "expected epoch");
  let message: string | null = null;
  if (record.message !== undefined) {
    if (typeof record.message !== "string" || record.message.length === 0 ||
        record.message.length > 1024 || CONTROL.test(record.message)) {
      throw new StorageInputError("Invalid commit message");
    }
    message = record.message;
  }
  const operationId = record.operationId;
  const workspaceId = record.workspaceId;
  const evidenceId = record.evidenceId;
  if (backend.commits.get(operationId) !== undefined) {
    throw new StorageInputError("Commit operation already exists");
  }
  const workspace = backend.workspaces.get(workspaceId);
  if (workspace === undefined) throw new StorageInputError("Commit workspace was not found");
  if (workspace.status !== "ready") throw new StorageInputError("Commit workspace is not ready");
  const evidence = backend.evidence.get(evidenceId);
  if (evidence === undefined) throw new StorageInputError("Commit evidence was not found");
  if (evidence.decision !== "passed") {
    throw new StorageInputError("Cannot journal a commit for failed evidence");
  }
  if (
    evidence.workspaceId !== workspaceId ||
    evidence.loopId !== workspace.loopId ||
    evidence.runId !== workspace.runId ||
    evidence.baseSha !== workspace.baseSha
  ) {
    throw new StorageInputError("Commit evidence does not belong to the workspace");
  }
  if (!evidence.current || !evidence.complete) {
    throw new StorageInputError("Commit evidence is not current and complete");
  }
  if (evidence.headSha !== workspace.baseSha) {
    throw new StorageInputError("Commit evidence head is not the authorized base commit");
  }
  const loop = backend.loops.getLoop(workspace.loopId);
  if (loop === undefined) throw new StorageInputError("Commit loop was not found");
  if (
    loop.contractRevision !== evidence.contractRevision ||
    loop.contentDigest !== evidence.contentDigest
  ) {
    throw new StorageInputError("Commit evidence does not match the current contract");
  }
  if (loop.desired !== "running" || loop.observed !== "active") {
    throw new StorageInputError("Commit loop is not active");
  }
  if (loop.epoch !== evidence.loopEpoch) {
    throw new StorageInputError("Commit epoch is stale");
  }
  if (loop.revision !== evidence.loopRevision) {
    throw new StorageInputError("Commit revision is stale");
  }
  if (expectedRevision !== undefined && loop.revision !== expectedRevision) {
    throw new StorageInputError("Commit revision is stale");
  }
  if (expectedEpoch !== undefined && loop.epoch !== expectedEpoch) {
    throw new StorageInputError("Commit epoch is stale");
  }
  const timestamp = backend.now();
  const requestDigest = hashCanonical(canonicalJson({
    version: 1,
    operationId,
    workspaceId,
    evidenceId,
    expectedRevision: expectedRevision ?? null,
    expectedEpoch: expectedEpoch ?? null,
    message,
  }));
  const commit: CommitOperationRecord = {
    operationId,
    workspaceId,
    loopId: workspace.loopId,
    runId: workspace.runId,
    taskId: evidence.taskId,
    evidenceId,
    branchRef: workspace.branchRef,
    baseSha: evidence.baseSha,
    parentSha: evidence.headSha,
    subjectDigest: evidence.subjectDigest,
    requestDigest,
    status: "pending",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  backend.commits.insert(commit);
  backend.emit({
    type: "commit.journaled",
    correlationId: operationId,
    causationId: workspaceId,
    data: {
      operationId,
      workspaceId,
      loopId: commit.loopId,
      runId: commit.runId,
      taskId: commit.taskId,
      evidenceId,
      branchRef: commit.branchRef,
      baseSha: commit.baseSha,
      parentSha: commit.parentSha,
      subjectDigest: commit.subjectDigest,
    },
  });
  return commit;
}

function sameFinalCommit(a: CommitOperationRecord, b: CompleteCommitInput): boolean {
  return a.status === b.status &&
    a.commitSha === b.commitSha &&
    a.treeSha === b.treeSha &&
    a.blockedReason === b.reason;
}

function completeCommit(
  backend: EvidenceBackend,
  input: CompleteCommitInput,
): CommitOperationRecord {
  const record = assertObject(input, "commit completion input", [
    "operationId", "status", "commitSha", "treeSha", "reason",
  ]);
  assertId(record.operationId, "commit operation id");
  const status = record.status;
  if (status !== "committed" && status !== "unchanged" &&
      status !== "blocked" && status !== "uncertain") {
    throw new StorageInputError("Invalid commit completion status");
  }
  const existing = backend.commits.get(record.operationId);
  if (existing === undefined) throw new StorageInputError("Commit operation was not found");
  let commitSha: string | undefined;
  let treeSha: string | undefined;
  let reason: string | undefined;
  if (status === "committed") {
    commitSha = assertObjectId(record.commitSha, "commit sha");
    treeSha = assertObjectId(record.treeSha, "commit tree sha");
    if (treeSha !== existing.subjectDigest) {
      throw new StorageInputError("Committed tree does not match the verified candidate");
    }
    if (record.reason !== undefined) throw new StorageInputError("Unexpected commit reason");
  } else if (status === "unchanged") {
    treeSha = assertObjectId(record.treeSha, "commit tree sha");
    if (treeSha !== existing.subjectDigest) {
      throw new StorageInputError("Unchanged tree does not match the verified candidate");
    }
    if (record.commitSha !== undefined || record.reason !== undefined) {
      throw new StorageInputError("Unexpected unchanged commit fields");
    }
  } else {
    reason = normalizeReason(record.reason);
    if (record.commitSha !== undefined || record.treeSha !== undefined) {
      throw new StorageInputError("Blocked commit cannot carry a commit identity");
    }
  }
  const normalizedInput: CompleteCommitInput = {
    operationId: record.operationId,
    status,
    ...(commitSha === undefined ? {} : { commitSha }),
    ...(treeSha === undefined ? {} : { treeSha }),
    ...(reason === undefined ? {} : { reason }),
  };
  if (existing.status !== "pending") {
    if (sameFinalCommit(existing, normalizedInput)) return existing;
    throw new StorageInputError("Commit operation is already finalized");
  }
  const timestamp = backend.now();
  const updated: CommitOperationRecord = {
    ...existing,
    status,
    ...(commitSha === undefined ? {} : { commitSha }),
    ...(treeSha === undefined ? {} : { treeSha }),
    ...(reason === undefined ? {} : { blockedReason: reason }),
    updatedAt: timestamp,
  };
  backend.commits.update(updated);
  backend.emit({
    type: `commit.${status}`,
    correlationId: updated.operationId,
    causationId: updated.workspaceId,
    data: {
      operationId: updated.operationId,
      workspaceId: updated.workspaceId,
      loopId: updated.loopId,
      runId: updated.runId,
      taskId: updated.taskId,
      evidenceId: updated.evidenceId,
      branchRef: updated.branchRef,
      parentSha: updated.parentSha,
      subjectDigest: updated.subjectDigest,
      status,
      ...(commitSha === undefined ? {} : { commitSha }),
      ...(treeSha === undefined ? {} : { treeSha }),
      ...(reason === undefined ? {} : { reason }),
    },
  });
  return updated;
}

/** Builds typed, transaction-scoped evidence and commit journal operations. */
export function createEvidenceOperations(backend: EvidenceBackend): EvidenceOperations {
  const reader = createEvidenceReader(backend);
  return {
    ...reader,
    recordEvidence(input) {
      return recordEvidence(backend, input);
    },
    journalCommit(input) {
      return journalCommit(backend, input);
    },
    completeCommit(input) {
      return completeCommit(backend, input);
    },
  };
}
