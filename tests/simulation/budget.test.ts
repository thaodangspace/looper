import {
  BUDGET_DIMENSIONS, adjustOutstanding, checkBudgetFit, createBudgetAmounts,
  createGoalContract, createSeededIds, normalizeAdmissionCaps, resolveCostReservation,
  runEventInterpreter, ZERO_BUDGET_AMOUNTS,
  type AdmissionCaps, type AttemptLimits, type BudgetAmounts, type GoalContract,
  type InterpreterOutcome,
} from "@looper/core";
import {
  openStore, STORE_SCHEMA_VERSION,
  type AttemptReserved, type LeaseRecord, type LoopRecord, type Store,
} from "@looper/daemon";
import { describe, expect, test } from "vitest";
import { createTestHome } from "../support/home.js";
import { createVirtualClock, type VirtualClock } from "../support/virtual-clock.js";

const PROJECT_ROOT = "/tmp/looper-budget-simulation";
const BASE_SHA = "b".repeat(40);
const LIMITS: AttemptLimits = {
  maxAttempts: 3,
  maxIterations: 10,
  maxToolCalls: 50,
  maxDurationMs: 5_000,
  maxCostMicros: 100,
};

function simulationContract(): GoalContract {
  return createGoalContract({
    goal: "Simulate F08 admission accounting",
    acceptance: [{ id: "A1", statement: "The ledger reconciles" }],
    checks: [{ id: "unit", argv: ["pnpm", "test"], timeoutMs: 60_000 }],
    review: { path: "independent" },
    policy: { mode: "goal", delivery: "local" },
    limits: LIMITS,
    model: { provider: "test", model: "model-1" },
    project: { projectId: "proj-sim", root: PROJECT_ROOT },
    baseSha: BASE_SHA,
    excludedDirtyPaths: [],
  });
}

interface AttemptSnapshot {
  attemptId: string;
  taskId: string;
  role: string;
  ordinal: number;
  status: string;
  epoch: number;
}

interface LeaseSnapshot {
  leaseId: string;
  attemptId: string;
  status: string;
  epoch: number;
}

interface ReservationSnapshot {
  reservationId: string;
  attemptId: string;
  role: string;
  status: string;
  requested: BudgetAmounts;
  outstanding: BudgetAmounts;
  pricingKind: string;
  pricingUpperBoundMicros?: number;
}

interface ReceiptSnapshot {
  providerAttemptId: string;
  attemptId: string;
  status: string;
  certainty: string;
  charged: boolean;
  usage: BudgetAmounts;
  stale: boolean;
  final: boolean;
  decisionApplied: boolean;
  staleDecision: boolean;
}

interface BudgetSnapshot {
  loop: {
    loopId: string;
    revision: number;
    epoch: number;
    desired: string;
    observed: string;
  } | null;
  attempts: AttemptSnapshot[];
  leases: LeaseSnapshot[];
  reservations: ReservationSnapshot[];
  receipts: ReceiptSnapshot[];
  totals: { spent: BudgetAmounts; outstanding: BudgetAmounts };
  outbox: { key: string; kind: string; status: string }[];
  events: { type: string; correlationId: string }[];
  receiptKeys: string[];
}

function copySnapshot(snapshot: BudgetSnapshot): BudgetSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as BudgetSnapshot;
}

function buildSnapshot(
  store: Store,
  loopId: string | undefined,
  receiptKeys: readonly string[],
): BudgetSnapshot {
  const loop = loopId === undefined ? undefined : store.getLoop(loopId);
  const attempts = loopId === undefined ? [] : store.listAttempts({ loopId });
  const leases = attempts
    .map((attempt) => store.getLeaseForAttempt(attempt.attemptId))
    .filter((lease): lease is LeaseRecord => lease !== undefined)
    .map((lease) => ({
      leaseId: lease.leaseId,
      attemptId: lease.attemptId,
      status: lease.status,
      epoch: lease.epoch,
    }));
  const reservations = (loopId === undefined ? [] : store.listReservations({ loopId }))
    .map((reservation): ReservationSnapshot => ({
      reservationId: reservation.reservationId,
      attemptId: reservation.attemptId,
      role: reservation.role,
      status: reservation.status,
      requested: reservation.requested,
      outstanding: reservation.outstanding,
      pricingKind: reservation.pricingKind,
      ...(reservation.pricingUpperBoundMicros === undefined
        ? {}
        : { pricingUpperBoundMicros: reservation.pricingUpperBoundMicros }),
    }));
  const receipts = (loopId === undefined ? [] : store.listUsageReceipts({ loopId }))
    .map((receipt): ReceiptSnapshot => ({
      providerAttemptId: receipt.providerAttemptId,
      attemptId: receipt.attemptId,
      status: receipt.status,
      certainty: receipt.certainty,
      charged: receipt.charged,
      usage: receipt.usage,
      stale: receipt.stale,
      final: receipt.final,
      decisionApplied: receipt.decisionApplied,
      staleDecision: receipt.staleDecision,
    }));
  const totals = store.getLedgerTotals(loopId === undefined ? {} : { loopId });
  return {
    loop: loop === undefined
      ? null
      : {
        loopId: loop.loopId,
        revision: loop.revision,
        epoch: loop.epoch,
        desired: loop.desired,
        observed: loop.observed,
      },
    attempts: attempts.map((attempt) => ({
      attemptId: attempt.attemptId,
      taskId: attempt.taskId,
      role: attempt.role,
      ordinal: attempt.ordinal,
      status: attempt.status,
      epoch: attempt.epoch,
    })),
    leases,
    reservations,
    receipts,
    totals: {
      spent: totals.spent,
      outstanding: totals.outstanding,
    },
    outbox: store.listOutbox(500).map((intent) => ({
      key: intent.key,
      kind: intent.kind,
      status: intent.status,
    })),
    events: store.readEvents(0, 500).events.map((event) => ({
      type: event.type,
      correlationId: event.correlationId,
    })),
    receiptKeys: [...receiptKeys],
  };
}

function zeroAmounts(): BudgetAmounts {
  return createBudgetAmounts({ ...ZERO_BUDGET_AMOUNTS });
}

function addAmounts(sum: BudgetAmounts, value: BudgetAmounts): BudgetAmounts {
  return createBudgetAmounts({
    attempts: sum.attempts + value.attempts,
    iterations: sum.iterations + value.iterations,
    toolCalls: sum.toolCalls + value.toolCalls,
    durationMs: sum.durationMs + value.durationMs,
    costMicros: sum.costMicros + value.costMicros,
  });
}

function isZero(amounts: BudgetAmounts): boolean {
  return BUDGET_DIMENSIONS.every((dimension) => amounts[dimension] === 0);
}

/** Pure invariant oracle for F08 durable snapshots. */
function assertBudgetInvariants(snapshot: BudgetSnapshot, contract: GoalContract): void {
  if (snapshot.loop === null) throw new Error("F08 invariant: missing loop");
  if (snapshot.loop.desired !== "running" && snapshot.loop.desired !== "paused" &&
      snapshot.loop.desired !== "stopped") {
    throw new Error("F08 invariant: invalid desired state");
  }
  const attemptIds = new Set<string>();
  const taskOrdinals = new Set<string>();
  for (const attempt of snapshot.attempts) {
    if (attemptIds.has(attempt.attemptId)) {
      throw new Error("F08 invariant: duplicate attempt id");
    }
    attemptIds.add(attempt.attemptId);
    const ordKey = `${attempt.taskId}:${attempt.ordinal}`;
    if (taskOrdinals.has(ordKey)) {
      throw new Error("F08 invariant: duplicate attempt ordinal");
    }
    taskOrdinals.add(ordKey);
  }
  const activeLeases = snapshot.leases.filter((lease) => lease.status === "active");
  if (activeLeases.length > 1) {
    throw new Error("F08 invariant: multiple active writer slots");
  }
  for (const lease of snapshot.leases) {
    if (!attemptIds.has(lease.attemptId)) {
      throw new Error("F08 invariant: lease without attempt");
    }
  }
  const reservationIds = new Set<string>();
  const reservationAttempts = new Set<string>();
  for (const reservation of snapshot.reservations) {
    if (reservationIds.has(reservation.reservationId)) {
      throw new Error("F08 invariant: duplicate reservation");
    }
    reservationIds.add(reservation.reservationId);
    if (reservationAttempts.has(reservation.attemptId)) {
      throw new Error("F08 invariant: duplicate reservation attempt");
    }
    reservationAttempts.add(reservation.attemptId);
    for (const dimension of BUDGET_DIMENSIONS) {
      if (reservation.outstanding[dimension] > reservation.requested[dimension]) {
        throw new Error("F08 invariant: outstanding exceeds requested");
      }
    }
    if (reservation.status === "settled" && !isZero(reservation.outstanding)) {
      throw new Error("F08 invariant: settled hold retained");
    }
    if (reservation.status === "uncertain" && isZero(reservation.outstanding)) {
      throw new Error("F08 invariant: uncertain hold released");
    }
  }
  const providerIds = new Set<string>();
  const receiptSums: Record<keyof BudgetAmounts, number> = {
    attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0,
  };
  const reservationSums: Record<keyof BudgetAmounts, number> = {
    attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0,
  };
  for (const receipt of snapshot.receipts) {
    if (providerIds.has(receipt.providerAttemptId)) {
      throw new Error("F08 invariant: duplicate provider attempt charge");
    }
    providerIds.add(receipt.providerAttemptId);
    if (!attemptIds.has(receipt.attemptId)) {
      throw new Error("F08 invariant: usage receipt without attempt");
    }
    if (!receipt.charged && !isZero(receipt.usage)) {
      throw new Error("F08 invariant: uncharged usage amount");
    }
    if (receipt.stale && receipt.decisionApplied) {
      throw new Error("F08 invariant: stale worker decision applied");
    }
    for (const dimension of BUDGET_DIMENSIONS) {
      receiptSums[dimension] = addAmounts(
        createBudgetAmounts({ ...ZERO_BUDGET_AMOUNTS, [dimension]: receiptSums[dimension] }),
        createBudgetAmounts({ ...ZERO_BUDGET_AMOUNTS, [dimension]: receipt.usage[dimension] }),
      )[dimension];
    }
  }
  for (const reservation of snapshot.reservations) {
    for (const dimension of BUDGET_DIMENSIONS) {
      reservationSums[dimension] = addAmounts(
        createBudgetAmounts({
          ...ZERO_BUDGET_AMOUNTS,
          [dimension]: reservationSums[dimension],
        }),
        createBudgetAmounts({
          ...ZERO_BUDGET_AMOUNTS,
          [dimension]: reservation.outstanding[dimension],
        }),
      )[dimension];
    }
  }
  const spentFromReceipts = createBudgetAmounts(receiptSums);
  const outstandingFromReservations = createBudgetAmounts(reservationSums);
  for (const dimension of BUDGET_DIMENSIONS) {
    if (snapshot.totals.spent[dimension] !== spentFromReceipts[dimension]) {
      throw new Error(`F08 invariant: spent mismatch on ${dimension}`);
    }
    if (snapshot.totals.outstanding[dimension] !== outstandingFromReservations[dimension]) {
      throw new Error(`F08 invariant: outstanding mismatch on ${dimension}`);
    }
  }
  const fit = checkBudgetFit({
    spent: snapshot.totals.spent,
    outstanding: snapshot.totals.outstanding,
    requested: ZERO_BUDGET_AMOUNTS,
    limits: {
      maxAttempts: contract.limits.maxAttempts,
      maxIterations: contract.limits.maxIterations,
      maxToolCalls: contract.limits.maxToolCalls,
      maxDurationMs: contract.limits.maxDurationMs,
      maxCostMicros: contract.limits.maxCostMicros,
    },
  });
  if (!fit.ok) {
    throw new Error(
      `F08 invariant: budget cap exceeded on ${fit.dimension} (${fit.required} > ${fit.limit})`,
    );
  }
  const outboxKeys = new Set<string>();
  for (const intent of snapshot.outbox) {
    if (outboxKeys.has(intent.key)) {
      throw new Error("F08 invariant: duplicate outbox key");
    }
    outboxKeys.add(intent.key);
  }
  for (const attempt of snapshot.attempts) {
    if (!outboxKeys.has(`dispatch:${attempt.attemptId}`)) {
      throw new Error("F08 invariant: admitted attempt missing dispatch intent");
    }
  }
}

const ACTIONS = [
  "start",
  "reserve-contender-a",
  "contend-slot-b",
  "settle-uncertain",
  "duplicate-uncertain",
  "reconcile-uncertain",
  "duplicate-charge",
  "release-a",
  "reserve-contender-b-late",
  "settle-stale-a",
  "duplicate-stale-a",
  "settle-b",
  "reserve-over-cap",
] as const;

interface SimulationEnv {
  readonly store: Store;
  readonly clock: VirtualClock;
  readonly contract: GoalContract;
  loopId?: string;
  attemptA?: AttemptReserved;
  attemptB?: AttemptReserved;
  providerUncertain?: string;
  providerStale?: string;
  receiptKeys: string[];
}

interface SimulationState {
  readonly env: SimulationEnv;
  readonly stepCount: number;
}

export interface BudgetSimulationResult {
  readonly seed: number;
  readonly status: "done" | "blocked" | "step-limit";
  readonly steps: number;
  readonly snapshot: BudgetSnapshot;
  readonly trace: readonly {
    readonly step: number;
    readonly type: string;
    readonly summary: string;
    readonly at: string;
    readonly elapsedMs: number;
  }[];
}

/** Drives the real durable store through a scripted F08 scenario. */
export function runBudgetSimulation(seed: number): BudgetSimulationResult {
  const home = createTestHome("looper-budget-sim-");
  const clock = createVirtualClock({ start: "2026-03-01T00:00:00.000Z" });
  let store: Store | undefined;
  try {
    store = openStore(home.home, { clock: () => clock.now() });
    if (store.health().schemaVersion !== STORE_SCHEMA_VERSION) {
      throw new Error("Unexpected store schema version");
    }
    const contract = simulationContract();
    const env: SimulationEnv = { store, clock, contract, receiptKeys: [] };
    const initial: SimulationState = { env, stepCount: 0 };
    const finish = (
      state: SimulationState,
      summary: string,
    ): InterpreterOutcome<SimulationState> => {
      state.env.clock.advance(1000);
      return {
        state: { env: state.env, stepCount: state.stepCount + 1 },
        summary,
      };
    };
    const apply = <T>(
      state: SimulationState,
      scope: string,
      key: string,
      payload: unknown,
      transition: (context: Parameters<Parameters<Store["applyOnce"]>[3]>[0]) => T,
    ): T => {
      state.env.receiptKeys.push(key);
      return state.env.store.applyOnce(scope, key, payload, transition).result;
    };
    const currentLoop = (state: SimulationState): LoopRecord => {
      const loop = state.env.loopId === undefined
        ? undefined
        : state.env.store.getLoop(state.env.loopId);
      if (loop === undefined) throw new Error("Simulation loop is missing");
      return loop;
    };
    const result = runEventInterpreter<SimulationState>({
      seed,
      maxSteps: ACTIONS.length,
      clock,
      ids: createSeededIds(seed),
      initialState: initial,
      initialEvents: ACTIONS.map((type) => ({ type })),
      verify: (state) => {
        const snapshot = buildSnapshot(
          state.env.store,
          state.env.loopId,
          state.env.receiptKeys,
        );
        assertBudgetInvariants(snapshot, state.env.contract);
      },
      interpret(state, event, controls) {
        const { store: live, contract: goalContract } = state.env;
        if (event.type === "start") {
          const loopId = controls.ids.next("loop");
          const runId = controls.ids.next("run");
          const taskId = controls.ids.next("task");
          const started = apply(state, "loop", "start", { project: PROJECT_ROOT }, (ctx) =>
            ctx.startGoal({
              loopId,
              runId,
              taskId,
              actor: "user",
              contract: goalContract,
              confirmedDigest: goalContract.contentDigest,
            }));
          state.env.loopId = started.loopId;
          return finish(
            state,
            `start:${started.loopId}:r${started.revision}:outbox-${live.listOutbox().length}`,
          );
        }
        if (event.type === "reserve-contender-a") {
          const loop = currentLoop(state);
          const attemptId = controls.ids.next("attempt");
          const reservation = apply(
            state,
            "admission",
            "reserve-a",
            { contender: "a" },
            (ctx) => ctx.reserveAttempt({
              loopId: loop.loopId,
              expectedRevision: loop.revision,
              expectedEpoch: loop.epoch,
              role: "worker",
              attemptId,
              leaseId: controls.ids.next("lease"),
              reservationId: controls.ids.next("res"),
              requested: { iterations: 2, toolCalls: 4, durationMs: 100, costMicros: 60 },
              pricing: { kind: "priced" },
            }),
          );
          if (!reservation.accepted) {
            throw new Error(`Reserve A rejected: ${reservation.reason}`);
          }
          state.env.attemptA = reservation;
          return finish(
            state,
            `reserve-a:${attemptId}:r${reservation.loop.revision}:e${reservation.lease.epoch}:cost-${reservation.reservation.requested.costMicros}`,
          );
        }
        if (event.type === "contend-slot-b") {
          const loop = currentLoop(state);
          const attemptId = controls.ids.next("attempt");
          const rejected = apply(
            state,
            "admission",
            "reserve-b-slot",
            { contender: "b-slot" },
            (ctx) => ctx.reserveAttempt({
              loopId: loop.loopId,
              expectedRevision: loop.revision,
              expectedEpoch: loop.epoch,
              role: "reviewer",
              attemptId,
              leaseId: controls.ids.next("lease"),
              reservationId: controls.ids.next("res"),
              requested: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 30 },
              pricing: { kind: "priced" },
            }),
          );
          if (rejected.accepted || rejected.reason !== "SLOT_BUSY") {
            throw new Error("Slot contender was not rejected with SLOT_BUSY");
          }
          return finish(state, `contend-slot-b:${attemptId}:${rejected.reason}`);
        }
        if (event.type === "settle-uncertain") {
          const loop = currentLoop(state);
          const attemptA = state.env.attemptA;
          if (attemptA === undefined) throw new Error("Attempt A is missing");
          const providerAttemptId = controls.ids.next("provider");
          state.env.providerUncertain = providerAttemptId;
          const settled = apply(
            state,
            "usage",
            "settle-p1-uncertain",
            { providerAttemptId },
            (ctx) => ctx.settleUsage({
              loopId: loop.loopId,
              attemptId: attemptA.attempt.attemptId,
              providerAttemptId,
              epoch: attemptA.lease.epoch,
              usage: null,
              certainty: "uncertain",
              final: true,
            }),
          );
          if (!settled.accepted || settled.receipt.status !== "uncertain") {
            throw new Error("Uncertain usage was not retained");
          }
          if (settled.reservation.outstanding.costMicros !==
              attemptA.reservation.requested.costMicros) {
            throw new Error("Uncertain usage released the hold");
          }
          return finish(
            state,
            `settle-uncertain:${providerAttemptId}:outstanding-${settled.reservation.outstanding.costMicros}`,
          );
        }
        if (event.type === "duplicate-uncertain") {
          const loop = currentLoop(state);
          const attemptA = state.env.attemptA;
          const providerAttemptId = state.env.providerUncertain;
          if (attemptA === undefined || providerAttemptId === undefined) {
            throw new Error("Uncertain settlement state is missing");
          }
          const duplicate = apply(
            state,
            "usage",
            "settle-p1-duplicate-uncertain",
            { providerAttemptId },
            (ctx) => ctx.settleUsage({
              loopId: loop.loopId,
              attemptId: attemptA.attempt.attemptId,
              providerAttemptId,
              epoch: attemptA.lease.epoch,
              usage: null,
              certainty: "uncertain",
              final: true,
            }),
          );
          if (!duplicate.accepted || !duplicate.duplicate) {
            throw new Error("Duplicate uncertain settlement was not deduplicated");
          }
          return finish(
            state,
            `duplicate-uncertain:${providerAttemptId}:outstanding-${duplicate.reservation.outstanding.costMicros}`,
          );
        }
        if (event.type === "reconcile-uncertain") {
          const loop = currentLoop(state);
          const attemptA = state.env.attemptA;
          const providerAttemptId = state.env.providerUncertain;
          if (attemptA === undefined || providerAttemptId === undefined) {
            throw new Error("Uncertain settlement state is missing");
          }
          const reconciled = apply(
            state,
            "usage",
            "settle-p1-reconcile",
            { providerAttemptId },
            (ctx) => ctx.settleUsage({
              loopId: loop.loopId,
              attemptId: attemptA.attempt.attemptId,
              providerAttemptId,
              epoch: attemptA.lease.epoch,
              usage: { iterations: 1, costMicros: 40 },
              certainty: "exact",
              final: true,
            }),
          );
          if (
            !reconciled.accepted || !reconciled.reconciled ||
            reconciled.reservation.status !== "settled" ||
            !isZero(reconciled.reservation.outstanding)
          ) {
            throw new Error("Uncertain usage did not reconcile to a settled hold");
          }
          return finish(
            state,
            `reconcile-uncertain:${providerAttemptId}:spent-${reconciled.reservation.requested.costMicros - reconciled.reservation.outstanding.costMicros}`,
          );
        }
        if (event.type === "duplicate-charge") {
          const loop = currentLoop(state);
          const attemptA = state.env.attemptA;
          const providerAttemptId = state.env.providerUncertain;
          if (attemptA === undefined || providerAttemptId === undefined) {
            throw new Error("Uncertain settlement state is missing");
          }
          const duplicate = apply(
            state,
            "usage",
            "settle-p1-duplicate-charge",
            { providerAttemptId },
            (ctx) => ctx.settleUsage({
              loopId: loop.loopId,
              attemptId: attemptA.attempt.attemptId,
              providerAttemptId,
              epoch: attemptA.lease.epoch,
              usage: { iterations: 1, costMicros: 40 },
              certainty: "exact",
              final: true,
            }),
          );
          if (!duplicate.accepted || !duplicate.duplicate) {
            throw new Error("Duplicate charge was not deduplicated");
          }
          const totals = live.getLedgerTotals({ loopId: loop.loopId });
          if (totals.spent.costMicros !== 40) {
            throw new Error("Duplicate charge changed spent cost");
          }
          return finish(
            state,
            `duplicate-charge:${providerAttemptId}:spent-${totals.spent.costMicros}`,
          );
        }
        if (event.type === "release-a") {
          const loop = currentLoop(state);
          const attemptA = state.env.attemptA;
          if (attemptA === undefined) throw new Error("Attempt A is missing");
          const released = apply(
            state,
            "lease",
            "release-a",
            { attemptId: attemptA.attempt.attemptId },
            (ctx) => ctx.releaseLease({
              loopId: loop.loopId,
              attemptId: attemptA.attempt.attemptId,
              leaseId: attemptA.lease.leaseId,
              expectedEpoch: attemptA.lease.epoch,
            }),
          );
          if (!released.accepted) throw new Error("Lease A release failed");
          return finish(state, `release-a:${attemptA.lease.leaseId}:r${released.loop.revision}`);
        }
        if (event.type === "reserve-contender-b-late") {
          const loop = currentLoop(state);
          const attemptId = controls.ids.next("attempt");
          const reserved = apply(
            state,
            "admission",
            "reserve-b-late",
            { contender: "b-late" },
            (ctx) => ctx.reserveAttempt({
              loopId: loop.loopId,
              expectedRevision: loop.revision,
              expectedEpoch: loop.epoch,
              role: "reviewer",
              attemptId,
              leaseId: controls.ids.next("lease"),
              reservationId: controls.ids.next("res"),
              requested: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 10 },
              pricing: { kind: "bounded", upperBoundMicros: 40 },
            }),
          );
          if (
            !reserved.accepted ||
            reserved.reservation.requested.costMicros !== 40 ||
            reserved.reservation.pricingUpperBoundMicros !== 40
          ) {
            throw new Error("Bounded reviewer reservation was not normalized");
          }
          state.env.attemptB = reserved;
          return finish(
            state,
            `reserve-b-late:${attemptId}:r${reserved.loop.revision}:e${reserved.lease.epoch}:cost-${reserved.reservation.requested.costMicros}`,
          );
        }
        if (event.type === "settle-stale-a") {
          const loop = currentLoop(state);
          const attemptA = state.env.attemptA;
          const attemptB = state.env.attemptB;
          if (attemptA === undefined || attemptB === undefined) {
            throw new Error("Settlement attempts are missing");
          }
          const providerAttemptId = controls.ids.next("provider");
          state.env.providerStale = providerAttemptId;
          const stale = apply(
            state,
            "usage",
            "settle-p2-stale",
            { providerAttemptId },
            (ctx) => ctx.settleUsage({
              loopId: loop.loopId,
              attemptId: attemptA.attempt.attemptId,
              providerAttemptId,
              epoch: attemptA.lease.epoch,
              usage: { costMicros: 10 },
              certainty: "exact",
              final: true,
              decision: "release",
            }),
          );
          if (
            !stale.accepted || !stale.stale || stale.decisionApplied ||
            !stale.staleDecision || stale.lease !== undefined
          ) {
            throw new Error("Stale late usage applied a stale worker decision");
          }
          const active = live.getActiveLease();
          const current = currentLoop(state);
          if (active?.leaseId !== attemptB.lease.leaseId || current.revision !== loop.revision) {
            throw new Error("Stale decision mutated current ownership");
          }
          return finish(
            state,
            `settle-stale-a:${providerAttemptId}:stale-${stale.stale}:spent-${live.getLedgerTotals({ loopId: loop.loopId }).spent.costMicros}`,
          );
        }
        if (event.type === "duplicate-stale-a") {
          const loop = currentLoop(state);
          const attemptA = state.env.attemptA;
          const providerAttemptId = state.env.providerStale;
          if (attemptA === undefined || providerAttemptId === undefined) {
            throw new Error("Stale settlement state is missing");
          }
          const duplicate = apply(
            state,
            "usage",
            "settle-p2-duplicate-stale",
            { providerAttemptId },
            (ctx) => ctx.settleUsage({
              loopId: loop.loopId,
              attemptId: attemptA.attempt.attemptId,
              providerAttemptId,
              epoch: attemptA.lease.epoch,
              usage: { costMicros: 10 },
              certainty: "exact",
              final: true,
              decision: "release",
            }),
          );
          if (!duplicate.accepted || !duplicate.duplicate || !duplicate.stale) {
            throw new Error("Duplicate stale settlement was not deduplicated");
          }
          const totals = live.getLedgerTotals({ loopId: loop.loopId });
          if (totals.spent.costMicros !== 50) {
            throw new Error("Duplicate stale charge changed spent cost");
          }
          return finish(
            state,
            `duplicate-stale-a:${providerAttemptId}:spent-${totals.spent.costMicros}`,
          );
        }
        if (event.type === "settle-b") {
          const loop = currentLoop(state);
          const attemptB = state.env.attemptB;
          if (attemptB === undefined) throw new Error("Attempt B is missing");
          const providerAttemptId = controls.ids.next("provider");
          const settled = apply(
            state,
            "usage",
            "settle-p3-b",
            { providerAttemptId },
            (ctx) => ctx.settleUsage({
              loopId: loop.loopId,
              attemptId: attemptB.attempt.attemptId,
              providerAttemptId,
              epoch: attemptB.lease.epoch,
              usage: { iterations: 1, costMicros: 20 },
              certainty: "exact",
              final: true,
              decision: "release",
            }),
          );
          if (
            !settled.accepted || settled.stale || !settled.decisionApplied ||
            settled.staleDecision || settled.lease?.status !== "released"
          ) {
            throw new Error("Current settlement did not release the writer lease");
          }
          return finish(
            state,
            `settle-b:${providerAttemptId}:r${settled.loopRevision}:lease-${settled.lease.leaseId}-released`,
          );
        }
        if (event.type === "reserve-over-cap") {
          const loop = currentLoop(state);
          const attemptId = controls.ids.next("attempt");
          const rejected = apply(
            state,
            "admission",
            "reserve-over-cap",
            { contender: "over-cap" },
            (ctx) => ctx.reserveAttempt({
              loopId: loop.loopId,
              expectedRevision: loop.revision,
              expectedEpoch: loop.epoch,
              role: "worker",
              attemptId,
              leaseId: controls.ids.next("lease"),
              reservationId: controls.ids.next("res"),
              requested: { iterations: 1, toolCalls: 1, durationMs: 10, costMicros: 40 },
              pricing: { kind: "priced" },
            }),
          );
          if (
            rejected.accepted || rejected.reason !== "LIMIT_EXCEEDED" ||
            rejected.dimension !== "costMicros" || rejected.scope !== "contract" ||
            rejected.limit !== 100 || rejected.required !== 110
          ) {
            throw new Error("Over-cap reservation was not rejected accurately");
          }
          if (live.getAttempt(attemptId) !== undefined) {
            throw new Error("Rejected reservation created an attempt");
          }
          return finish(state, `reserve-over-cap:${attemptId}:${rejected.reason}`);
        }
        throw new RangeError("Invalid budget simulation action");
      },
    });
    const snapshot = buildSnapshot(env.store, env.loopId, env.receiptKeys);
    assertBudgetInvariants(snapshot, env.contract);
    return {
      seed,
      status: result.status,
      steps: result.steps,
      snapshot,
      trace: result.trace,
    };
  } finally {
    if (store !== undefined) {
      try {
        store.close();
      } catch {
        // Preserve the original failure while cleaning the disposable home.
      }
    }
    home.dispose();
  }
}

describe("budget arithmetic and pricing policy", () => {
  test("uses bounded integer arithmetic and requires defensible cost bounds", () => {
    const zero = createBudgetAmounts({ ...ZERO_BUDGET_AMOUNTS });
    const amounts = createBudgetAmounts({
      attempts: 1, iterations: 2, toolCalls: 3, durationMs: 4, costMicros: 50,
    });
    expect(() => createBudgetAmounts({ ...amounts, costMicros: -1 })).toThrow(RangeError);
    expect(() => createBudgetAmounts({ ...amounts, costMicros: 1.5 })).toThrow(RangeError);
    expect(() => createBudgetAmounts({ ...amounts, extra: 1 })).toThrow(RangeError);
    expect(() => adjustOutstanding({
      requested: amounts,
      outstanding: amounts,
      delta: { ...amounts, costMicros: Number.MAX_SAFE_INTEGER + 1 },
    })).toThrow(RangeError);

    expect(checkBudgetFit({
      spent: amounts,
      outstanding: amounts,
      requested: amounts,
      limits: { maxCostMicros: 150, maxIterations: 6 },
    })).toEqual({ ok: true });
    expect(checkBudgetFit({
      spent: amounts,
      outstanding: amounts,
      requested: amounts,
      limits: { maxCostMicros: 149 },
    })).toEqual({ ok: false, dimension: "costMicros", limit: 149, required: 150 });
    expect(checkBudgetFit({
      spent: amounts,
      outstanding: amounts,
      requested: amounts,
      limits: { maxIterations: 6 },
    })).toEqual({ ok: true });
    const huge = createBudgetAmounts({
      attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: Number.MAX_SAFE_INTEGER,
    });
    const overflow = checkBudgetFit({
      spent: huge,
      outstanding: zero,
      requested: createBudgetAmounts({ ...zero, costMicros: 1 }),
      limits: { maxCostMicros: Number.MAX_SAFE_INTEGER },
    });
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) expect(overflow.required).toBe(Number.MAX_SAFE_INTEGER);

    expect(resolveCostReservation({
      pricing: { kind: "priced" },
      requestedCostMicros: 25,
    })).toEqual({
      ok: true,
      reservation: { kind: "priced", costMicros: 25 },
    });
    expect(resolveCostReservation({
      pricing: { kind: "bounded", upperBoundMicros: 80 },
      requestedCostMicros: 25,
    })).toEqual({
      ok: true,
      reservation: { kind: "bounded", costMicros: 80, upperBoundMicros: 80 },
    });
    expect(resolveCostReservation({
      pricing: { kind: "bounded", upperBoundMicros: 80 },
      requestedCostMicros: 120,
    })).toEqual({
      ok: true,
      reservation: { kind: "bounded", costMicros: 120, upperBoundMicros: 80 },
    });
    for (const pricing of [
      undefined,
      null,
      {},
      { kind: "unpriced" },
      { kind: "bounded" },
      { kind: "bounded", upperBoundMicros: 0 },
      { kind: "bounded", upperBoundMicros: 1.5 },
      { kind: "bounded", upperBoundMicros: -5 },
      { kind: "unknown", upperBoundMicros: 10 },
      { kind: "priced", upperBoundMicros: 10 },
    ]) {
      expect(resolveCostReservation({ pricing, requestedCostMicros: 25 }))
        .toEqual({ ok: false, reason: "UNPRICED" });
    }
    expect(() => resolveCostReservation({
      pricing: { kind: "priced" },
      requestedCostMicros: -1,
    })).toThrow(RangeError);

    expect(adjustOutstanding({
      requested: amounts,
      outstanding: amounts,
      delta: {
        attempts: 1, iterations: 1, toolCalls: 4, durationMs: -2, costMicros: 100,
      },
    })).toEqual({
      attempts: 0, iterations: 1, toolCalls: 0, durationMs: 4, costMicros: 0,
    });
    expect(adjustOutstanding({
      requested: createBudgetAmounts({ ...zero, durationMs: 4 }),
      outstanding: createBudgetAmounts({ ...zero, durationMs: 2 }),
      delta: { ...zero, durationMs: -2 },
    }).durationMs).toBe(4);

    const caps: AdmissionCaps = normalizeAdmissionCaps({
      global: { maxCostMicros: 300 },
      lifetime: { maxAttempts: 2, maxIterations: 5 },
    });
    expect(caps).toEqual({
      global: { maxCostMicros: 300 },
      lifetime: { maxAttempts: 2, maxIterations: 5 },
    });
    expect(normalizeAdmissionCaps(undefined)).toEqual({});
    for (const invalid of [
      { global: { maxCostMicros: 0 } },
      { global: { unknown: 1 } },
      { unknown: {} },
      { lifetime: { maxAttempts: -1 } },
    ]) {
      expect(() => normalizeAdmissionCaps(invalid)).toThrow(RangeError);
    }
  });
});

describe("deterministic admission and ledger simulation", () => {
  test("F08: seeded contenders, uncertainty, duplicates and stale usage replay durably", () => {
    const first = runBudgetSimulation(31);
    const second = runBudgetSimulation(31);
    expect(second).toEqual(first);
    expect(first.status).toBe("done");
    expect(first.steps).toBe(ACTIONS.length);
    expect(first.trace.map((entry) => entry.type)).toEqual([...ACTIONS]);
    expect(runBudgetSimulation(32).trace).not.toEqual(first.trace);
    expect(JSON.stringify(first)).not.toContain("canary");

    const { snapshot } = first;
    expect(snapshot.loop).toMatchObject({
      revision: 5,
      epoch: 2,
      desired: "running",
      observed: "active",
    });
    expect(snapshot.attempts).toHaveLength(2);
    expect(snapshot.attempts.map((attempt) => [attempt.role, attempt.ordinal, attempt.status]))
      .toEqual([
        ["worker", 1, "reserved"],
        ["reviewer", 2, "reserved"],
      ]);
    expect(new Set(snapshot.attempts.map((attempt) => attempt.taskId)).size).toBe(1);
    expect(snapshot.leases.map((lease) => lease.status).sort()).toEqual(["released", "released"]);
    expect(snapshot.reservations).toHaveLength(2);
    for (const reservation of snapshot.reservations) {
      expect(reservation.status).toBe("settled");
      expect(reservation.outstanding).toEqual({
        attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0,
      });
    }
    expect(snapshot.reservations[1]).toMatchObject({
      role: "reviewer",
      pricingKind: "bounded",
      pricingUpperBoundMicros: 40,
      requested: {
        attempts: 1, iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 40,
      },
    });
    expect(snapshot.receipts).toHaveLength(3);
    expect(snapshot.receipts.map((receipt) => ({
      status: receipt.status,
      certainty: receipt.certainty,
      attempts: receipt.usage.attempts,
      cost: receipt.usage.costMicros,
      stale: receipt.stale,
      decisionApplied: receipt.decisionApplied,
      staleDecision: receipt.staleDecision,
    }))).toEqual([
      {
        status: "reconciled",
        certainty: "exact",
        attempts: 1,
        cost: 40,
        stale: false,
        decisionApplied: false,
        staleDecision: false,
      },
      {
        status: "settled",
        certainty: "exact",
        attempts: 0,
        cost: 10,
        stale: true,
        decisionApplied: false,
        staleDecision: true,
      },
      {
        status: "settled",
        certainty: "exact",
        attempts: 1,
        cost: 20,
        stale: false,
        decisionApplied: true,
        staleDecision: false,
      },
    ]);
    expect(snapshot.totals).toEqual({
      spent: { attempts: 2, iterations: 2, toolCalls: 0, durationMs: 0, costMicros: 70 },
      outstanding: { attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0 },
    });
    expect(snapshot.outbox.map((intent) => intent.kind)).toEqual([
      "admission.activate", "attempt.dispatch", "attempt.dispatch",
    ]);
    expect(snapshot.outbox.some((intent) => intent.key.includes("over-cap"))).toBe(false);
    expect(snapshot.events.filter((event) => event.type === "admission.rejected"))
      .toHaveLength(2);
    expect(snapshot.events.filter((event) => event.type === "usage.settled")).toHaveLength(6);
    expect(snapshot.events.filter((event) => event.type === "usage.reconciled"))
      .toHaveLength(1);
    expect(snapshot.receiptKeys).toEqual([
      "start",
      "reserve-a",
      "reserve-b-slot",
      "settle-p1-uncertain",
      "settle-p1-duplicate-uncertain",
      "settle-p1-reconcile",
      "settle-p1-duplicate-charge",
      "release-a",
      "reserve-b-late",
      "settle-p2-stale",
      "settle-p2-duplicate-stale",
      "settle-p3-b",
      "reserve-over-cap",
    ]);
  });

  test("F08: invariant oracle rejects duplicate charges, released uncertainty and cap overruns", () => {
    const contract = simulationContract();
    const base = runBudgetSimulation(41).snapshot;
    assertBudgetInvariants(base, contract);

    const duplicate = copySnapshot(base);
    duplicate.receipts.push({ ...duplicate.receipts[0]! });
    expect(() => assertBudgetInvariants(duplicate, contract))
      .toThrow(/F08 invariant: duplicate provider attempt charge/);

    const duplicateAttemptId = copySnapshot(base);
    duplicateAttemptId.attempts.push({ ...duplicateAttemptId.attempts[0]! });
    expect(() => assertBudgetInvariants(duplicateAttemptId, contract))
      .toThrow(/F08 invariant: duplicate attempt id/);

    const duplicateOrdinal = copySnapshot(base);
    duplicateOrdinal.attempts.push({
      ...duplicateOrdinal.attempts[0]!,
      attemptId: "attempt-different-id-same-ordinal",
    });
    expect(() => assertBudgetInvariants(duplicateOrdinal, contract))
      .toThrow(/F08 invariant: duplicate attempt ordinal/);

    const releasedUncertainty = copySnapshot(base);
    releasedUncertainty.reservations[0]!.status = "uncertain";
    expect(() => assertBudgetInvariants(releasedUncertainty, contract))
      .toThrow(/F08 invariant: uncertain hold released/);

    const heldUncertainty = copySnapshot(base);
    heldUncertainty.reservations[0]!.status = "uncertain";
    heldUncertainty.reservations[0]!.outstanding = {
      attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 1,
    };
    heldUncertainty.totals.outstanding = {
      attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 1,
    };
    expect(() => assertBudgetInvariants(heldUncertainty, contract)).not.toThrow();

    const overCap = copySnapshot(base);
    overCap.receipts[0]!.usage = {
      ...overCap.receipts[0]!.usage,
      costMicros: overCap.receipts[0]!.usage.costMicros + 40,
    };
    overCap.totals.spent = {
      ...overCap.totals.spent,
      costMicros: overCap.totals.spent.costMicros + 40,
    };
    expect(() => assertBudgetInvariants(overCap, contract))
      .toThrow(/F08 invariant: budget cap exceeded on costMicros/);

    const staleDecision = copySnapshot(base);
    staleDecision.receipts[1]!.decisionApplied = true;
    expect(() => assertBudgetInvariants(staleDecision, contract))
      .toThrow(/F08 invariant: stale worker decision applied/);

    const mismatchedTotals = copySnapshot(base);
    mismatchedTotals.totals = {
      ...mismatchedTotals.totals,
      spent: {
        ...mismatchedTotals.totals.spent,
        costMicros: mismatchedTotals.totals.spent.costMicros + 1,
      },
    };
    expect(() => assertBudgetInvariants(mismatchedTotals, contract))
      .toThrow(/F08 invariant: spent mismatch on costMicros/);
  });
});
