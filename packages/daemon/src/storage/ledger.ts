import type { DatabaseSync } from "node:sqlite";
import {
  createBudgetAmounts, normalizeBudgetCaps,
  type BudgetAmounts, type BudgetCapSet,
} from "@looper/core";
import { assertId, canonicalJson, StorageInputError, toSafeInt } from "./receipts.js";
import type { AttemptRole } from "./loops.js";

export type ReservationStatus = "held" | "settled" | "uncertain";
export type PricingKind = "priced" | "bounded";
export type UsageReceiptStatus = "settled" | "uncertain" | "reconciled";
export type UsageCertainty = "exact" | "estimated" | "uncertain";

export interface ReservationRecord {
  readonly reservationId: string;
  readonly loopId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly role: AttemptRole;
  readonly provider: string;
  readonly model: string;
  readonly status: ReservationStatus;
  readonly requested: BudgetAmounts;
  readonly outstanding: BudgetAmounts;
  readonly pricingKind: PricingKind;
  readonly pricingUpperBoundMicros?: number;
  readonly finalReported: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UsageReceiptRecord {
  readonly providerAttemptId: string;
  readonly reservationId: string;
  readonly attemptId: string;
  readonly loopId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly status: UsageReceiptStatus;
  readonly certainty: UsageCertainty;
  readonly charged: boolean;
  readonly usage: BudgetAmounts;
  readonly assignmentEpoch: number;
  readonly stale: boolean;
  readonly final: boolean;
  readonly decisionApplied: boolean;
  readonly staleDecision: boolean;
  readonly receivedAt: string;
  readonly updatedAt: string;
}

export interface ReservationFilter {
  readonly loopId?: string;
  readonly attemptId?: string;
  readonly taskId?: string;
}

export interface UsageReceiptFilter {
  readonly loopId?: string;
  readonly attemptId?: string;
  readonly reservationId?: string;
}

export interface LedgerFilter {
  readonly loopId?: string;
}

export interface LedgerTotals {
  readonly spent: BudgetAmounts;
  readonly outstanding: BudgetAmounts;
}

const RESERVATION_STATUSES = new Set<ReservationStatus>(["held", "settled", "uncertain"]);
const RECEIPT_STATUSES = new Set<UsageReceiptStatus>(["settled", "uncertain", "reconciled"]);
const CERTAINTIES = new Set<UsageCertainty>(["exact", "estimated", "uncertain"]);
const PRICING_KINDS = new Set<PricingKind>(["priced", "bounded"]);
const ROLES = new Set<AttemptRole>(["worker", "reviewer"]);

function readBool(value: unknown): boolean {
  const number = toSafeInt(value, "boolean flag");
  if (number !== 0 && number !== 1) throw new Error("Invalid stored boolean flag");
  return number === 1;
}

function columnValue<T extends string>(value: unknown, allowed: Set<T>, label: string): T {
  const text = String(value) as T;
  if (!allowed.has(text)) throw new Error(`Stored ${label} is invalid`);
  return text;
}

function mapReservationRow(row: Record<string, unknown>): ReservationRecord {
  const pricingKind = columnValue(row.pricing_kind, PRICING_KINDS, "pricing kind");
  const upper = row.pricing_upper_bound_micros;
  const requested = createBudgetAmounts({
    attempts: toSafeInt(row.requested_attempts, "requested attempts"),
    iterations: toSafeInt(row.requested_iterations, "requested iterations"),
    toolCalls: toSafeInt(row.requested_tool_calls, "requested tool calls"),
    durationMs: toSafeInt(row.requested_duration_ms, "requested duration"),
    costMicros: toSafeInt(row.requested_cost_micros, "requested cost"),
  });
  const outstanding = createBudgetAmounts({
    attempts: toSafeInt(row.outstanding_attempts, "outstanding attempts"),
    iterations: toSafeInt(row.outstanding_iterations, "outstanding iterations"),
    toolCalls: toSafeInt(row.outstanding_tool_calls, "outstanding tool calls"),
    durationMs: toSafeInt(row.outstanding_duration_ms, "outstanding duration"),
    costMicros: toSafeInt(row.outstanding_cost_micros, "outstanding cost"),
  });
  return {
    reservationId: String(row.reservation_id),
    loopId: String(row.loop_id),
    runId: String(row.run_id),
    taskId: String(row.task_id),
    attemptId: String(row.attempt_id),
    role: columnValue(row.role, ROLES, "reservation role"),
    provider: String(row.provider),
    model: String(row.model),
    status: columnValue(row.status, RESERVATION_STATUSES, "reservation status"),
    requested,
    outstanding,
    pricingKind,
    ...(upper === null || upper === undefined
      ? {}
      : { pricingUpperBoundMicros: toSafeInt(upper, "pricing upper bound") }),
    finalReported: readBool(row.final_reported),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapReceiptRow(row: Record<string, unknown>): UsageReceiptRecord {
  return {
    providerAttemptId: String(row.provider_attempt_id),
    reservationId: String(row.reservation_id),
    attemptId: String(row.attempt_id),
    loopId: String(row.loop_id),
    runId: String(row.run_id),
    taskId: String(row.task_id),
    status: columnValue(row.status, RECEIPT_STATUSES, "usage receipt status"),
    certainty: columnValue(row.certainty, CERTAINTIES, "usage certainty"),
    charged: readBool(row.charged),
    usage: createBudgetAmounts({
      attempts: toSafeInt(row.attempts, "receipt attempts"),
      iterations: toSafeInt(row.iterations, "receipt iterations"),
      toolCalls: toSafeInt(row.tool_calls, "receipt tool calls"),
      durationMs: toSafeInt(row.duration_ms, "receipt duration"),
      costMicros: toSafeInt(row.cost_micros, "receipt cost"),
    }),
    assignmentEpoch: toSafeInt(row.assignment_epoch, "assignment epoch"),
    stale: readBool(row.stale),
    final: readBool(row.final),
    decisionApplied: readBool(row.decision_applied),
    staleDecision: readBool(row.stale_decision),
    receivedAt: String(row.received_at),
    updatedAt: String(row.updated_at),
  };
}

export function insertReservation(db: DatabaseSync, record: ReservationRecord): void {
  if (record.status !== "held") throw new StorageInputError("Initial reservation must be held");
  if (record.pricingKind === "bounded" && record.pricingUpperBoundMicros === undefined) {
    throw new StorageInputError("Bounded pricing requires an upper bound");
  }
  if (record.pricingKind === "priced" && record.pricingUpperBoundMicros !== undefined) {
    throw new StorageInputError("Priced reservation cannot carry an upper bound");
  }
  db.prepare(`
    INSERT INTO reservations (
      reservation_id, loop_id, run_id, task_id, attempt_id, role, provider, model,
      status, requested_attempts, requested_iterations, requested_tool_calls,
      requested_duration_ms, requested_cost_micros, outstanding_attempts,
      outstanding_iterations, outstanding_tool_calls, outstanding_duration_ms,
      outstanding_cost_micros, pricing_kind, pricing_upper_bound_micros,
      final_reported, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.reservationId,
    record.loopId,
    record.runId,
    record.taskId,
    record.attemptId,
    record.role,
    record.provider,
    record.model,
    record.status,
    record.requested.attempts,
    record.requested.iterations,
    record.requested.toolCalls,
    record.requested.durationMs,
    record.requested.costMicros,
    record.outstanding.attempts,
    record.outstanding.iterations,
    record.outstanding.toolCalls,
    record.outstanding.durationMs,
    record.outstanding.costMicros,
    record.pricingKind,
    record.pricingUpperBoundMicros ?? null,
    record.finalReported ? 1 : 0,
    record.createdAt,
    record.updatedAt,
  );
}

export function selectReservation(
  db: DatabaseSync,
  reservationId: string,
): ReservationRecord | undefined {
  assertId(reservationId, "reservation id");
  const row = db.prepare("SELECT * FROM reservations WHERE reservation_id = ?").get(reservationId);
  return row === undefined ? undefined : mapReservationRow(row);
}

export function selectReservationByAttempt(
  db: DatabaseSync,
  attemptId: string,
): ReservationRecord | undefined {
  assertId(attemptId, "attempt id");
  const row = db.prepare("SELECT * FROM reservations WHERE attempt_id = ?").get(attemptId);
  return row === undefined ? undefined : mapReservationRow(row);
}

export function updateReservationRow(db: DatabaseSync, record: ReservationRecord): void {
  const result = db.prepare(`
    UPDATE reservations
    SET status = ?, outstanding_attempts = ?, outstanding_iterations = ?,
        outstanding_tool_calls = ?, outstanding_duration_ms = ?,
        outstanding_cost_micros = ?, final_reported = ?, updated_at = ?
    WHERE reservation_id = ?
  `).run(
    record.status,
    record.outstanding.attempts,
    record.outstanding.iterations,
    record.outstanding.toolCalls,
    record.outstanding.durationMs,
    record.outstanding.costMicros,
    record.finalReported ? 1 : 0,
    record.updatedAt,
    record.reservationId,
  );
  if (Number(result.changes) !== 1) throw new Error("Reservation update did not match one row");
}

export function listReservationRows(
  db: DatabaseSync,
  filter: ReservationFilter,
  limit: number,
): ReservationRecord[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.loopId !== undefined) {
    assertId(filter.loopId, "loop id");
    clauses.push("loop_id = ?");
    params.push(filter.loopId);
  }
  if (filter.attemptId !== undefined) {
    assertId(filter.attemptId, "attempt id");
    clauses.push("attempt_id = ?");
    params.push(filter.attemptId);
  }
  if (filter.taskId !== undefined) {
    assertId(filter.taskId, "task id");
    clauses.push("task_id = ?");
    params.push(filter.taskId);
  }
  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
  const rows = db.prepare(`
    SELECT * FROM reservations ${where}
    ORDER BY created_at ASC, reservation_id ASC LIMIT ?
  `).all(...params, limit);
  return rows.map(mapReservationRow);
}

export function insertUsageReceipt(db: DatabaseSync, record: UsageReceiptRecord): void {
  db.prepare(`
    INSERT INTO usage_receipts (
      provider_attempt_id, reservation_id, attempt_id, loop_id, run_id, task_id,
      status, certainty, charged, attempts, iterations, tool_calls, duration_ms,
      cost_micros, assignment_epoch, stale, final, decision_applied, stale_decision,
      received_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.providerAttemptId,
    record.reservationId,
    record.attemptId,
    record.loopId,
    record.runId,
    record.taskId,
    record.status,
    record.certainty,
    record.charged ? 1 : 0,
    record.usage.attempts,
    record.usage.iterations,
    record.usage.toolCalls,
    record.usage.durationMs,
    record.usage.costMicros,
    record.assignmentEpoch,
    record.stale ? 1 : 0,
    record.final ? 1 : 0,
    record.decisionApplied ? 1 : 0,
    record.staleDecision ? 1 : 0,
    record.receivedAt,
    record.updatedAt,
  );
}

export function selectUsageReceipt(
  db: DatabaseSync,
  providerAttemptId: string,
): UsageReceiptRecord | undefined {
  assertId(providerAttemptId, "provider attempt id");
  const row = db.prepare(`
    SELECT * FROM usage_receipts WHERE provider_attempt_id = ?
  `).get(providerAttemptId);
  return row === undefined ? undefined : mapReceiptRow(row);
}

export function updateUsageReceiptRow(db: DatabaseSync, record: UsageReceiptRecord): void {
  const result = db.prepare(`
    UPDATE usage_receipts
    SET status = ?, certainty = ?, charged = ?, attempts = ?, iterations = ?,
        tool_calls = ?, duration_ms = ?, cost_micros = ?, assignment_epoch = ?,
        stale = ?, final = ?, decision_applied = ?, stale_decision = ?, updated_at = ?
    WHERE provider_attempt_id = ?
  `).run(
    record.status,
    record.certainty,
    record.charged ? 1 : 0,
    record.usage.attempts,
    record.usage.iterations,
    record.usage.toolCalls,
    record.usage.durationMs,
    record.usage.costMicros,
    record.assignmentEpoch,
    record.stale ? 1 : 0,
    record.final ? 1 : 0,
    record.decisionApplied ? 1 : 0,
    record.staleDecision ? 1 : 0,
    record.updatedAt,
    record.providerAttemptId,
  );
  if (Number(result.changes) !== 1) throw new Error("Usage receipt update did not match one row");
}

export function listUsageReceiptRows(
  db: DatabaseSync,
  filter: UsageReceiptFilter,
  limit: number,
): UsageReceiptRecord[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.loopId !== undefined) {
    assertId(filter.loopId, "loop id");
    clauses.push("loop_id = ?");
    params.push(filter.loopId);
  }
  if (filter.attemptId !== undefined) {
    assertId(filter.attemptId, "attempt id");
    clauses.push("attempt_id = ?");
    params.push(filter.attemptId);
  }
  if (filter.reservationId !== undefined) {
    assertId(filter.reservationId, "reservation id");
    clauses.push("reservation_id = ?");
    params.push(filter.reservationId);
  }
  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
  const rows = db.prepare(`
    SELECT * FROM usage_receipts ${where}
    ORDER BY received_at ASC, provider_attempt_id ASC LIMIT ?
  `).all(...params, limit);
  return rows.map(mapReceiptRow);
}

export function countUncertainReceipts(db: DatabaseSync, reservationId: string): number {
  assertId(reservationId, "reservation id");
  const row = db.prepare(`
    SELECT COUNT(*) AS count FROM usage_receipts
    WHERE reservation_id = ? AND status = 'uncertain'
  `).get(reservationId);
  return toSafeInt(row?.count ?? 0, "uncertain receipt count");
}

export function aggregateLedgerTotals(
  db: DatabaseSync,
  filter: LedgerFilter,
): LedgerTotals {
  let spentWhere = "WHERE charged = 1";
  let reservationWhere = "";
  const params: string[] = [];
  if (filter.loopId !== undefined) {
    assertId(filter.loopId, "loop id");
    spentWhere += " AND loop_id = ?";
    reservationWhere = "WHERE loop_id = ?";
    params.push(filter.loopId);
  }
  const spentRow = db.prepare(`
    SELECT
      COALESCE(SUM(attempts), 0) AS attempts,
      COALESCE(SUM(iterations), 0) AS iterations,
      COALESCE(SUM(tool_calls), 0) AS tool_calls,
      COALESCE(SUM(duration_ms), 0) AS duration_ms,
      COALESCE(SUM(cost_micros), 0) AS cost_micros
    FROM usage_receipts ${spentWhere}
  `).get(...params);
  const outstandingRow = db.prepare(`
    SELECT
      COALESCE(SUM(outstanding_attempts), 0) AS attempts,
      COALESCE(SUM(outstanding_iterations), 0) AS iterations,
      COALESCE(SUM(outstanding_tool_calls), 0) AS tool_calls,
      COALESCE(SUM(outstanding_duration_ms), 0) AS duration_ms,
      COALESCE(SUM(outstanding_cost_micros), 0) AS cost_micros
    FROM reservations ${reservationWhere}
  `).get(...params);
  return {
    spent: createBudgetAmounts({
      attempts: toSafeInt(spentRow?.attempts ?? 0, "spent attempts"),
      iterations: toSafeInt(spentRow?.iterations ?? 0, "spent iterations"),
      toolCalls: toSafeInt(spentRow?.tool_calls ?? 0, "spent tool calls"),
      durationMs: toSafeInt(spentRow?.duration_ms ?? 0, "spent duration"),
      costMicros: toSafeInt(spentRow?.cost_micros ?? 0, "spent cost"),
    }),
    outstanding: createBudgetAmounts({
      attempts: toSafeInt(outstandingRow?.attempts ?? 0, "outstanding attempts"),
      iterations: toSafeInt(outstandingRow?.iterations ?? 0, "outstanding iterations"),
      toolCalls: toSafeInt(outstandingRow?.tool_calls ?? 0, "outstanding tool calls"),
      durationMs: toSafeInt(outstandingRow?.duration_ms ?? 0, "outstanding duration"),
      costMicros: toSafeInt(outstandingRow?.cost_micros ?? 0, "outstanding cost"),
    }),
  };
}

export function selectGlobalCaps(db: DatabaseSync): BudgetCapSet {
  const row = db.prepare("SELECT caps_json FROM global_caps WHERE id = 1").get();
  if (row === undefined) return Object.freeze({});
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(row.caps_json)) as unknown;
  } catch (error) {
    throw new Error("Stored global budget caps are invalid", { cause: error });
  }
  try {
    return normalizeBudgetCaps(parsed);
  } catch (error) {
    throw new Error("Stored global budget caps are invalid", { cause: error });
  }
}

export function writeGlobalCaps(
  db: DatabaseSync,
  caps: BudgetCapSet,
  updatedAt: string,
): void {
  let normalized: BudgetCapSet;
  try {
    normalized = normalizeBudgetCaps(caps);
  } catch {
    throw new StorageInputError("Invalid global budget caps");
  }
  db.prepare(`
    INSERT INTO global_caps (id, caps_json, updated_at)
    VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      caps_json = excluded.caps_json,
      updated_at = excluded.updated_at
  `).run(canonicalJson(normalized), updatedAt);
}
