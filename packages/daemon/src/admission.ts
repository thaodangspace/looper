import {
  BUDGET_DIMENSIONS,
  BUDGET_LIMIT_KEYS,
  adjustOutstanding,
  checkBudgetFit,
  createBudgetAmounts,
  initialGoalState,
  normalizeAdmissionCaps,
  normalizeBudgetCaps,
  resolveCostReservation,
  transitionGoal,
  ZERO_BUDGET_AMOUNTS,
  ContractError,
  createGoalContract,
  type AdmissionCaps,
  type BudgetAmounts,
  type BudgetCapSet,
  type BudgetDimension,
  type BudgetLimits,
  type CostPricing,
  type GoalContract,
  type GoalContractInput,
  type GoalDesiredState,
  type GoalEvent,
  type GoalFact,
  type GoalObservedState,
  type GoalRejectionReason,
  type GoalState,
} from "@looper/core";
import type { EventInput } from "./storage/events.js";
import { redactText } from "./redaction.js";
import type { OutboxIntentInput } from "./storage/outbox.js";
import { assertId, canonicalJson, StorageInputError, type JsonValue } from "./storage/receipts.js";
import {
  WRITER_SLOT,
  type LeaseRecord,
} from "./storage/leases.js";
import {
  type AttemptFilter,
  type AttemptRecord,
  type AttemptRole,
  type ContractRecord,
  type LoopRecord,
  type RunProfileSnapshot,
  type RunRecord,
  type TaskRecord,
  type TaskStatus,
} from "./storage/loops.js";
import {
  type LedgerFilter,
  type LedgerTotals,
  type ReservationFilter,
  type ReservationRecord,
  type UsageCertainty,
  type UsageReceiptFilter,
  type UsageReceiptRecord,
} from "./storage/ledger.js";

export const DEFAULT_DOMAIN_READ_LIMIT = 100;
export const MAX_DOMAIN_READ_LIMIT = 500;
export const ATTEMPT_DISPATCH_KIND = "attempt.dispatch";
export const ATTEMPT_DISPATCH_PREFIX = "dispatch:";
export const LOOP_STATE_METADATA_PREFIX = "loop.state.";
const CONTROL_TEXT_REASON = /[\x00-\x1f\x7f]/;

export function loopStateMetadataKey(loopId: string): string {
  assertLoopId(loopId);
  const key = `${LOOP_STATE_METADATA_PREFIX}${loopId}`;
  if (key.length > 128) throw new StorageInputError("Invalid loop id for state metadata");
  return key;
}

export interface TransitionLoopInput {
  readonly loopId: string;
  readonly event: GoalEvent;
  readonly taskStatus?: TaskStatus;
  readonly runStatus?: RunRecord["status"];
}

export type TransitionLoopResult =
  | {
    readonly accepted: true;
    readonly loop: LoopRecord;
    readonly facts: readonly GoalFact[];
  }
  | {
    readonly accepted: false;
    readonly reason: GoalRejectionReason;
    readonly detail?: string;
    readonly currentRevision: number;
    readonly currentEpoch: number;
  };

export interface MarkLoopInterruptedInput {
  readonly loopId: string;
  readonly expectedRevision?: number;
  readonly expectedEpoch?: number;
  readonly reason: string;
  readonly taskStatus?: TaskStatus;
  readonly runStatus?: RunRecord["status"];
}

export type MarkLoopInterruptedResult =
  | { readonly accepted: true; readonly loop: LoopRecord }
  | {
    readonly accepted: false;
    readonly reason: "REVISION_CONFLICT" | "INVALID_TRANSITION";
    readonly currentRevision: number;
    readonly currentEpoch: number;
  };

export interface StartGoalInput {
  readonly loopId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly actor: "user";
  readonly contract: GoalContract;
  readonly confirmedDigest: string;
  readonly key?: string;
  readonly caps?: AdmissionCaps;
}

export interface StartGoalResult {
  readonly loopId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly revision: number;
  readonly contentDigest: string;
  readonly desired: GoalDesiredState;
  readonly observed: GoalObservedState;
  readonly loop: LoopRecord;
  readonly run: RunRecord;
  readonly task: TaskRecord;
}

export interface AttemptRequest {
  readonly iterations: number;
  readonly toolCalls: number;
  readonly durationMs: number;
  readonly costMicros: number;
}

export interface ReserveAttemptInput {
  readonly loopId: string;
  readonly expectedRevision: number;
  readonly expectedEpoch: number;
  readonly role: AttemptRole;
  readonly attemptId: string;
  readonly leaseId: string;
  readonly reservationId: string;
  readonly requested: AttemptRequest;
  readonly pricing: CostPricing;
}

export type AdmissionRejectionReason =
  | "LOOP_NOT_FOUND"
  | "REVISION_CONFLICT"
  | "NOT_RUNNING"
  | "EPOCH_CONFLICT"
  | "SLOT_BUSY"
  | "ATTEMPT_LIMIT"
  | "UNPRICED"
  | "LIMIT_EXCEEDED";

export type AdmissionConstraintScope = "contract" | "lifetime" | "global";

export interface AdmissionRejection {
  readonly accepted: false;
  readonly reason: AdmissionRejectionReason;
  readonly currentRevision?: number;
  readonly currentEpoch?: number;
  readonly dimension?: BudgetDimension;
  readonly scope?: AdmissionConstraintScope;
  readonly limit?: number;
  readonly required?: number;
}

export interface AttemptReserved {
  readonly accepted: true;
  readonly loop: LoopRecord;
  readonly task: TaskRecord;
  readonly attempt: AttemptRecord;
  readonly lease: LeaseRecord;
  readonly reservation: ReservationRecord;
  readonly dispatchKey: string;
}

export type ReserveAttemptResult = AttemptReserved | AdmissionRejection;

export interface ReleaseLeaseInput {
  readonly loopId: string;
  readonly attemptId: string;
  readonly leaseId?: string;
  readonly expectedEpoch: number;
}

export type ReleaseLeaseRejectionReason =
  | "LOOP_NOT_FOUND"
  | "LEASE_NOT_FOUND"
  | "EPOCH_CONFLICT"
  | "LEASE_NOT_ACTIVE";

export interface LeaseReleased {
  readonly accepted: true;
  readonly loop: LoopRecord;
  readonly lease: LeaseRecord;
}

export interface LeaseReleaseRejected {
  readonly accepted: false;
  readonly reason: ReleaseLeaseRejectionReason;
  readonly currentEpoch?: number;
}

export type ReleaseLeaseResult = LeaseReleased | LeaseReleaseRejected;

export interface UsageInput {
  readonly iterations?: number;
  readonly toolCalls?: number;
  readonly durationMs?: number;
  readonly costMicros?: number;
}

export type UsageDecision = "release";

export interface SettleUsageInput {
  readonly loopId: string;
  readonly attemptId: string;
  readonly providerAttemptId: string;
  readonly epoch: number;
  readonly usage: UsageInput | null;
  readonly certainty: UsageCertainty;
  readonly final: boolean;
  readonly decision?: UsageDecision;
}

export type UsageSettlementRejectionReason =
  | "UNKNOWN_ATTEMPT"
  | "MISSING_RESERVATION"
  | "DUPLICATE_CONFLICT";

export interface UsageSettlementRejected {
  readonly accepted: false;
  readonly reason: UsageSettlementRejectionReason;
}

export interface UsageSettled {
  readonly accepted: true;
  readonly duplicate: boolean;
  readonly reconciled: boolean;
  readonly stale: boolean;
  readonly decisionApplied: boolean;
  readonly staleDecision: boolean;
  readonly receipt: UsageReceiptRecord;
  readonly reservation: ReservationRecord;
  readonly loopRevision: number;
  readonly lease?: LeaseRecord;
}

export type SettleUsageResult = UsageSettled | UsageSettlementRejected;

export interface DomainReader {
  getLoop(loopId: string): LoopRecord | undefined;
  getLoopByContract(projectId: string, contentDigest: string): LoopRecord | undefined;
  listLoops(limit?: number): readonly LoopRecord[];
  getContract(loopId: string, revision?: number): ContractRecord | undefined;
  getRun(runId: string): RunRecord | undefined;
  getTask(taskId: string): TaskRecord | undefined;
  getTaskForLoop(loopId: string): TaskRecord | undefined;
  getAttempt(attemptId: string): AttemptRecord | undefined;
  listAttempts(filter?: AttemptFilter, limit?: number): readonly AttemptRecord[];
  countAttemptsForTask(taskId: string): number;
  nextAttemptOrdinal(taskId: string): number;
  getLease(leaseId: string): LeaseRecord | undefined;
  getLeaseForAttempt(attemptId: string): LeaseRecord | undefined;
  getActiveLease(): LeaseRecord | undefined;
  getReservation(reservationId: string): ReservationRecord | undefined;
  listReservations(filter?: ReservationFilter, limit?: number): readonly ReservationRecord[];
  getUsageReceipt(providerAttemptId: string): UsageReceiptRecord | undefined;
  listUsageReceipts(filter?: UsageReceiptFilter, limit?: number): readonly UsageReceiptRecord[];
  getLedgerTotals(filter?: LedgerFilter): LedgerTotals;
  getGlobalCaps(): BudgetCapSet;
}

export interface AdmissionOperations extends DomainReader {
  startGoal(input: StartGoalInput): StartGoalResult;
  reserveAttempt(input: ReserveAttemptInput): ReserveAttemptResult;
  settleUsage(input: SettleUsageInput): SettleUsageResult;
  releaseLease(input: ReleaseLeaseInput): ReleaseLeaseResult;
  transitionLoop(input: TransitionLoopInput): TransitionLoopResult;
  markLoopInterrupted(input: MarkLoopInterruptedInput): MarkLoopInterruptedResult;
  revokeActiveLease(loopId: string): LeaseRecord | null;
}

export interface AdmissionReadBackend {
  readonly loops: {
    getLoop(loopId: string): LoopRecord | undefined;
    getLoopByContract(projectId: string, contentDigest: string): LoopRecord | undefined;
    listLoops(limit: number): LoopRecord[];
    getContract(loopId: string, revision: number): ContractRecord | undefined;
    getRun(runId: string): RunRecord | undefined;
    getTask(taskId: string): TaskRecord | undefined;
    getTaskForLoop(loopId: string): TaskRecord | undefined;
    getAttempt(attemptId: string): AttemptRecord | undefined;
    listAttempts(filter: AttemptFilter, limit: number): AttemptRecord[];
    countAttemptsForTask(taskId: string): number;
    nextAttemptOrdinal(taskId: string): number;
  };
  readonly leases: {
    get(leaseId: string): LeaseRecord | undefined;
    getByAttempt(attemptId: string): LeaseRecord | undefined;
    getActive(): LeaseRecord | undefined;
  };
  readonly ledger: {
    getReservation(reservationId: string): ReservationRecord | undefined;
    getReservationByAttempt(attemptId: string): ReservationRecord | undefined;
    listReservations(filter: ReservationFilter, limit: number): ReservationRecord[];
    getReceipt(providerAttemptId: string): UsageReceiptRecord | undefined;
    listReceipts(filter: UsageReceiptFilter, limit: number): UsageReceiptRecord[];
    countUncertainReceipts(reservationId: string): number;
    totals(filter: LedgerFilter): LedgerTotals;
    getGlobalCaps(): BudgetCapSet;
  };
}

export interface AdmissionBackend extends AdmissionReadBackend {
  now(): string;
  getMetadata(key: string): string | undefined;
  setMetadata(key: string, value: string): void;
  readonly storeRevision: number;
  readonly loops: AdmissionReadBackend["loops"] & {
    insertLoop(record: LoopRecord): void;
    updateLoop(record: LoopRecord): void;
    insertContract(record: ContractRecord): void;
    insertRun(record: RunRecord): void;
    insertTask(record: TaskRecord): void;
    updateTaskStatus(taskId: string, status: TaskStatus, updatedAt: string): void;
    updateRunStatus(runId: string, status: RunRecord["status"], updatedAt: string): void;
    insertAttempt(record: AttemptRecord): void;
  };
  readonly leases: AdmissionReadBackend["leases"] & {
    insert(record: LeaseRecord): void;
    release(leaseId: string, releasedAt: string): void;
    revoke(leaseId: string, revokedAt: string): void;
  };
  readonly ledger: AdmissionReadBackend["ledger"] & {
    insertReservation(record: ReservationRecord): void;
    updateReservation(record: ReservationRecord): void;
    insertReceipt(record: UsageReceiptRecord): void;
    updateReceipt(record: UsageReceiptRecord): void;
    setGlobalCaps(caps: BudgetCapSet, updatedAt: string): void;
  };
  emit(event: EventInput): void;
  enqueue(intent: OutboxIntentInput): void;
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

function assertLoopId(value: unknown): string {
  assertId(value, "loop id");
  if (value.length > 96) throw new StorageInputError("Invalid loop id");
  return value;
}

function readLimit(limit: unknown): number {
  if (limit === undefined) return DEFAULT_DOMAIN_READ_LIMIT;
  if (
    typeof limit !== "number" || !Number.isSafeInteger(limit) ||
    limit < 1 || limit > MAX_DOMAIN_READ_LIMIT
  ) {
    throw new StorageInputError("Invalid read limit");
  }
  return limit;
}

function readFilter<T extends object>(
  value: unknown,
  allowed: readonly string[],
): T {
  if (value === undefined) return {} as T;
  const record = assertObject(value, "filter", allowed);
  for (const key of allowed) {
    if (record[key] !== undefined) assertId(record[key], key);
  }
  return record as T;
}

function validateAttemptFilter(value: unknown): AttemptFilter {
  return readFilter<AttemptFilter>(value, ["loopId", "taskId"]);
}

function validateReservationFilter(value: unknown): ReservationFilter {
  return readFilter<ReservationFilter>(value, ["loopId", "attemptId", "taskId"]);
}

function validateReceiptFilter(value: unknown): UsageReceiptFilter {
  return readFilter<UsageReceiptFilter>(value, ["loopId", "attemptId", "reservationId"]);
}

function validateLedgerFilter(value: unknown): LedgerFilter {
  return readFilter<LedgerFilter>(value, ["loopId"]);
}

function compactJson(values: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function amountsData(amounts: BudgetAmounts): Record<string, number> {
  return {
    attempts: amounts.attempts,
    iterations: amounts.iterations,
    toolCalls: amounts.toolCalls,
    durationMs: amounts.durationMs,
    costMicros: amounts.costMicros,
  };
}

function usageAmountsData(amounts: BudgetAmounts): Record<string, number> {
  return {
    iterations: amounts.iterations,
    toolCalls: amounts.toolCalls,
    durationMs: amounts.durationMs,
    costMicros: amounts.costMicros,
  };
}

function sameUsage(a: BudgetAmounts, b: BudgetAmounts): boolean {
  return a.iterations === b.iterations &&
    a.toolCalls === b.toolCalls &&
    a.durationMs === b.durationMs &&
    a.costMicros === b.costMicros;
}

function canonicalContract(contract: unknown): GoalContract {
  const record = assertObject(contract, "goal contract");
  let canonical: GoalContract;
  try {
    canonical = createGoalContract({
      revision: record.revision,
      source: record.source,
      goal: record.goal,
      acceptance: record.acceptance,
      checks: record.checks,
      review: record.review,
      policy: record.policy,
      limits: record.limits,
      model: record.model,
      project: record.project,
      baseSha: record.baseSha,
      excludedDirtyPaths: record.excludedDirtyPaths,
    } as GoalContractInput);
  } catch (error) {
    if (error instanceof ContractError) {
      throw new StorageInputError("Invalid goal contract");
    }
    throw error;
  }
  if (record.contentDigest !== canonical.contentDigest) {
    throw new StorageInputError("Goal contract digest does not match canonical content");
  }
  return canonical;
}

function profileSnapshot(contract: GoalContract): RunProfileSnapshot {
  return {
    provider: contract.model.provider,
    model: contract.model.model,
    limits: {
      maxAttempts: contract.limits.maxAttempts,
      maxIterations: contract.limits.maxIterations,
      maxToolCalls: contract.limits.maxToolCalls,
      maxDurationMs: contract.limits.maxDurationMs,
      maxCostMicros: contract.limits.maxCostMicros,
    },
  };
}

function createReader(backend: AdmissionReadBackend): DomainReader {
  return {
    getLoop(loopId) {
      return backend.loops.getLoop(assertLoopId(loopId));
    },
    getLoopByContract(projectId, contentDigest) {
      assertId(projectId, "project id");
      if (typeof contentDigest !== "string" || !/^[0-9a-f]{64}$/.test(contentDigest)) {
        throw new StorageInputError("Invalid content digest");
      }
      return backend.loops.getLoopByContract(projectId, contentDigest);
    },
    listLoops(limit) {
      return backend.loops.listLoops(readLimit(limit));
    },
    getContract(loopId, revision) {
      const id = assertLoopId(loopId);
      if (revision === undefined) {
        const loop = backend.loops.getLoop(id);
        if (loop === undefined) return undefined;
        return backend.loops.getContract(id, loop.contractRevision);
      }
      return backend.loops.getContract(id, assertPositiveInt(revision, "contract revision"));
    },
    getRun(runId) {
      assertId(runId, "run id");
      return backend.loops.getRun(runId);
    },
    getTask(taskId) {
      assertId(taskId, "task id");
      return backend.loops.getTask(taskId);
    },
    getTaskForLoop(loopId) {
      return backend.loops.getTaskForLoop(assertLoopId(loopId));
    },
    getAttempt(attemptId) {
      assertId(attemptId, "attempt id");
      return backend.loops.getAttempt(attemptId);
    },
    listAttempts(filter, limit) {
      return backend.loops.listAttempts(validateAttemptFilter(filter), readLimit(limit));
    },
    countAttemptsForTask(taskId) {
      assertId(taskId, "task id");
      return backend.loops.countAttemptsForTask(taskId);
    },
    nextAttemptOrdinal(taskId) {
      assertId(taskId, "task id");
      return backend.loops.nextAttemptOrdinal(taskId);
    },
    getLease(leaseId) {
      assertId(leaseId, "lease id");
      return backend.leases.get(leaseId);
    },
    getLeaseForAttempt(attemptId) {
      assertId(attemptId, "attempt id");
      return backend.leases.getByAttempt(attemptId);
    },
    getActiveLease() {
      return backend.leases.getActive();
    },
    getReservation(reservationId) {
      assertId(reservationId, "reservation id");
      return backend.ledger.getReservation(reservationId);
    },
    listReservations(filter, limit) {
      return backend.ledger.listReservations(
        validateReservationFilter(filter),
        readLimit(limit),
      );
    },
    getUsageReceipt(providerAttemptId) {
      assertId(providerAttemptId, "provider attempt id");
      return backend.ledger.getReceipt(providerAttemptId);
    },
    listUsageReceipts(filter, limit) {
      return backend.ledger.listReceipts(validateReceiptFilter(filter), readLimit(limit));
    },
    getLedgerTotals(filter) {
      return backend.ledger.totals(validateLedgerFilter(filter));
    },
    getGlobalCaps() {
      return backend.ledger.getGlobalCaps();
    },
  };
}

/** Typed read operations shared by Store and transaction contexts. */
export function createDomainReader(backend: AdmissionReadBackend): DomainReader {
  return createReader(backend);
}

const GOAL_EXTRA_KEYS = [
  "confirmation", "waiting", "blocked", "stop", "candidate", "lastEvidence", "completion",
] as const;

function stateExtras(state: GoalState): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  for (const key of GOAL_EXTRA_KEYS) {
    const value = state[key];
    if (value === undefined) continue;
    if (key === "confirmation" && isRecord(value)) {
      // The mutation key may bear a secret and is never persisted in loop
      // state metadata; actor and content digest retain the authorization.
      const source = value as Record<string, unknown>;
      const confirmation: Record<string, unknown> = {};
      if (source.actor !== undefined) confirmation.actor = source.actor;
      if (source.contentDigest !== undefined) {
        confirmation.contentDigest = source.contentDigest;
      }
      extras[key] = confirmation;
    } else {
      extras[key] = value;
    }
  }
  extras.fencedEffects = [...state.fencedEffects];
  return extras;
}

function writeGoalStateExtras(backend: AdmissionBackend, state: GoalState): void {
  backend.setMetadata(
    loopStateMetadataKey(state.loopId),
    canonicalJson(stateExtras(state)),
  );
}

function readGoalStateExtras(
  backend: AdmissionBackend,
  loopId: string,
): Partial<GoalState> {
  const raw = backend.getMetadata(loopStateMetadataKey(loopId));
  if (raw === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new StorageInputError("Stored loop state is invalid");
  }
  if (!isRecord(parsed)) throw new StorageInputError("Stored loop state is invalid");
  const extras: Record<string, unknown> = {};
  for (const key of GOAL_EXTRA_KEYS) {
    if (parsed[key] !== undefined) extras[key] = parsed[key];
  }
  if (Array.isArray(parsed.fencedEffects)) extras.fencedEffects = parsed.fencedEffects;
  return extras as Partial<GoalState>;
}

function goalStateForLoop(backend: AdmissionBackend, loop: LoopRecord): GoalState {
  const contractRecord = backend.loops.getContract(loop.loopId, loop.contractRevision);
  if (contractRecord === undefined) throw new StorageInputError("Loop contract is missing");
  const extras = readGoalStateExtras(backend, loop.loopId);
  return {
    loopId: loop.loopId,
    revision: loop.revision,
    contract: contractRecord.contract,
    desired: loop.desired,
    observed: loop.observed,
    ...extras,
    fencedEffects: Array.isArray(extras.fencedEffects) ? extras.fencedEffects : [],
  } as GoalState;
}

function applyTaskAndRunStatus(
  backend: AdmissionBackend,
  loopId: string,
  timestamp: string,
  input: { readonly taskStatus?: TaskStatus; readonly runStatus?: RunRecord["status"] },
): void {
  if (input.taskStatus === undefined && input.runStatus === undefined) return;
  const task = backend.loops.getTaskForLoop(loopId);
  if (task === undefined) throw new StorageInputError("Goal loop task is missing");
  if (input.taskStatus !== undefined) {
    backend.loops.updateTaskStatus(task.taskId, input.taskStatus, timestamp);
  }
  if (input.runStatus !== undefined) {
    backend.loops.updateRunStatus(task.runId, input.runStatus, timestamp);
  }
}

function compactEventData(values: Record<string, unknown>): JsonValue {
  return JSON.parse(canonicalJson(compactJson(values))) as JsonValue;
}

function transitionLoop(
  backend: AdmissionBackend,
  input: TransitionLoopInput,
): TransitionLoopResult {
  const record = assertObject(input, "transition loop input", [
    "loopId", "event", "taskStatus", "runStatus",
  ]);
  const loopId = assertLoopId(record.loopId);
  if (!isRecord(record.event)) throw new StorageInputError("Invalid goal event");
  const loop = backend.loops.getLoop(loopId);
  if (loop === undefined) throw new StorageInputError("Loop was not found");
  const state = goalStateForLoop(backend, loop);
  const transition = transitionGoal(state, record.event as unknown as GoalEvent);
  if (!transition.accepted) {
    return {
      accepted: false,
      reason: transition.reason ?? "INVALID_EVENT",
      ...(transition.detail === undefined ? {} : { detail: transition.detail }),
      currentRevision: loop.revision,
      currentEpoch: loop.epoch,
    };
  }
  const timestamp = backend.now();
  const updatedLoop: LoopRecord = {
    ...loop,
    desired: transition.state.desired,
    observed: transition.state.observed,
    revision: transition.state.revision,
    updatedAt: timestamp,
  };
  backend.loops.updateLoop(updatedLoop);
  writeGoalStateExtras(backend, transition.state);
  applyTaskAndRunStatus(backend, loopId, timestamp, {
    ...(record.taskStatus === undefined ? {} : { taskStatus: record.taskStatus as TaskStatus }),
    ...(record.runStatus === undefined
      ? {}
      : { runStatus: record.runStatus as RunRecord["status"] }),
  });
  const event = record.event as unknown as GoalEvent;
  for (const fact of transition.facts) {
    const type = fact.type === "candidate.handoff" ? "worker.handoff" : fact.type;
    backend.emit({
      type,
      correlationId: loopId,
      causationId: loopId,
      data: compactEventData({
        ...fact,
        ...(event.type === "worker.handoff"
          ? {
            candidateDigest: event.candidateDigest,
            claimedSuccess: event.claimedSuccess,
          }
          : {}),
        ...(event.type === "goal.block" ? { reason: event.reason } : {}),
      }),
    });
  }
  for (const effect of transition.effects) {
    backend.enqueue({
      key: effect.key,
      kind: effect.kind,
      payload: JSON.parse(canonicalJson(effect.payload)) as JsonValue,
    });
  }
  return { accepted: true, loop: updatedLoop, facts: transition.facts };
}

function markLoopInterrupted(
  backend: AdmissionBackend,
  input: MarkLoopInterruptedInput,
): MarkLoopInterruptedResult {
  const record = assertObject(input, "mark loop interrupted input", [
    "loopId", "expectedRevision", "expectedEpoch", "reason", "taskStatus", "runStatus",
  ]);
  const loopId = assertLoopId(record.loopId);
  if (typeof record.reason !== "string" || record.reason.trim().length === 0 ||
      record.reason.length > 4096 || CONTROL_TEXT_REASON.test(record.reason)) {
    throw new StorageInputError("Invalid loop interruption reason");
  }
  const reason = redactText(record.reason).replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 1024);
  if (reason.length === 0) throw new StorageInputError("Invalid loop interruption reason");
  const loop = backend.loops.getLoop(loopId);
  if (loop === undefined) throw new StorageInputError("Loop was not found");
  const expectedRevision = record.expectedRevision === undefined
    ? undefined
    : assertNonNegativeInt(record.expectedRevision, "expected revision");
  const expectedEpoch = record.expectedEpoch === undefined
    ? undefined
    : assertNonNegativeInt(record.expectedEpoch, "expected epoch");
  if (expectedRevision !== undefined && expectedRevision !== loop.revision) {
    return {
      accepted: false,
      reason: "REVISION_CONFLICT",
      currentRevision: loop.revision,
      currentEpoch: loop.epoch,
    };
  }
  if (expectedEpoch !== undefined && expectedEpoch !== loop.epoch) {
    return {
      accepted: false,
      reason: "INVALID_TRANSITION",
      currentRevision: loop.revision,
      currentEpoch: loop.epoch,
    };
  }
  if (loop.observed === "completed" || loop.observed === "stopped" ||
      loop.observed === "blocked") {
    return { accepted: true, loop };
  }
  const state = goalStateForLoop(backend, loop);
  const newRevision = loop.revision + 1;
  if (!Number.isSafeInteger(newRevision)) {
    throw new StorageInputError("Loop revision overflow");
  }
  const nextState: GoalState = {
    ...state,
    revision: newRevision,
    observed: "blocked",
    blocked: Object.freeze({ reason }),
    waiting: undefined,
  };
  const timestamp = backend.now();
  const updatedLoop: LoopRecord = {
    ...loop,
    observed: "blocked",
    revision: newRevision,
    updatedAt: timestamp,
  };
  backend.loops.updateLoop(updatedLoop);
  writeGoalStateExtras(backend, nextState);
  applyTaskAndRunStatus(backend, loopId, timestamp, {
    ...(record.taskStatus === undefined ? {} : { taskStatus: record.taskStatus as TaskStatus }),
    ...(record.runStatus === undefined
      ? {}
      : { runStatus: record.runStatus as RunRecord["status"] }),
  });
  backend.emit({
    type: "loop.interrupted",
    correlationId: loopId,
    causationId: loopId,
    data: compactEventData({
      loopId,
      revision: newRevision,
      desired: loop.desired,
      observed: "blocked",
      reason,
    }),
  });
  return { accepted: true, loop: updatedLoop };
}

function revokeActiveLease(backend: AdmissionBackend, loopIdInput: string): LeaseRecord | null {
  const loopId = assertLoopId(loopIdInput);
  const active = backend.leases.getActive();
  if (active === undefined || active.loopId !== loopId) return null;
  const timestamp = backend.now();
  backend.leases.revoke(active.leaseId, timestamp);
  const revoked: LeaseRecord = {
    ...active,
    status: "revoked",
    releasedAt: timestamp,
  };
  backend.emit({
    type: "lease.revoked",
    correlationId: active.leaseId,
    causationId: loopId,
    data: compactEventData({
      loopId,
      taskId: active.taskId,
      attemptId: active.attemptId,
      leaseId: active.leaseId,
      epoch: active.epoch,
    }),
  });
  return revoked;
}

function emitRejected(
  backend: AdmissionBackend,
  type: string,
  correlationId: string,
  causationId: string,
  data: Record<string, unknown>,
): void {
  backend.emit({
    type,
    correlationId,
    causationId,
    data: compactJson(data) as JsonValue,
  });
}

function mergeGlobalCaps(
  existing: BudgetCapSet,
  requested: BudgetCapSet,
): { readonly caps: BudgetCapSet; readonly changed: boolean } {
  const merged: Partial<Record<keyof BudgetLimits, number>> = { ...existing };
  let changed = false;
  for (const dimension of BUDGET_DIMENSIONS) {
    const key = BUDGET_LIMIT_KEYS[dimension];
    const requestedLimit = requested[key];
    if (requestedLimit === undefined) continue;
    const current = existing[key];
    if (current !== undefined && requestedLimit > current) {
      throw new StorageInputError("Global budget caps cannot be relaxed");
    }
    if (current === undefined || requestedLimit < current) {
      merged[key] = requestedLimit;
      changed = true;
    }
  }
  return { caps: normalizeBudgetCaps(merged), changed };
}

function startGoal(backend: AdmissionBackend, input: StartGoalInput): StartGoalResult {
  const record = assertObject(input, "start goal input", [
    "loopId", "runId", "taskId", "actor", "contract", "confirmedDigest", "key", "caps",
  ]);
  const loopId = assertLoopId(record.loopId);
  assertId(record.runId, "run id");
  assertId(record.taskId, "task id");
  if (record.actor !== "user") throw new StorageInputError("Only a user can start a goal");
  const contract = canonicalContract(record.contract);
  if (typeof record.confirmedDigest !== "string" ||
      record.confirmedDigest !== contract.contentDigest) {
    throw new StorageInputError("Confirmation does not match resolved goal contract");
  }
  const key = record.key === undefined ? undefined : record.key;
  if (key !== undefined) assertId(key, "confirmation key");
  let caps: AdmissionCaps;
  try {
    caps = normalizeAdmissionCaps(record.caps);
  } catch {
    throw new StorageInputError("Invalid admission caps");
  }
  const globalInstall = mergeGlobalCaps(
    backend.ledger.getGlobalCaps(),
    caps.global ?? {},
  );
  if (backend.loops.getLoop(loopId) !== undefined) {
    throw new StorageInputError("Loop already exists");
  }
  if (backend.loops.getRun(record.runId as string) !== undefined) {
    throw new StorageInputError("Run already exists");
  }
  if (backend.loops.getTask(record.taskId as string) !== undefined) {
    throw new StorageInputError("Task already exists");
  }
  const initial = initialGoalState(loopId, contract);
  let transition;
  try {
    // The caller mutation key is receipt identity only. It is deliberately
    // not carried into goal state, metadata or event correlations, where
    // it could persist as a secret-bearing correlation.
    transition = transitionGoal(initial, {
      type: "goal.confirm",
      actor: "user",
      expectedRevision: 0,
      confirmedDigest: record.confirmedDigest,
    } as GoalEvent);
  } catch {
    throw new StorageInputError("Invalid goal confirmation");
  }
  if (!transition.accepted) {
    throw new StorageInputError("Goal confirmation was rejected");
  }
  const state = transition.state;
  const timestamp = backend.now();
  const loop: LoopRecord = {
    loopId,
    projectId: contract.project.projectId,
    projectRoot: contract.project.root,
    mode: "goal",
    desired: state.desired,
    observed: state.observed,
    revision: state.revision,
    contractRevision: contract.revision,
    contentDigest: contract.contentDigest,
    epoch: 0,
    caps: caps.lifetime === undefined ? {} : { lifetime: caps.lifetime },
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const contractRecord: ContractRecord = {
    loopId,
    revision: contract.revision,
    contentDigest: contract.contentDigest,
    contract,
    actor: "user",
    createdAt: timestamp,
  };
  const profile = profileSnapshot(contract);
  const run: RunRecord = {
    runId: record.runId as string,
    loopId,
    contractRevision: contract.revision,
    contentDigest: contract.contentDigest,
    actor: "user",
    baseRevision: backend.storeRevision,
    baseSha: contract.baseSha,
    profile,
    status: "queued",
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const task: TaskRecord = {
    taskId: record.taskId as string,
    loopId,
    runId: run.runId,
    ordinal: 1,
    kind: "goal",
    status: "pending",
    required: true,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  if (globalInstall.changed) {
    backend.ledger.setGlobalCaps(globalInstall.caps, timestamp);
  }
  backend.loops.insertLoop(loop);
  backend.loops.insertContract(contractRecord);
  backend.loops.insertRun(run);
  backend.loops.insertTask(task);
  writeGoalStateExtras(backend, state);
  backend.emit({
    type: "goal.confirmed",
    correlationId: loopId,
    causationId: loopId,
    data: {
      loopId,
      runId: run.runId,
      taskId: task.taskId,
      revision: loop.revision,
      contractRevision: contract.revision,
      contentDigest: contract.contentDigest,
      actor: "user",
      baseRevision: run.baseRevision,
      baseSha: run.baseSha,
      profile: {
        provider: profile.provider,
        model: profile.model,
      },
    },
  });
  for (const effect of transition.effects) {
    backend.enqueue({
      key: effect.key,
      kind: effect.kind,
      payload: JSON.parse(canonicalJson(effect.payload)) as JsonValue,
    });
  }
  return {
    loopId,
    runId: run.runId,
    taskId: task.taskId,
    revision: loop.revision,
    contentDigest: loop.contentDigest,
    desired: loop.desired,
    observed: loop.observed,
    loop,
    run,
    task,
  };
}

function reserveRejection(
  backend: AdmissionBackend,
  input: ReserveAttemptInput,
  reason: AdmissionRejectionReason,
  extras: {
    readonly currentRevision?: number;
    readonly currentEpoch?: number;
    readonly dimension?: BudgetDimension;
    readonly scope?: AdmissionConstraintScope;
    readonly limit?: number;
    readonly required?: number;
  } = {},
): AdmissionRejection {
  const result: AdmissionRejection = {
    accepted: false,
    reason,
    ...(extras.currentRevision === undefined
      ? {}
      : { currentRevision: extras.currentRevision }),
    ...(extras.currentEpoch === undefined ? {} : { currentEpoch: extras.currentEpoch }),
    ...(extras.dimension === undefined ? {} : { dimension: extras.dimension }),
    ...(extras.scope === undefined ? {} : { scope: extras.scope }),
    ...(extras.limit === undefined ? {} : { limit: extras.limit }),
    ...(extras.required === undefined ? {} : { required: extras.required }),
  };
  emitRejected(backend, "admission.rejected", input.attemptId, input.loopId, {
    loopId: input.loopId,
    attemptId: input.attemptId,
    role: input.role,
    reason,
    currentRevision: extras.currentRevision,
    currentEpoch: extras.currentEpoch,
    dimension: extras.dimension,
    scope: extras.scope,
    limit: extras.limit,
    required: extras.required,
  });
  return result;
}

function readRequested(value: unknown): AttemptRequest {
  const record = assertObject(value, "requested budget", [
    "iterations", "toolCalls", "durationMs", "costMicros",
  ]);
  for (const key of ["iterations", "toolCalls", "durationMs", "costMicros"]) {
    if (!Object.hasOwn(record, key)) throw new StorageInputError(`Missing ${key}`);
  }
  return {
    iterations: assertPositiveInt(record.iterations, "requested iterations"),
    toolCalls: assertNonNegativeInt(record.toolCalls, "requested tool calls"),
    durationMs: assertPositiveInt(record.durationMs, "requested duration"),
    costMicros: assertNonNegativeInt(record.costMicros, "requested cost"),
  };
}

function reserveAttempt(
  backend: AdmissionBackend,
  input: ReserveAttemptInput,
): ReserveAttemptResult {
  const record = assertObject(input, "reserve attempt input", [
    "loopId", "expectedRevision", "expectedEpoch", "role", "attemptId",
    "leaseId", "reservationId", "requested", "pricing",
  ]);
  const loopId = assertLoopId(record.loopId);
  const attemptId = record.attemptId;
  assertId(attemptId, "attempt id");
  if (ATTEMPT_DISPATCH_PREFIX.length + attemptId.length > 128) {
    throw new StorageInputError("Invalid attempt id for dispatch key");
  }
  assertId(record.leaseId, "lease id");
  assertId(record.reservationId, "reservation id");
  if (record.role !== "worker" && record.role !== "reviewer") {
    throw new StorageInputError("Invalid attempt role");
  }
  const role = record.role;
  const expectedRevision = assertNonNegativeInt(record.expectedRevision, "expected revision");
  const expectedEpoch = assertNonNegativeInt(record.expectedEpoch, "expected epoch");
  const requestedInput = readRequested(record.requested);
  const validated: ReserveAttemptInput = {
    loopId,
    expectedRevision,
    expectedEpoch,
    role,
    attemptId,
    leaseId: record.leaseId as string,
    reservationId: record.reservationId as string,
    requested: requestedInput,
    pricing: record.pricing as CostPricing,
  };
  const loop = backend.loops.getLoop(loopId);
  if (loop === undefined) return reserveRejection(backend, validated, "LOOP_NOT_FOUND");
  if (loop.revision !== expectedRevision) {
    return reserveRejection(backend, validated, "REVISION_CONFLICT", {
      currentRevision: loop.revision,
    });
  }
  if (loop.desired !== "running" || loop.observed !== "active") {
    return reserveRejection(backend, validated, "NOT_RUNNING", {
      currentRevision: loop.revision,
      currentEpoch: loop.epoch,
    });
  }
  if (loop.epoch !== expectedEpoch) {
    return reserveRejection(backend, validated, "EPOCH_CONFLICT", {
      currentEpoch: loop.epoch,
    });
  }
  if (backend.leases.getActive() !== undefined) {
    return reserveRejection(backend, validated, "SLOT_BUSY");
  }
  const contractRecord = backend.loops.getContract(loopId, loop.contractRevision);
  if (contractRecord === undefined) {
    throw new StorageInputError("Loop contract is missing");
  }
  const storedContract = canonicalContract(contractRecord.contract);
  if (storedContract.contentDigest !== loop.contentDigest) {
    throw new StorageInputError("Loop contract digest is inconsistent");
  }
  if (backend.loops.getAttempt(attemptId) !== undefined) {
    throw new StorageInputError("Attempt id already exists");
  }
  if (backend.leases.get(validated.leaseId) !== undefined ||
      backend.ledger.getReservation(validated.reservationId) !== undefined) {
    throw new StorageInputError("Reservation or lease id already exists");
  }
  const task = backend.loops.getTaskForLoop(loopId);
  if (task === undefined) throw new StorageInputError("Goal loop task is missing");
  if (backend.loops.countAttemptsForTask(task.taskId) >= storedContract.limits.maxAttempts) {
    return reserveRejection(backend, validated, "ATTEMPT_LIMIT");
  }
  const ordinal = backend.loops.nextAttemptOrdinal(task.taskId);
  if (ordinal > storedContract.limits.maxAttempts) {
    return reserveRejection(backend, validated, "ATTEMPT_LIMIT");
  }
  let cost;
  try {
    cost = resolveCostReservation({
      pricing: record.pricing,
      requestedCostMicros: requestedInput.costMicros,
    });
  } catch {
    throw new StorageInputError("Invalid cost pricing");
  }
  if (!cost.ok) return reserveRejection(backend, validated, "UNPRICED");
  const requested = createBudgetAmounts({
    attempts: 1,
    iterations: requestedInput.iterations,
    toolCalls: requestedInput.toolCalls,
    durationMs: requestedInput.durationMs,
    costMicros: cost.reservation.costMicros,
  });
  const loopTotals = backend.ledger.totals({ loopId });
  const contractFit = checkBudgetFit({
    spent: loopTotals.spent,
    outstanding: loopTotals.outstanding,
    requested,
    limits: {
      maxAttempts: storedContract.limits.maxAttempts,
      maxIterations: storedContract.limits.maxIterations,
      maxToolCalls: storedContract.limits.maxToolCalls,
      maxDurationMs: storedContract.limits.maxDurationMs,
      maxCostMicros: storedContract.limits.maxCostMicros,
    },
  });
  if (!contractFit.ok) {
    if (contractFit.dimension === "attempts") {
      return reserveRejection(backend, validated, "ATTEMPT_LIMIT");
    }
    return reserveRejection(backend, validated, "LIMIT_EXCEEDED", {
      dimension: contractFit.dimension,
      scope: "contract",
      limit: contractFit.limit,
      required: contractFit.required,
    });
  }
  if (loop.caps.lifetime !== undefined) {
    const lifetimeFit = checkBudgetFit({
      spent: loopTotals.spent,
      outstanding: loopTotals.outstanding,
      requested,
      limits: loop.caps.lifetime,
    });
    if (!lifetimeFit.ok) {
      return reserveRejection(backend, validated, "LIMIT_EXCEEDED", {
        dimension: lifetimeFit.dimension,
        scope: "lifetime",
        limit: lifetimeFit.limit,
        required: lifetimeFit.required,
      });
    }
  }
  const globalCaps = backend.ledger.getGlobalCaps();
  if (Object.keys(globalCaps).length > 0) {
    const globalTotals = backend.ledger.totals({});
    const globalFit = checkBudgetFit({
      spent: globalTotals.spent,
      outstanding: globalTotals.outstanding,
      requested,
      limits: globalCaps,
    });
    if (!globalFit.ok) {
      return reserveRejection(backend, validated, "LIMIT_EXCEEDED", {
        dimension: globalFit.dimension,
        scope: "global",
        limit: globalFit.limit,
        required: globalFit.required,
      });
    }
  }
  const timestamp = backend.now();
  const newEpoch = loop.epoch + 1;
  if (!Number.isSafeInteger(newEpoch)) {
    throw new StorageInputError("Attempt epoch overflow");
  }
  const newRevision = loop.revision + 1;
  if (!Number.isSafeInteger(newRevision)) {
    throw new StorageInputError("Loop revision overflow");
  }
  const updatedLoop: LoopRecord = {
    ...loop,
    revision: newRevision,
    epoch: newEpoch,
    updatedAt: timestamp,
  };
  const nextTaskStatus: TaskStatus = role === "worker" ? "running" : "verifying";
  const updatedTask: TaskRecord = {
    ...task,
    status: nextTaskStatus,
    updatedAt: timestamp,
  };
  const attempt: AttemptRecord = {
    attemptId,
    loopId,
    runId: task.runId,
    taskId: task.taskId,
    ordinal,
    role,
    status: "reserved",
    epoch: newEpoch,
    provider: storedContract.model.provider,
    model: storedContract.model.model,
    leaseId: validated.leaseId,
    reservationId: validated.reservationId,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const lease: LeaseRecord = {
    leaseId: validated.leaseId,
    loopId,
    taskId: task.taskId,
    attemptId,
    slot: WRITER_SLOT,
    epoch: newEpoch,
    status: "active",
    acquiredAt: timestamp,
  };
  const reservation: ReservationRecord = {
    reservationId: validated.reservationId,
    loopId,
    runId: task.runId,
    taskId: task.taskId,
    attemptId,
    role,
    provider: storedContract.model.provider,
    model: storedContract.model.model,
    status: "held",
    requested,
    outstanding: requested,
    pricingKind: cost.reservation.kind,
    ...(cost.reservation.upperBoundMicros === undefined
      ? {}
      : { pricingUpperBoundMicros: cost.reservation.upperBoundMicros }),
    finalReported: false,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  backend.loops.insertAttempt(attempt);
  backend.leases.insert(lease);
  backend.ledger.insertReservation(reservation);
  backend.loops.updateLoop(updatedLoop);
  backend.loops.updateTaskStatus(task.taskId, nextTaskStatus, timestamp);
  const dispatchKey = `${ATTEMPT_DISPATCH_PREFIX}${attemptId}`;
  backend.emit({
    type: "attempt.reserved",
    correlationId: attemptId,
    causationId: loopId,
    data: {
      loopId,
      runId: task.runId,
      taskId: task.taskId,
      attemptId,
      leaseId: lease.leaseId,
      reservationId: reservation.reservationId,
      role,
      epoch: newEpoch,
      revision: newRevision,
      contractRevision: loop.contractRevision,
      provider: attempt.provider,
      model: attempt.model,
      pricingKind: reservation.pricingKind,
      requested: amountsData(requested),
    },
  });
  backend.enqueue({
    key: dispatchKey,
    kind: ATTEMPT_DISPATCH_KIND,
    payload: {
      loopId,
      runId: task.runId,
      taskId: task.taskId,
      attemptId,
      leaseId: lease.leaseId,
      reservationId: reservation.reservationId,
      role,
      epoch: newEpoch,
      provider: attempt.provider,
      model: attempt.model,
    },
  });
  return {
    accepted: true,
    loop: updatedLoop,
    task: updatedTask,
    attempt,
    lease,
    reservation,
    dispatchKey,
  };
}

function releaseLease(backend: AdmissionBackend, input: ReleaseLeaseInput): ReleaseLeaseResult {
  const record = assertObject(input, "release lease input", [
    "loopId", "attemptId", "leaseId", "expectedEpoch",
  ]);
  const loopId = assertLoopId(record.loopId);
  const attemptId = record.attemptId;
  assertId(attemptId, "attempt id");
  if (record.leaseId !== undefined) assertId(record.leaseId, "lease id");
  const expectedEpoch = assertNonNegativeInt(record.expectedEpoch, "expected epoch");
  const validated: ReleaseLeaseInput = {
    loopId,
    attemptId,
    ...(record.leaseId === undefined ? {} : { leaseId: record.leaseId as string }),
    expectedEpoch,
  };
  const reject = (
    reason: ReleaseLeaseRejectionReason,
    extras: { readonly currentEpoch?: number } = {},
  ): LeaseReleaseRejected => {
    emitRejected(backend, "lease.releaseRejected", attemptId, loopId, {
      loopId,
      attemptId,
      leaseId: validated.leaseId,
      expectedEpoch,
      reason,
      currentEpoch: extras.currentEpoch,
    });
    return {
      accepted: false,
      reason,
      ...(extras.currentEpoch === undefined ? {} : { currentEpoch: extras.currentEpoch }),
    };
  };
  const loop = backend.loops.getLoop(loopId);
  if (loop === undefined) return reject("LOOP_NOT_FOUND");
  const lease = validated.leaseId === undefined
    ? backend.leases.getByAttempt(attemptId)
    : backend.leases.get(validated.leaseId);
  if (
    lease === undefined || lease.loopId !== loopId || lease.attemptId !== attemptId
  ) {
    return reject("LEASE_NOT_FOUND");
  }
  if (loop.epoch !== expectedEpoch || lease.epoch !== expectedEpoch) {
    return reject("EPOCH_CONFLICT", { currentEpoch: loop.epoch });
  }
  if (lease.status !== "active") return reject("LEASE_NOT_ACTIVE");
  const timestamp = backend.now();
  const newRevision = loop.revision + 1;
  if (!Number.isSafeInteger(newRevision)) {
    throw new StorageInputError("Loop revision overflow");
  }
  backend.leases.release(lease.leaseId, timestamp);
  const updatedLoop: LoopRecord = {
    ...loop,
    revision: newRevision,
    updatedAt: timestamp,
  };
  backend.loops.updateLoop(updatedLoop);
  const updatedLease: LeaseRecord = {
    ...lease,
    status: "released",
    releasedAt: timestamp,
  };
  backend.emit({
    type: "lease.released",
    correlationId: lease.leaseId,
    causationId: loopId,
    data: {
      loopId,
      taskId: lease.taskId,
      attemptId,
      leaseId: lease.leaseId,
      epoch: lease.epoch,
      revision: newRevision,
    },
  });
  return { accepted: true, loop: updatedLoop, lease: updatedLease };
}

function readUsage(
  usage: unknown,
  certainty: UsageCertainty,
): BudgetAmounts {
  if (usage === null) {
    if (certainty !== "uncertain") {
      throw new StorageInputError("Missing usage must be marked uncertain");
    }
    return createBudgetAmounts({ ...ZERO_BUDGET_AMOUNTS });
  }
  if (certainty === "uncertain") {
    throw new StorageInputError("Uncertain usage must not carry usage amounts");
  }
  const record = assertObject(usage, "usage", [
    "iterations", "toolCalls", "durationMs", "costMicros",
  ]);
  const read = (key: keyof UsageInput): number => {
    const value = record[key];
    return value === undefined ? 0 : assertNonNegativeInt(value, `usage ${key}`);
  };
  return createBudgetAmounts({
    attempts: 0,
    iterations: read("iterations"),
    toolCalls: read("toolCalls"),
    durationMs: read("durationMs"),
    costMicros: read("costMicros"),
  });
}

function settleUsage(backend: AdmissionBackend, input: SettleUsageInput): SettleUsageResult {
  const record = assertObject(input, "settle usage input", [
    "loopId", "attemptId", "providerAttemptId", "epoch", "usage", "certainty",
    "final", "decision",
  ]);
  const loopId = assertLoopId(record.loopId);
  const attemptId = record.attemptId;
  const providerAttemptId = record.providerAttemptId;
  assertId(attemptId, "attempt id");
  assertId(providerAttemptId, "provider attempt id");
  const epoch = assertNonNegativeInt(record.epoch, "assignment epoch");
  if (
    record.certainty !== "exact" &&
    record.certainty !== "estimated" &&
    record.certainty !== "uncertain"
  ) {
    throw new StorageInputError("Invalid usage certainty");
  }
  const certainty = record.certainty;
  const final = assertBoolean(record.final, "final flag");
  if (record.decision !== undefined && record.decision !== "release") {
    throw new StorageInputError("Invalid worker decision");
  }
  const decisionRequested = record.decision === "release";
  const usage = readUsage(record.usage, certainty);
  const reject = (
    reason: UsageSettlementRejectionReason,
  ): UsageSettlementRejected => {
    emitRejected(backend, "usage.rejected", providerAttemptId, attemptId, {
      loopId,
      attemptId,
      providerAttemptId,
      reason,
    });
    return { accepted: false, reason };
  };
  const attempt = backend.loops.getAttempt(attemptId);
  if (attempt === undefined || attempt.loopId !== loopId) return reject("UNKNOWN_ATTEMPT");
  const loop = backend.loops.getLoop(loopId);
  if (loop === undefined) return reject("MISSING_RESERVATION");
  const reservation = backend.ledger.getReservationByAttempt(attemptId);
  if (reservation === undefined) return reject("MISSING_RESERVATION");
  const existing = backend.ledger.getReceipt(providerAttemptId);
  if (
    existing !== undefined &&
    (existing.attemptId !== attemptId || existing.reservationId !== reservation.reservationId)
  ) {
    return reject("DUPLICATE_CONFLICT");
  }
  const lease = backend.leases.getByAttempt(attemptId);
  const leaseActive = lease !== undefined && lease.status === "active";
  const stale = loop.desired !== "running" ||
    loop.observed !== "active" ||
    lease === undefined || !leaseActive ||
    epoch !== loop.epoch || epoch !== lease.epoch;
  const timestamp = backend.now();
  const nextUsage = createBudgetAmounts({
    attempts: 0,
    iterations: certainty === "uncertain" ? 0 : usage.iterations,
    toolCalls: certainty === "uncertain" ? 0 : usage.toolCalls,
    durationMs: certainty === "uncertain" ? 0 : usage.durationMs,
    costMicros: certainty === "uncertain" ? 0 : usage.costMicros,
  });
  const nextReceiptStatus = certainty === "exact"
    ? existing?.status === "uncertain" ? "reconciled" : "settled"
    : "uncertain";

  if (existing !== undefined) {
    const identical = existing.certainty === certainty &&
      sameUsage(existing.usage, nextUsage) &&
      existing.charged === (certainty !== "uncertain");
    if (identical) {
      let updatedReceipt = existing;
      let updatedReservation = reservation;
      if (final && !existing.final && existing.status !== "uncertain") {
        updatedReceipt = {
          ...existing,
          final: true,
          updatedAt: timestamp,
        };
        let updatedOutstanding = reservation.outstanding;
        let status = reservation.status;
        let finalReported = reservation.finalReported || (existing.certainty === "exact" && final);
        const uncertain = backend.ledger.countUncertainReceipts(reservation.reservationId);
        if (finalReported && uncertain === 0) {
          updatedOutstanding = createBudgetAmounts({ ...ZERO_BUDGET_AMOUNTS });
          status = "settled";
        }
        updatedReservation = {
          ...reservation,
          status,
          outstanding: updatedOutstanding,
          finalReported,
          updatedAt: timestamp,
        };
        backend.ledger.updateReceipt(updatedReceipt);
        backend.ledger.updateReservation(updatedReservation);
      }
      const staleDecision = decisionRequested && !updatedReceipt.decisionApplied;
      if (staleDecision && !updatedReceipt.staleDecision) {
        updatedReceipt = { ...updatedReceipt, staleDecision: true, updatedAt: timestamp };
        backend.ledger.updateReceipt(updatedReceipt);
      }
      backend.emit({
        type: "usage.settled",
        correlationId: providerAttemptId,
        causationId: attemptId,
        data: {
          loopId,
          attemptId,
          providerAttemptId,
          reservationId: reservation.reservationId,
          duplicate: true,
          reconciled: false,
          stale: updatedReceipt.stale,
          status: updatedReceipt.status,
          certainty: updatedReceipt.certainty,
          final: updatedReceipt.final,
          decisionApplied: updatedReceipt.decisionApplied,
          staleDecision: updatedReceipt.staleDecision,
          usage: usageAmountsData(updatedReceipt.usage),
        },
      });
      return {
        accepted: true,
        duplicate: true,
        reconciled: false,
        stale: updatedReceipt.stale,
        decisionApplied: updatedReceipt.decisionApplied,
        staleDecision: updatedReceipt.staleDecision,
        receipt: updatedReceipt,
        reservation: updatedReservation,
        loopRevision: loop.revision,
      };
    }
    const canReconcile = existing.status === "uncertain" && (
      existing.certainty === "uncertain"
        ? certainty !== "uncertain"
        : existing.certainty === "estimated" && certainty === "exact"
    );
    if (!canReconcile) return reject("DUPLICATE_CONFLICT");
  }

  const previous = existing === undefined
    ? createBudgetAmounts({ ...ZERO_BUDGET_AMOUNTS })
    : existing.usage;
  const attemptsCharge = certainty === "exact" && reservation.outstanding.attempts === 1
    ? 1
    : 0;
  const chargedAttempts = existing === undefined ? 0 : previous.attempts;
  const receiptUsage = createBudgetAmounts({
    attempts: attemptsCharge,
    iterations: nextUsage.iterations,
    toolCalls: nextUsage.toolCalls,
    durationMs: nextUsage.durationMs,
    costMicros: nextUsage.costMicros,
  });
  const outstandingAfterCharge = adjustOutstanding({
    requested: reservation.requested,
    outstanding: reservation.outstanding,
    delta: {
      attempts: attemptsCharge - chargedAttempts,
      iterations: receiptUsage.iterations - previous.iterations,
      toolCalls: receiptUsage.toolCalls - previous.toolCalls,
      durationMs: receiptUsage.durationMs - previous.durationMs,
      costMicros: receiptUsage.costMicros - previous.costMicros,
    },
  });
  const finalReported = reservation.finalReported || (certainty === "exact" && final);
  const uncertainCount = backend.ledger.countUncertainReceipts(reservation.reservationId) -
    (existing !== undefined && existing.status === "uncertain" ? 1 : 0) +
    (nextReceiptStatus === "uncertain" ? 1 : 0);
  const releaseHold = finalReported && uncertainCount === 0;
  const nextOutstanding = releaseHold
    ? createBudgetAmounts({ ...ZERO_BUDGET_AMOUNTS })
    : outstandingAfterCharge;
  const reservationStatus = releaseHold
    ? "settled"
    : uncertainCount > 0
      ? "uncertain"
      : "held";
  let decisionApplied = false;
  let staleDecision = false;
  let updatedLease: LeaseRecord | undefined;
  let updatedLoop = loop;
  if (decisionRequested) {
    if (
      !stale && certainty === "exact" && final && lease !== undefined &&
      lease.status === "active" && lease.attemptId === attemptId &&
      lease.epoch === epoch
    ) {
      decisionApplied = true;
      backend.leases.release(lease.leaseId, timestamp);
      updatedLease = { ...lease, status: "released", releasedAt: timestamp };
      const newRevision = loop.revision + 1;
      if (!Number.isSafeInteger(newRevision)) {
        throw new StorageInputError("Loop revision overflow");
      }
      updatedLoop = { ...loop, revision: newRevision, updatedAt: timestamp };
      backend.loops.updateLoop(updatedLoop);
    } else {
      staleDecision = true;
    }
  }
  const updatedReservation: ReservationRecord = {
    ...reservation,
    status: reservationStatus,
    outstanding: nextOutstanding,
    finalReported,
    updatedAt: timestamp,
  };
  const receipt: UsageReceiptRecord = {
    providerAttemptId,
    reservationId: reservation.reservationId,
    attemptId,
    loopId,
    runId: reservation.runId,
    taskId: reservation.taskId,
    status: nextReceiptStatus,
    certainty,
    charged: certainty !== "uncertain",
    usage: receiptUsage,
    assignmentEpoch: epoch,
    stale,
    final,
    decisionApplied,
    staleDecision,
    receivedAt: existing === undefined ? timestamp : existing.receivedAt,
    updatedAt: timestamp,
  };
  if (existing === undefined) {
    backend.ledger.insertReceipt(receipt);
  } else {
    backend.ledger.updateReceipt(receipt);
  }
  backend.ledger.updateReservation(updatedReservation);
  const reconciled = existing !== undefined;
  backend.emit({
    type: reconciled ? "usage.reconciled" : "usage.settled",
    correlationId: providerAttemptId,
    causationId: attemptId,
    data: {
      loopId,
      attemptId,
      providerAttemptId,
      reservationId: reservation.reservationId,
      duplicate: false,
      reconciled,
      stale,
      status: receipt.status,
      certainty,
      final,
      decisionApplied,
      staleDecision,
      usage: amountsData(receiptUsage),
      ...(updatedLease === undefined ? {} : { leaseId: updatedLease.leaseId }),
      ...(decisionApplied ? { loopRevision: updatedLoop.revision } : {}),
    },
  });
  return {
    accepted: true,
    duplicate: false,
    reconciled,
    stale,
    decisionApplied,
    staleDecision,
    receipt,
    reservation: updatedReservation,
    loopRevision: updatedLoop.revision,
    ...(updatedLease === undefined ? {} : { lease: updatedLease }),
  };
}

/** Builds transaction-bound domain operations over an injected storage backend. */
export function createAdmissionOperations(backend: AdmissionBackend): AdmissionOperations {
  const reader = createReader(backend);
  return {
    ...reader,
    startGoal(input) {
      return startGoal(backend, input);
    },
    reserveAttempt(input) {
      return reserveAttempt(backend, input);
    },
    settleUsage(input) {
      return settleUsage(backend, input);
    },
    releaseLease(input) {
      return releaseLease(backend, input);
    },
    transitionLoop(input) {
      return transitionLoop(backend, input);
    },
    markLoopInterrupted(input) {
      return markLoopInterrupted(backend, input);
    },
    revokeActiveLease(loopId) {
      return revokeActiveLease(backend, loopId);
    },
  };
}
