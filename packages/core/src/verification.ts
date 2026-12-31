import { createHash } from "node:crypto";
import type { CheckCommand, GoalContract } from "./contract.js";
import type {
  GoalAcceptanceEvidence,
  GoalCheckEvidence,
  GoalEvidence,
  GoalReviewEvidence,
} from "./lifecycle.js";

const IDENTIFIER = /^[a-zA-Z0-9._:-]{1,128}$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DIGEST = /^[0-9a-f]{64}$/;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

export const MAX_REVIEWER_SUMMARY_BYTES = 4096;
export const MAX_REVIEWER_CRITERIA = 64;
export const MAX_REVIEWER_FINDINGS = 16;
export const MAX_REVIEWER_NOTE_BYTES = 512;
export const MAX_REVIEWER_FINDING_BYTES = 256;

export type EvidenceCheckScope = "targeted" | "full";
export type EvidenceCheckStatus = "passed" | "failed" | "timeout" | "missing" | "skipped";
export type ReviewVerdict = "approved" | "rejected" | "inconclusive";

export interface VerificationBinding {
  readonly contract: GoalContract;
  readonly baseSha: string;
  readonly subjectDigest: string;
  readonly snapshotDigest: string;
}

export interface EvidenceCheckRecord {
  readonly id: string;
  readonly scope: EvidenceCheckScope;
  readonly status: EvidenceCheckStatus;
  readonly complete: boolean;
  readonly contractRevision: number;
  readonly contentDigest: string;
  readonly baseSha: string;
  readonly subjectDigest: string;
  readonly snapshotDigest: string;
  readonly inputDigest: string;
  readonly outputDigest: string;
  readonly exitCode?: number | null;
  readonly timedOut?: boolean;
  readonly missingBinary?: boolean;
  readonly truncated?: boolean;
  readonly stdout?: string;
  readonly stderr?: string;
}

export interface ReviewCriteriaResult {
  readonly id: string;
  readonly passed: boolean;
  readonly complete: boolean;
  readonly note?: string;
}

export interface ReviewerResponse {
  readonly version: 1;
  readonly contractRevision: number;
  readonly contentDigest: string;
  readonly baseSha: string;
  readonly subjectDigest: string;
  readonly inputDigest: string;
  readonly verdict: ReviewVerdict;
  readonly criteria: readonly ReviewCriteriaResult[];
  readonly findings?: readonly string[];
}

export interface ReviewEvidenceRecord {
  readonly independent: boolean;
  readonly reviewerId: string;
  readonly reviewerAttemptId: string;
  readonly verdict: ReviewVerdict;
  readonly complete: boolean;
  readonly contractRevision: number;
  readonly contentDigest: string;
  readonly baseSha: string;
  readonly subjectDigest: string;
  readonly inputDigest: string;
  readonly criteria: readonly ReviewCriteriaResult[];
  readonly findings?: readonly string[];
}

export interface EvaluateEvidenceInput {
  readonly id: string;
  readonly loopId: string;
  readonly contract: GoalContract;
  readonly baseSha: string;
  readonly subjectDigest: string;
  readonly snapshotDigest: string;
  readonly current: boolean;
  readonly complete: boolean;
  readonly checks: readonly EvidenceCheckRecord[];
  readonly review?: ReviewEvidenceRecord | null;
  readonly workerAttemptId?: string;
  readonly workerId?: string;
  readonly targetCheckIds?: readonly string[];
}

export type EvidenceRejectionReason =
  | "INVALID_EVIDENCE"
  | "EMPTY_EVIDENCE"
  | "INCOMPLETE_EVIDENCE"
  | "STALE_EVIDENCE"
  | "CONTRACT_MISMATCH"
  | "MISSING_CHECK_EVIDENCE"
  | "CHECK_MISSING"
  | "CHECK_FAILED"
  | "CHECK_TIMEOUT"
  | "CHECK_SKIPPED"
  | "MISSING_ACCEPTANCE_EVIDENCE"
  | "UNMET_ACCEPTANCE"
  | "INVALID_ACCEPTANCE"
  | "MISSING_REVIEW"
  | "NON_INDEPENDENT_REVIEW"
  | "INCOMPLETE_REVIEW"
  | "REVIEW_REJECTED";

export interface EvidencePassed {
  readonly ok: true;
  readonly decision: "passed";
  readonly evidence: GoalEvidence;
  readonly acceptance: readonly GoalAcceptanceEvidence[];
  readonly checks: readonly GoalCheckEvidence[];
  readonly review: GoalReviewEvidence;
  readonly inputDigest: string;
}

export interface EvidenceRejected {
  readonly ok: false;
  readonly decision: "failed";
  readonly reason: EvidenceRejectionReason;
  readonly detail: string;
  readonly inputDigest?: string;
}

export type EvidenceEvaluation = EvidencePassed | EvidenceRejected;

export type ReviewerParseRejectionReason =
  | "INVALID_REVIEW"
  | "REVIEW_OVERFLOW";

export type ParseReviewerResponseResult =
  | { readonly ok: true; readonly response: ReviewerResponse }
  | {
    readonly ok: false;
    readonly reason: ReviewerParseRejectionReason;
    readonly detail: string;
  };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function canonical(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new RangeError("Invalid number");
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  throw new RangeError("Invalid canonical value");
}

function validBinding(binding: VerificationBinding): boolean {
  return isRecord(binding) &&
    isRecord(binding.contract) &&
    typeof binding.contract.revision === "number" &&
    typeof binding.contract.contentDigest === "string" &&
    DIGEST.test(binding.contract.contentDigest) &&
    typeof binding.baseSha === "string" && OBJECT_ID.test(binding.baseSha) &&
    typeof binding.subjectDigest === "string" && OBJECT_ID.test(binding.subjectDigest) &&
    typeof binding.snapshotDigest === "string" && DIGEST.test(binding.snapshotDigest);
}

function checkDefinition(check: CheckCommand): Record<string, unknown> {
  return {
    id: check.id,
    argv: [...check.argv],
    timeoutMs: check.timeoutMs,
  };
}

/** Binds one configured check result to contract, base, candidate and snapshot inputs. */
export function checkInputDigest(
  binding: VerificationBinding,
  check: CheckCommand,
  scope: EvidenceCheckScope,
): string {
  if (!validBinding(binding) || !isRecord(check)) {
    throw new RangeError("Invalid verification binding");
  }
  if (scope !== "targeted" && scope !== "full") {
    throw new RangeError("Invalid check scope");
  }
  return sha256(canonical({
    version: 1,
    kind: "looper.check-input",
    contractRevision: binding.contract.revision,
    contentDigest: binding.contract.contentDigest,
    baseSha: binding.baseSha,
    subjectDigest: binding.subjectDigest,
    snapshotDigest: binding.snapshotDigest,
    scope,
    check: checkDefinition(check),
  }));
}

/**
 * Binds reviewer output to the exact contract revision, candidate tree,
 * snapshot and configured acceptance/check definitions.
 */
export function verificationInputDigest(binding: VerificationBinding): string {
  if (!validBinding(binding)) throw new RangeError("Invalid verification binding");
  return sha256(canonical({
    version: 1,
    kind: "looper.verification-input",
    contractRevision: binding.contract.revision,
    contentDigest: binding.contract.contentDigest,
    baseSha: binding.baseSha,
    subjectDigest: binding.subjectDigest,
    snapshotDigest: binding.snapshotDigest,
    requiredAcceptanceIds: [...binding.contract.requiredAcceptanceIds],
    acceptance: binding.contract.acceptance.map((item) => ({
      id: item.id,
      statement: item.statement,
    })),
    checks: binding.contract.checks.map(checkDefinition),
    review: binding.contract.review,
  }));
}

/**
 * Binds the material worktree snapshot metadata (tracked, staged, unstaged
 * and untracked entries) to a stable daemon-computed digest.
 */
export function candidateSnapshotDigest(snapshot: unknown): string {
  return sha256(canonical(snapshot));
}

function safeText(value: unknown, maxBytes: number, allowEmpty = false): value is string {
  return typeof value === "string" &&
    (allowEmpty || value.length > 0) &&
    Buffer.byteLength(value, "utf8") <= maxBytes &&
    !CONTROL.test(value);
}

function parseCriteria(value: unknown): readonly ReviewCriteriaResult[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_REVIEWER_CRITERIA) {
    return undefined;
  }
  const result: ReviewCriteriaResult[] = [];
  for (const item of value) {
    if (!isRecord(item)) return undefined;
    for (const key of Object.keys(item)) {
      if (key !== "id" && key !== "passed" && key !== "complete" && key !== "note") {
        return undefined;
      }
    }
    if (typeof item.id !== "string" || !IDENTIFIER.test(item.id)) return undefined;
    if (typeof item.passed !== "boolean" || typeof item.complete !== "boolean") return undefined;
    if (item.note !== undefined &&
        !safeText(item.note, MAX_REVIEWER_NOTE_BYTES, true)) return undefined;
    result.push(Object.freeze({
      id: item.id,
      passed: item.passed,
      complete: item.complete,
      ...(item.note === undefined ? {} : { note: item.note }),
    }));
  }
  return Object.freeze(result);
}

function parseFindings(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_REVIEWER_FINDINGS) return undefined;
  const findings: string[] = [];
  for (const item of value) {
    if (!safeText(item, MAX_REVIEWER_FINDING_BYTES)) return undefined;
    findings.push(item);
  }
  return Object.freeze(findings);
}

/**
 * Parses reviewer handoff text strictly as untrusted data. It never executes
 * or interprets the text as control input and rejects malformed or oversized
 * responses.
 */
export function parseReviewerResponse(summary: unknown): ParseReviewerResponseResult {
  if (!safeText(summary, MAX_REVIEWER_SUMMARY_BYTES)) {
    return {
      ok: false,
      reason: "INVALID_REVIEW",
      detail: "Reviewer response is missing or invalid",
    };
  }
  const raw = summary.trim();
  if (!raw.startsWith("{") || !raw.endsWith("}")) {
    return {
      ok: false,
      reason: "INVALID_REVIEW",
      detail: "Reviewer response is not a JSON object",
    };
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_REVIEWER_SUMMARY_BYTES) {
    return { ok: false, reason: "REVIEW_OVERFLOW", detail: "Reviewer response is too large" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { ok: false, reason: "INVALID_REVIEW", detail: "Reviewer response is not valid JSON" };
  }
  if (!isRecord(parsed)) {
    return { ok: false, reason: "INVALID_REVIEW", detail: "Reviewer response is invalid" };
  }
  for (const key of Object.keys(parsed)) {
    if (![
      "version", "contractRevision", "contentDigest", "baseSha", "subjectDigest",
      "inputDigest", "verdict", "criteria", "findings",
    ].includes(key)) {
      return { ok: false, reason: "INVALID_REVIEW", detail: "Reviewer response has unknown fields" };
    }
  }
  if (parsed.version !== 1) {
    return { ok: false, reason: "INVALID_REVIEW", detail: "Unsupported reviewer response version" };
  }
  if (
    typeof parsed.contractRevision !== "number" ||
    !Number.isSafeInteger(parsed.contractRevision) || parsed.contractRevision < 1 ||
    typeof parsed.contentDigest !== "string" || !DIGEST.test(parsed.contentDigest) ||
    typeof parsed.baseSha !== "string" || !OBJECT_ID.test(parsed.baseSha) ||
    typeof parsed.subjectDigest !== "string" || !OBJECT_ID.test(parsed.subjectDigest) ||
    typeof parsed.inputDigest !== "string" || !DIGEST.test(parsed.inputDigest)
  ) {
    return { ok: false, reason: "INVALID_REVIEW", detail: "Reviewer response binding is invalid" };
  }
  if (parsed.verdict !== "approved" && parsed.verdict !== "rejected" &&
      parsed.verdict !== "inconclusive") {
    return { ok: false, reason: "INVALID_REVIEW", detail: "Invalid reviewer verdict" };
  }
  const criteria = parseCriteria(parsed.criteria);
  if (criteria === undefined) {
    return { ok: false, reason: "INVALID_REVIEW", detail: "Invalid reviewer criteria" };
  }
  const findings = parseFindings(parsed.findings);
  if (parsed.findings !== undefined && findings === undefined) {
    return { ok: false, reason: "INVALID_REVIEW", detail: "Invalid reviewer findings" };
  }
  return {
    ok: true,
    response: Object.freeze({
      version: 1,
      contractRevision: parsed.contractRevision,
      contentDigest: parsed.contentDigest,
      baseSha: parsed.baseSha,
      subjectDigest: parsed.subjectDigest,
      inputDigest: parsed.inputDigest,
      verdict: parsed.verdict,
      criteria,
      ...(findings === undefined ? {} : { findings }),
    }),
  };
}

function rejected(
  reason: EvidenceRejectionReason,
  detail: string,
  inputDigest?: string,
): EvidenceRejected {
  return Object.freeze({
    ok: false,
    decision: "failed",
    reason,
    detail,
    ...(inputDigest === undefined ? {} : { inputDigest }),
  });
}

function validateReviewShape(
  review: unknown,
): { readonly ok: true; readonly review: ReviewEvidenceRecord } |
  { readonly ok: false; readonly reason: EvidenceRejectionReason; readonly detail: string } {
  if (!isRecord(review)) return { ok: false, reason: "INVALID_EVIDENCE", detail: "Invalid review evidence" };
  if (typeof review.independent !== "boolean") {
    return { ok: false, reason: "INVALID_EVIDENCE", detail: "Invalid review independence flag" };
  }
  if (typeof review.reviewerId !== "string" || !safeText(review.reviewerId, 128)) {
    return { ok: false, reason: "INVALID_EVIDENCE", detail: "Invalid reviewer identity" };
  }
  if (typeof review.reviewerAttemptId !== "string" ||
      !IDENTIFIER.test(review.reviewerAttemptId)) {
    return { ok: false, reason: "INVALID_EVIDENCE", detail: "Invalid reviewer attempt identity" };
  }
  if (review.verdict !== "approved" && review.verdict !== "rejected" &&
      review.verdict !== "inconclusive") {
    return { ok: false, reason: "INVALID_EVIDENCE", detail: "Invalid review verdict" };
  }
  if (typeof review.complete !== "boolean") {
    return { ok: false, reason: "INVALID_EVIDENCE", detail: "Invalid review completeness" };
  }
  if (
    typeof review.contractRevision !== "number" ||
    !Number.isSafeInteger(review.contractRevision) ||
    typeof review.contentDigest !== "string" || !DIGEST.test(review.contentDigest) ||
    typeof review.baseSha !== "string" || !OBJECT_ID.test(review.baseSha) ||
    typeof review.subjectDigest !== "string" || !OBJECT_ID.test(review.subjectDigest) ||
    typeof review.inputDigest !== "string" || !DIGEST.test(review.inputDigest)
  ) {
    return { ok: false, reason: "INVALID_EVIDENCE", detail: "Invalid review binding" };
  }
  const criteria = parseCriteria(review.criteria);
  if (criteria === undefined) {
    return { ok: false, reason: "INVALID_EVIDENCE", detail: "Invalid review criteria" };
  }
  const findings = parseFindings(review.findings);
  if (review.findings !== undefined && findings === undefined) {
    return { ok: false, reason: "INVALID_EVIDENCE", detail: "Invalid review findings" };
  }
  return {
    ok: true,
    review: Object.freeze({
      independent: review.independent,
      reviewerId: review.reviewerId,
      reviewerAttemptId: review.reviewerAttemptId,
      verdict: review.verdict,
      complete: review.complete,
      contractRevision: review.contractRevision,
      contentDigest: review.contentDigest,
      baseSha: review.baseSha,
      subjectDigest: review.subjectDigest,
      inputDigest: review.inputDigest,
      criteria,
      ...(findings === undefined ? {} : { findings }),
    }),
  };
}

function validateCheckShape(
  value: unknown,
): { readonly ok: true; readonly check: EvidenceCheckRecord } |
  { readonly ok: false; readonly detail: string } {
  if (!isRecord(value)) return { ok: false, detail: "Invalid check evidence" };
  if (typeof value.id !== "string" || !IDENTIFIER.test(value.id)) {
    return { ok: false, detail: "Invalid check evidence id" };
  }
  if (value.scope !== "targeted" && value.scope !== "full") {
    return { ok: false, detail: "Invalid check evidence scope" };
  }
  if (value.status !== "passed" && value.status !== "failed" &&
      value.status !== "timeout" && value.status !== "missing" &&
      value.status !== "skipped") {
    return { ok: false, detail: "Invalid check evidence status" };
  }
  if (typeof value.complete !== "boolean") {
    return { ok: false, detail: "Invalid check completeness" };
  }
  if (
    typeof value.contractRevision !== "number" ||
    !Number.isSafeInteger(value.contractRevision) ||
    typeof value.contentDigest !== "string" || !DIGEST.test(value.contentDigest) ||
    typeof value.baseSha !== "string" || !OBJECT_ID.test(value.baseSha) ||
    typeof value.subjectDigest !== "string" || !OBJECT_ID.test(value.subjectDigest) ||
    typeof value.snapshotDigest !== "string" || !DIGEST.test(value.snapshotDigest) ||
    typeof value.inputDigest !== "string" || !DIGEST.test(value.inputDigest) ||
    typeof value.outputDigest !== "string" || !DIGEST.test(value.outputDigest)
  ) {
    return { ok: false, detail: "Invalid check evidence binding" };
  }
  if (value.exitCode !== undefined && value.exitCode !== null &&
      (typeof value.exitCode !== "number" || !Number.isSafeInteger(value.exitCode))) {
    return { ok: false, detail: "Invalid check exit code" };
  }
  for (const flag of ["timedOut", "missingBinary", "truncated"] as const) {
    if (value[flag] !== undefined && typeof value[flag] !== "boolean") {
      return { ok: false, detail: "Invalid check evidence flag" };
    }
  }
  for (const field of ["stdout", "stderr"] as const) {
    if (value[field] !== undefined && typeof value[field] !== "string") {
      return { ok: false, detail: "Invalid check evidence output" };
    }
  }
  return {
    ok: true,
    check: Object.freeze({
      id: value.id,
      scope: value.scope,
      status: value.status,
      complete: value.complete,
      contractRevision: value.contractRevision,
      contentDigest: value.contentDigest,
      baseSha: value.baseSha,
      subjectDigest: value.subjectDigest,
      snapshotDigest: value.snapshotDigest,
      inputDigest: value.inputDigest,
      outputDigest: value.outputDigest,
      ...(value.exitCode === undefined ? {} : { exitCode: value.exitCode as number | null }),
      ...(value.timedOut === undefined ? {} : { timedOut: value.timedOut as boolean }),
      ...(value.missingBinary === undefined
        ? {}
        : { missingBinary: value.missingBinary as boolean }),
      ...(value.truncated === undefined ? {} : { truncated: value.truncated as boolean }),
      ...(value.stdout === undefined ? {} : { stdout: value.stdout as string }),
      ...(value.stderr === undefined ? {} : { stderr: value.stderr as string }),
    }),
  };
}

function checkFailure(
  check: EvidenceCheckRecord,
  id: string,
): EvidenceRejected | undefined {
  if (!check.complete) {
    return rejected("INCOMPLETE_EVIDENCE", `Check ${check.id} did not complete`);
  }
  if (check.status === "passed") return undefined;
  if (check.status === "timeout") {
    return rejected("CHECK_TIMEOUT", `Check ${check.id} timed out`);
  }
  if (check.status === "missing" || check.missingBinary === true) {
    return rejected("CHECK_MISSING", `Check ${id} binary is missing`);
  }
  if (check.status === "skipped") {
    return rejected("CHECK_SKIPPED", `Check ${check.id} was skipped`);
  }
  return rejected("CHECK_FAILED", `Check ${check.id} failed`);
}

/**
 * Pure verification decision. It derives success only from current,
 * complete checks that bind the exact contract/base/candidate/snapshot and
 * check inputs, plus an independent bound review covering every required
 * acceptance criterion. Raw claims or shape-only status never pass.
 */
export function evaluateEvidence(input: EvaluateEvidenceInput): EvidenceEvaluation {
  if (!isRecord(input) || !isRecord(input.contract)) {
    return rejected("INVALID_EVIDENCE", "Invalid evidence input");
  }
  const contract = input.contract;
  const inputDigest = verificationInputDigest({
    contract,
    baseSha: input.baseSha,
    subjectDigest: input.subjectDigest,
    snapshotDigest: input.snapshotDigest,
  });
  if (typeof input.id !== "string" || !IDENTIFIER.test(input.id) ||
      typeof input.loopId !== "string" || !IDENTIFIER.test(input.loopId)) {
    return rejected("INVALID_EVIDENCE", "Invalid evidence identity", inputDigest);
  }
  if (!Number.isSafeInteger(contract.revision) || contract.revision < 1 ||
      typeof contract.contentDigest !== "string" || !DIGEST.test(contract.contentDigest)) {
    return rejected("INVALID_EVIDENCE", "Invalid contract binding", inputDigest);
  }
  if (typeof input.baseSha !== "string" || !OBJECT_ID.test(input.baseSha) ||
      typeof input.subjectDigest !== "string" || !OBJECT_ID.test(input.subjectDigest) ||
      typeof input.snapshotDigest !== "string" || !DIGEST.test(input.snapshotDigest)) {
    return rejected("INVALID_EVIDENCE", "Invalid candidate binding", inputDigest);
  }
  if (input.baseSha !== contract.baseSha) {
    return rejected("STALE_EVIDENCE", "Evidence base does not match the contract base", inputDigest);
  }
  if (input.current !== true) {
    return rejected("STALE_EVIDENCE", "Evidence is no longer current", inputDigest);
  }
  if (input.complete !== true) {
    return rejected("INCOMPLETE_EVIDENCE", "Evidence set is incomplete", inputDigest);
  }
  if (!Array.isArray(input.checks) || input.checks.length === 0) {
    return rejected("EMPTY_EVIDENCE", "No check evidence was recorded", inputDigest);
  }
  const contractChecks = new Map(contract.checks.map((check) => [check.id, check]));
  const contractAcceptance = new Map(contract.acceptance.map((item) => [item.id, item]));
  const targetIds = input.targetCheckIds === undefined
    ? [...contractChecks.keys()]
    : input.targetCheckIds;
  if (!Array.isArray(targetIds) || targetIds.length === 0) {
    return rejected("EMPTY_EVIDENCE", "No targeted checks were configured", inputDigest);
  }
  const targeted = new Set<string>();
  for (const id of targetIds) {
    if (typeof id !== "string" || !contractChecks.has(id)) {
      return rejected("INVALID_EVIDENCE", "Targeted check is not part of the contract", inputDigest);
    }
    targeted.add(id);
  }

  const binding: VerificationBinding = {
    contract,
    baseSha: input.baseSha,
    subjectDigest: input.subjectDigest,
    snapshotDigest: input.snapshotDigest,
  };
  const byScopeAndId = new Map<string, EvidenceCheckRecord>();
  for (const raw of input.checks) {
    const shape = validateCheckShape(raw);
    if (!shape.ok) return rejected("INVALID_EVIDENCE", shape.detail, inputDigest);
    const check = shape.check;
    const key = `${check.scope}:${check.id}`;
    if (byScopeAndId.has(key)) {
      return rejected("INVALID_EVIDENCE", `Duplicate check evidence ${key}`, inputDigest);
    }
    byScopeAndId.set(key, check);
    const definition = contractChecks.get(check.id);
    if (definition === undefined) {
      return rejected("INVALID_EVIDENCE", `Unknown check evidence id ${check.id}`, inputDigest);
    }
    if (check.scope === "targeted" && !targeted.has(check.id)) {
      return rejected("INVALID_EVIDENCE", `Unexpected targeted check evidence ${check.id}`, inputDigest);
    }
    if (
      check.contractRevision !== contract.revision ||
      check.contentDigest !== contract.contentDigest ||
      check.baseSha !== contract.baseSha ||
      check.subjectDigest !== input.subjectDigest ||
      check.snapshotDigest !== input.snapshotDigest ||
      check.inputDigest !== checkInputDigest(binding, definition, check.scope)
    ) {
      return rejected("STALE_EVIDENCE", `Check ${check.id} evidence is stale`, inputDigest);
    }
    const failure = checkFailure(check, check.id);
    if (failure !== undefined) return failure;
  }
  for (const id of targeted) {
    if (!byScopeAndId.has(`targeted:${id}`)) {
      return rejected("MISSING_CHECK_EVIDENCE", `Missing targeted check evidence for ${id}`, inputDigest);
    }
  }

  if (input.review === undefined || input.review === null) {
    return rejected("MISSING_REVIEW", "Independent review evidence is required", inputDigest);
  }
  const reviewShape = validateReviewShape(input.review);
  if (!reviewShape.ok) return rejected(reviewShape.reason, reviewShape.detail, inputDigest);
  const review = reviewShape.review;
  if (!review.independent) {
    return rejected("NON_INDEPENDENT_REVIEW", "Review must be independent", inputDigest);
  }
  if (
    (input.workerAttemptId !== undefined &&
      input.workerAttemptId === review.reviewerAttemptId) ||
    (input.workerId !== undefined && input.workerId === review.reviewerId)
  ) {
    return rejected("NON_INDEPENDENT_REVIEW", "Self-review cannot satisfy the review gate", inputDigest);
  }
  if (!review.complete) {
    return rejected("INCOMPLETE_REVIEW", "Review is incomplete", inputDigest);
  }
  if (
    review.contractRevision !== contract.revision ||
    review.contentDigest !== contract.contentDigest ||
    review.baseSha !== contract.baseSha ||
    review.subjectDigest !== input.subjectDigest ||
    review.inputDigest !== inputDigest
  ) {
    return rejected("STALE_EVIDENCE", "Review evidence is stale", inputDigest);
  }
  if (review.verdict === "rejected") {
    return rejected("REVIEW_REJECTED", "Independent reviewer rejected the candidate", inputDigest);
  }
  if (review.verdict === "inconclusive") {
    return rejected("INCOMPLETE_REVIEW", "Independent reviewer was inconclusive", inputDigest);
  }
  const criteria = new Map<string, ReviewCriteriaResult>();
  for (const item of review.criteria) {
    if (criteria.has(item.id)) {
      return rejected("INVALID_EVIDENCE", "Duplicate acceptance criterion response", inputDigest);
    }
    if (!contractAcceptance.has(item.id)) {
      return rejected("INVALID_ACCEPTANCE", `Unknown acceptance criterion ${item.id}`, inputDigest);
    }
    criteria.set(item.id, item);
  }
  for (const id of contract.requiredAcceptanceIds) {
    const item = criteria.get(id);
    if (item === undefined) {
      return rejected("MISSING_ACCEPTANCE_EVIDENCE", `Missing acceptance evidence for ${id}`, inputDigest);
    }
    if (!item.passed) {
      return rejected("UNMET_ACCEPTANCE", `Acceptance criterion ${id} was not met`, inputDigest);
    }
    if (!item.complete) {
      return rejected("INCOMPLETE_EVIDENCE", `Acceptance criterion ${id} is incomplete`, inputDigest);
    }
  }
  for (const item of criteria.values()) {
    if (!item.passed) {
      return rejected("UNMET_ACCEPTANCE", `Acceptance criterion ${item.id} was not met`, inputDigest);
    }
    if (!item.complete) {
      return rejected("INCOMPLETE_EVIDENCE", `Acceptance criterion ${item.id} is incomplete`, inputDigest);
    }
  }
  for (const id of contractChecks.keys()) {
    if (!byScopeAndId.has(`full:${id}`)) {
      return rejected("MISSING_CHECK_EVIDENCE", `Missing full check evidence for ${id}`, inputDigest);
    }
  }

  const checks: GoalCheckEvidence[] = [];
  for (const definition of contract.checks) {
    checks.push(Object.freeze({
      id: definition.id,
      status: "passed",
      complete: true,
    }));
  }
  const acceptance: GoalAcceptanceEvidence[] = [];
  for (const criterion of contract.acceptance) {
    const result = criteria.get(criterion.id);
    if (result === undefined) continue;
    acceptance.push(Object.freeze({
      id: criterion.id,
      passed: true,
      complete: true,
    }));
  }
  const goalReview: GoalReviewEvidence = Object.freeze({
    independent: true,
    reviewerId: review.reviewerId,
    verdict: "approved",
    complete: true,
  });
  const evidence: GoalEvidence = Object.freeze({
    id: input.id,
    loopId: input.loopId,
    source: "daemon",
    contractRevision: contract.revision,
    contentDigest: contract.contentDigest,
    baseSha: input.baseSha,
    subjectDigest: input.subjectDigest,
    current: true,
    complete: true,
    checks: Object.freeze(checks),
    acceptance: Object.freeze(acceptance),
    review: goalReview,
  });
  return Object.freeze({
    ok: true,
    decision: "passed",
    evidence,
    acceptance: evidence.acceptance,
    checks: evidence.checks,
    review: goalReview,
    inputDigest,
  });
}
