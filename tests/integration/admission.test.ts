import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import {
  createGoalContract, createSeededIds,
  type AdmissionCaps, type AttemptLimits, type GoalContract, type GoalContractInput, type IdSource,
} from "@looper/core";
import {
  ATTEMPT_DISPATCH_KIND, STORE_MIGRATIONS, STORE_SCHEMA_VERSION, openStore,
  type AttemptRequest, type AttemptReserved, type LeaseReleased, type ReserveAttemptInput,
  type ReserveAttemptResult, type SettleUsageInput, type SettleUsageResult,
  type StartGoalInput, type StartGoalResult, type Store, type TransitionContext,
} from "@looper/daemon";
import { afterEach, describe, expect, test } from "vitest";
import { createTestHome, type TestHome } from "../support/home.js";
import { createVirtualClock } from "../support/virtual-clock.js";

const PROJECT_ROOT = "/tmp/looper-admission-project";
const BASE_SHA = "a".repeat(40);
const DEFAULT_LIMITS: AttemptLimits = {
  maxAttempts: 3,
  maxIterations: 10,
  maxToolCalls: 100,
  maxDurationMs: 10_000,
  maxCostMicros: 1_000,
};

const homes: TestHome[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // Keep teardown going after a failed assertion.
    }
  }
  for (const home of homes.splice(0)) home.dispose();
});

function makeHome(): TestHome {
  const home = createTestHome("looper-admission-");
  homes.push(home);
  return home;
}

function open(home: TestHome, options: Parameters<typeof openStore>[1] = {
  clock: () => new Date(Date.UTC(2026, 0, 1)),
}): Store {
  const store = openStore(home.home, options);
  stores.push(store);
  return store;
}

function failure(code: string): ReturnType<typeof expect.objectContaining> {
  return expect.objectContaining({ name: "StoreError", code });
}

function makeContract(options: {
  readonly limits?: Partial<AttemptLimits>;
  readonly goal?: string;
  readonly revision?: number;
} = {}): GoalContract {
  const input: GoalContractInput = {
    ...(options.revision === undefined ? {} : { revision: options.revision }),
    goal: options.goal ?? "Fix the failing fixture",
    acceptance: [{ id: "A1", statement: "Fixture passes" }],
    checks: [{ id: "unit", argv: ["pnpm", "test"], timeoutMs: 60_000 }],
    review: { path: "independent" },
    policy: { mode: "goal", delivery: "local" },
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    model: { provider: "test", model: "model-1" },
    project: { projectId: "proj-1", root: PROJECT_ROOT },
    baseSha: BASE_SHA,
    excludedDirtyPaths: ["notes.md"],
  };
  return createGoalContract(input);
}

interface Started {
  readonly loopId: string;
  readonly runId: string;
  readonly taskId: string;
}

function startGoal(
  store: Store,
  contract: GoalContract,
  ids: IdSource,
  options: {
    readonly key?: string;
    readonly payload?: unknown;
    readonly caps?: AdmissionCaps;
    readonly actor?: "user";
    readonly confirmedDigest?: string;
    readonly contractOverride?: GoalContract;
    readonly loopId?: string;
  } = {},
) {
  const loopId = options.loopId ?? ids.next("loop");
  const runId = ids.next("run");
  const taskId = ids.next("task");
  const payload = options.payload ?? { loopId, runId, taskId, digest: contract.contentDigest };
  const result = store.applyOnce("loop", options.key ?? `start:${loopId}`, payload, (ctx) =>
    ctx.startGoal({
      loopId,
      runId,
      taskId,
      actor: options.actor ?? "user",
      contract: options.contractOverride ?? contract,
      confirmedDigest: options.confirmedDigest ?? contract.contentDigest,
      ...(options.caps === undefined ? {} : { caps: options.caps }),
    }));
  return { ...result, loopId, runId, taskId };
}

function reserveInput(options: {
  readonly loopId: string;
  readonly expectedRevision: number;
  readonly expectedEpoch: number;
  readonly attemptId: string;
  readonly leaseId?: string;
  readonly reservationId?: string;
  readonly role?: "worker" | "reviewer";
  readonly requested?: AttemptRequest;
  readonly pricing?: ReserveAttemptInput["pricing"];
}): ReserveAttemptInput {
  return {
    loopId: options.loopId,
    expectedRevision: options.expectedRevision,
    expectedEpoch: options.expectedEpoch,
    role: options.role ?? "worker",
    attemptId: options.attemptId,
    leaseId: options.leaseId ?? `lease-${options.attemptId}`,
    reservationId: options.reservationId ?? `res-${options.attemptId}`,
    requested: options.requested ?? {
      iterations: 1,
      toolCalls: 1,
      durationMs: 100,
      costMicros: 100,
    },
    pricing: options.pricing ?? { kind: "priced" },
  };
}

function reserve(
  store: Store,
  input: ReserveAttemptInput,
  key = `reserve:${input.attemptId}`,
): ReserveAttemptResult {
  return store.applyOnce("admission", key, { attemptId: input.attemptId }, (ctx) =>
    ctx.reserveAttempt(input)).result;
}

let settleKeys = 0;
function settle(
  store: Store,
  input: SettleUsageInput,
  key?: string,
): SettleUsageResult {
  const mutationKey = key ?? `settle:${input.providerAttemptId}:${++settleKeys}`;
  return store.applyOnce("usage", mutationKey, {
    providerAttemptId: input.providerAttemptId,
    attemptId: input.attemptId,
  }, (ctx) => ctx.settleUsage(input)).result;
}

function release(
  store: Store,
  input: { loopId: string; attemptId: string; expectedEpoch: number },
  key = `release:${input.attemptId}:${input.expectedEpoch}`,
): boolean {
  return store.applyOnce("lease", key, {
    loopId: input.loopId,
    attemptId: input.attemptId,
  }, (ctx) => ctx.releaseLease(input)).result.accepted;
}

function acceptedReservation(result: ReserveAttemptResult): AttemptReserved {
  expect(result.accepted, JSON.stringify(result)).toBe(true);
  if (!result.accepted) throw new Error("Reservation was rejected");
  return result;
}

function acceptedRelease(result: LeaseReleased | { accepted: false }): LeaseReleased {
  expect(result.accepted).toBe(true);
  if (!result.accepted) throw new Error("Lease release was rejected");
  return result;
}

const DAEMON_DIST_URL = new URL("../../packages/daemon/dist/index.js", import.meta.url).href;

interface ContenderConfig {
  readonly contender: string;
  readonly loopId: string;
  readonly role: "worker" | "reviewer";
  readonly mode: "slot" | "money";
  readonly attemptId: string;
  readonly leaseId: string;
  readonly reservationId: string;
}

interface ContenderOutcome {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly dimension?: string;
  readonly scope?: string;
  readonly limit?: number;
  readonly required?: number;
  readonly currentRevision?: number;
  readonly currentEpoch?: number;
  readonly attemptId?: string;
  readonly leaseId?: string;
  readonly reservationId?: string;
  readonly leaseStatus?: string;
  readonly loopRevision?: number;
}

const CONTENDER_SCRIPT = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
  const daemon = await import(workerData.daemonUrl);
  let store;
  let message;
  try {
    store = daemon.openStore(workerData.home, {
      clock: () => new Date(workerData.clockMs),
    });
    const loop = store.getLoop(workerData.loopId);
    if (loop === undefined) throw new Error("Contender loop is missing");
    const signal = new Int32Array(workerData.barrier);
    parentPort.postMessage({ type: "ready", contender: workerData.contender });
    while (Atomics.load(signal, 0) === 0) Atomics.wait(signal, 0, 0);
    const input = {
      loopId: loop.loopId,
      expectedRevision: loop.revision,
      expectedEpoch: loop.epoch,
      role: workerData.role,
      attemptId: workerData.attemptId,
      leaseId: workerData.leaseId,
      reservationId: workerData.reservationId,
      requested: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 60 },
      pricing: { kind: "priced" },
    };
    const outcome = store.applyOnce(
      "admission",
      "contend-" + workerData.contender,
      { contender: workerData.contender },
      (ctx) => {
        const reserved = ctx.reserveAttempt(input);
        if (!reserved.accepted) {
          return {
            accepted: false,
            reason: reserved.reason,
            ...(reserved.dimension === undefined ? {} : { dimension: reserved.dimension }),
            ...(reserved.scope === undefined ? {} : { scope: reserved.scope }),
            ...(reserved.limit === undefined ? {} : { limit: reserved.limit }),
            ...(reserved.required === undefined ? {} : { required: reserved.required }),
            ...(reserved.currentRevision === undefined
              ? {}
              : { currentRevision: reserved.currentRevision }),
            ...(reserved.currentEpoch === undefined
              ? {}
              : { currentEpoch: reserved.currentEpoch }),
          };
        }
        if (workerData.mode === "money") {
          const released = ctx.releaseLease({
            loopId: loop.loopId,
            attemptId: workerData.attemptId,
            leaseId: workerData.leaseId,
            expectedEpoch: reserved.lease.epoch,
          });
          if (!released.accepted) {
            throw new Error("Winner lease release failed: " + released.reason);
          }
          return {
            accepted: true,
            attemptId: reserved.attempt.attemptId,
            leaseId: reserved.lease.leaseId,
            reservationId: reserved.reservation.reservationId,
            leaseStatus: released.lease.status,
            loopRevision: released.loop.revision,
          };
        }
        return {
          accepted: true,
          attemptId: reserved.attempt.attemptId,
          leaseId: reserved.lease.leaseId,
          reservationId: reserved.reservation.reservationId,
          leaseStatus: reserved.lease.status,
          loopRevision: reserved.loop.revision,
        };
      },
    ).result;
    message = { type: "result", contender: workerData.contender, outcome };
  } catch (error) {
    message = {
      type: "error",
      contender: workerData.contender,
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (store !== undefined) {
      try {
        store.close();
      } catch {}
    }
    parentPort.postMessage(message);
    parentPort.close();
  }
})().catch((error) => {
  parentPort.postMessage({
    type: "error",
    contender: workerData.contender,
    message: error instanceof Error ? error.message : String(error),
  });
  parentPort.close();
});
`;

function runSimultaneousContenders(
  home: TestHome,
  configs: readonly ContenderConfig[],
): Promise<Map<string, ContenderOutcome>> {
  const barrier = new SharedArrayBuffer(4);
  const signal = new Int32Array(barrier);
  const workers: Worker[] = [];
  const readyPromises: Promise<void>[] = [];
  const resultPromises: Promise<ContenderOutcome>[] = [];
  const clockMs = Date.UTC(2026, 1, 10);
  for (const config of configs) {
    const worker = new Worker(CONTENDER_SCRIPT, {
      eval: true,
      workerData: {
        ...config,
        daemonUrl: DAEMON_DIST_URL,
        home: home.home,
        clockMs,
        barrier,
      },
    });
    workers.push(worker);
    let readySettled = false;
    let resultSettled = false;
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    let resolveResult!: (outcome: ContenderOutcome) => void;
    let rejectResult!: (error: Error) => void;
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const resultPromise = new Promise<ContenderOutcome>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    readyPromise.catch(() => undefined);
    resultPromise.catch(() => undefined);
    const fail = (error: Error): void => {
      if (!readySettled) {
        readySettled = true;
        rejectReady(error);
      }
      if (!resultSettled) {
        resultSettled = true;
        rejectResult(error);
      }
    };
    worker.on("message", (message: unknown) => {
      if (typeof message !== "object" || message === null) return;
      const record = message as Record<string, unknown>;
      if (record.type === "ready" && !readySettled) {
        readySettled = true;
        resolveReady();
      } else if (record.type === "result" && !resultSettled) {
        resultSettled = true;
        resolveResult(record.outcome as ContenderOutcome);
      } else if (record.type === "error") {
        fail(new Error(String(record.message)));
      }
    });
    worker.on("error", (error) => fail(error instanceof Error ? error : new Error(String(error))));
    worker.on("exit", (code) => {
      if (!resultSettled) fail(new Error(`Contender ${config.contender} exited with code ${code}`));
    });
    readyPromises.push(readyPromise);
    resultPromises.push(resultPromise);
  }
  return (async () => {
    try {
      await Promise.all(readyPromises);
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0, configs.length);
      const outcomes = await Promise.all(resultPromises);
      const mapped = new Map<string, ContenderOutcome>();
      for (const [index, outcome] of outcomes.entries()) {
        mapped.set(configs[index]!.contender, outcome);
      }
      return mapped;
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate().catch(() => undefined)));
    }
  })();
}

describe("goal run persistence and admission ledger", () => {
  test("upgrades v1 stores, preserves M0 data and rolls back a failed v2 upgrade", () => {
    const home = makeHome();
    const clock = () => new Date(Date.UTC(2026, 0, 1));
    const v1 = open(home, { clock, migrations: [STORE_MIGRATIONS[0]!] });
    expect(v1.health()).toMatchObject({
      schemaVersion: 1, revision: 0, lastSequence: 0,
    });
    const priorPayload = { expectedRevision: 0, value: "prior" };
    v1.applyOnce("test", "prior", priorPayload, (ctx) => {
      ctx.expectRevision(0);
      ctx.setMetadata("counter", "42");
      ctx.emit({ type: "test.prior", correlationId: "cmd-prior", data: { kept: true } });
      ctx.enqueue({ key: "effect-prior", kind: "test.effect", payload: { kept: true } });
      return { accepted: true, kept: "yes" };
    });
    v1.close();
    stores.length = 0;

    const phaseTwoMigration = STORE_MIGRATIONS[1]!;
    expect(() => openStore(home.home, {
      clock,
      faults: {
        migration: (info) => {
          if (
            info.version === phaseTwoMigration.version && info.stage === "after"
          ) {
            throw new Error("interrupted v2 upgrade");
          }
        },
      },
    })).toThrow(failure("MIGRATION_FAILED"));

    const stillV1 = open(home, { clock, migrations: [STORE_MIGRATIONS[0]!] });
    expect(stillV1.health()).toMatchObject({
      schemaVersion: 1, revision: 1, lastSequence: 1,
    });
    expect(stillV1.getMetadata("counter")).toBe("42");
    expect(stillV1.readReceipt("test", "prior")).toMatchObject({
      result: { accepted: true, kept: "yes" },
    });
    expect(stillV1.readEvents(0, 10).events.map((event) => event.type)).toEqual(["test.prior"]);
    expect(stillV1.listOutbox().map((intent) => intent.key)).toEqual(["effect-prior"]);
    stillV1.close();
    stores.length = 0;

    const upgraded = open(home, { clock });
    expect(upgraded.health()).toMatchObject({
      schemaVersion: STORE_SCHEMA_VERSION, revision: 1, lastSequence: 1,
    });
    expect(upgraded.getMetadata("counter")).toBe("42");
    expect(upgraded.readReceipt("test", "prior")).toMatchObject({
      result: { accepted: true, kept: "yes" },
    });
    expect(upgraded.applyOnce("test", "prior", priorPayload, () => {
      throw new Error("replay must not run");
    })).toMatchObject({ replayed: true, result: { accepted: true, kept: "yes" } });
    expect(upgraded.readEvents(0, 10).events.map((event) => event.type)).toEqual(["test.prior"]);
    expect(upgraded.listOutbox().map((intent) => intent.key)).toEqual(["effect-prior"]);
    expect(upgraded.getLoop("missing-loop")).toBeUndefined();

    const contract = makeContract();
    const started = startGoal(upgraded, contract, createSeededIds(1));
    expect(started.result.desired).toBe("running");
    expect(upgraded.getLoop(started.loopId)?.revision).toBe(1);
    expect(upgraded.readEvents(0, 50).events.map((event) => event.type)).toEqual([
      "test.prior", "goal.confirmed",
    ]);
    expect(upgraded.listOutbox().map((intent) => intent.key)).toEqual([
      "effect-prior", `${started.loopId}.r1.admission.activate`,
    ]);
    upgraded.close();
    stores.length = 0;

    const reopened = open(home, { clock });
    expect(reopened.health()).toMatchObject({
      schemaVersion: STORE_SCHEMA_VERSION, revision: 2, lastSequence: 2,
    });
    expect(reopened.getLoop(started.loopId)).toMatchObject({
      loopId: started.loopId,
      projectId: "proj-1",
      projectRoot: PROJECT_ROOT,
      desired: "running",
      observed: "active",
      revision: 1,
      contractRevision: 1,
      contentDigest: contract.contentDigest,
      epoch: 0,
    });
    expect(reopened.getContract(started.loopId)?.contract.contentDigest)
      .toBe(contract.contentDigest);
    expect(reopened.getRun(started.runId)).toMatchObject({
      actor: "user",
      baseRevision: 1,
      baseSha: BASE_SHA,
      profile: {
        provider: "test",
        model: "model-1",
        limits: DEFAULT_LIMITS,
      },
    });
    expect(reopened.getTask(started.taskId)).toMatchObject({
      kind: "goal",
      ordinal: 1,
      required: true,
      status: "pending",
    });
    expect(reopened.readReceipt("loop", `start:${started.loopId}`)).toMatchObject({
      result: { loopId: started.loopId, runId: started.runId, taskId: started.taskId },
    });
  });

  test("constructs one authorized run and task, replays regenerated IDs and rejects conflicts", () => {
    const home = makeHome();
    const clock = createVirtualClock({ start: "2026-02-01T00:00:00.000Z" });
    const store = open(home, { clock: () => clock.now() });
    const contract = makeContract();
    const ids = createSeededIds(7);
    const payload = {
      projectPath: PROJECT_ROOT,
      confirmedDigest: contract.contentDigest,
      request: "start-goal-1",
    };
    let transitions = 0;
    const first = store.applyOnce("loop", "start-1", payload, (ctx) => {
      transitions += 1;
      return ctx.startGoal({
        loopId: ids.next("loop"),
        runId: ids.next("run"),
        taskId: ids.next("task"),
        actor: "user",
        contract,
        confirmedDigest: contract.contentDigest,
        key: "confirm-1",
      });
    });
    expect(first.replayed).toBe(false);
    expect(first.result).toMatchObject({
      revision: 1,
      contentDigest: contract.contentDigest,
      desired: "running",
      observed: "active",
      loop: {
        projectId: "proj-1",
        projectRoot: PROJECT_ROOT,
        contractRevision: 1,
        epoch: 0,
        caps: {},
      },
      run: {
        actor: "user",
        baseRevision: 0,
        baseSha: BASE_SHA,
        status: "queued",
        profile: { provider: "test", model: "model-1", limits: DEFAULT_LIMITS },
      },
      task: {
        ordinal: 1,
        kind: "goal",
        status: "pending",
        required: true,
      },
    });
    const { loopId, runId, taskId } = first.result;
    expect(store.getLoop(loopId)).toEqual(first.result.loop);
    expect(store.listLoops()).toEqual([first.result.loop]);
    expect(store.getContract(loopId)?.contract.contentDigest).toBe(contract.contentDigest);
    expect(store.getRun(runId)).toEqual(first.result.run);
    expect(store.getTask(taskId)).toEqual(first.result.task);
    expect(store.listAttempts()).toEqual([]);
    expect(store.listReservations()).toEqual([]);
    expect(store.listUsageReceipts()).toEqual([]);
    expect(store.getActiveLease()).toBeUndefined();
    expect(store.getLedgerTotals()).toEqual({
      spent: { attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0 },
      outstanding: { attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0 },
    });
    expect(JSON.stringify(first.result)).not.toContain("undefined");
    expect(store.listOutbox()).toHaveLength(1);
    expect(store.listOutbox()[0]).toMatchObject({
      key: `${loopId}.r1.admission.activate`,
      kind: "admission.activate",
      payload: { loopId, contractRevision: 1, contentDigest: contract.contentDigest },
      status: "pending",
    });
    expect(store.readEvents(0, 10).events.map((event) => event.type))
      .toEqual(["goal.confirmed"]);

    // A lost reply retried with freshly generated candidate IDs must replay
    // the receipt and never create a second logical loop/run/task.
    const regenerated = createSeededIds(99);
    const replay = store.applyOnce("loop", "start-1", payload, (ctx) => {
      transitions += 1;
      return ctx.startGoal({
        loopId: regenerated.next("loop"),
        runId: regenerated.next("run"),
        taskId: regenerated.next("task"),
        actor: "user",
        contract,
        confirmedDigest: contract.contentDigest,
      });
    });
    expect(replay.replayed).toBe(true);
    expect(replay.result).toEqual(first.result);
    expect(transitions).toBe(1);
    expect(store.listLoops()).toHaveLength(1);
    expect(store.listOutbox()).toHaveLength(1);
    expect(store.readEvents(0, 10).events).toHaveLength(1);
    expect(store.readReceipt("loop", "start-1")?.result).toEqual(first.result);
    expect(() => store.applyOnce(
      "loop",
      "start-1",
      { ...payload, request: "different-body" },
      () => {
        throw new Error("conflicting transition must not run");
      },
    )).toThrow(failure("CONFLICT"));
    expect(store.health()).toMatchObject({ revision: 1, lastSequence: 1 });

    const beforeInvalid = {
      health: store.health(),
      events: store.readEvents(0, 50).events.length,
      outbox: store.listOutbox().length,
    };
    const invalidCases: StartGoalInput[] = [
      {
        loopId: "loop-bad-actor",
        runId: "run-bad-actor",
        taskId: "task-bad-actor",
        actor: "agent" as never,
        contract,
        confirmedDigest: contract.contentDigest,
      },
      {
        loopId: "loop-bad-digest",
        runId: "run-bad-digest",
        taskId: "task-bad-digest",
        actor: "user",
        contract,
        confirmedDigest: "0".repeat(64),
      },
      {
        loopId: "loop-tampered",
        runId: "run-tampered",
        taskId: "task-tampered",
        actor: "user",
        contract: { ...contract, goal: "Tampered goal" },
        confirmedDigest: contract.contentDigest,
      },
    ];
    for (const input of invalidCases) {
      expect(() => store.applyOnce("loop", `bad:${input.loopId}`, {
        loopId: input.loopId,
      }, (ctx) => ctx.startGoal(input))).toThrow(failure("INVALID_INPUT"));
      expect(store.getLoop(input.loopId)).toBeUndefined();
      expect(store.readReceipt("loop", `bad:${input.loopId}`)).toBeUndefined();
    }
    expect(() => store.applyOnce("loop", "duplicate-loop", { loopId }, (ctx) => ctx.startGoal({
      loopId,
      runId: "run-other",
      taskId: "task-other",
      actor: "user",
      contract,
      confirmedDigest: contract.contentDigest,
    }))).toThrow(failure("INVALID_INPUT"));
    expect(store.health()).toEqual(beforeInvalid.health);
    expect(store.readEvents(0, 50).events.length).toBe(beforeInvalid.events);
    expect(store.listOutbox().length).toBe(beforeInvalid.outbox);
    expect(store.getLoop(loopId)).toEqual(first.result.loop);
  });

  test("rolls back domain writes, events, outbox and receipts and fences escaped contexts", () => {
    const home = makeHome();
    const clock = createVirtualClock({ start: "2026-02-02T00:00:00.000Z" });
    let failCommit = true;
    const store = open(home, {
      clock: () => clock.now(),
      faults: {
        beforeCommit: () => {
          if (failCommit) {
            failCommit = false;
            throw new Error("simulated disk full");
          }
        },
      },
    });
    const contract = makeContract();
    const ids = createSeededIds(3);
    const loopId = ids.next("loop");
    const runId = ids.next("run");
    const taskId = ids.next("task");
    const startInput: StartGoalInput = {
      loopId,
      runId,
      taskId,
      actor: "user",
      contract,
      confirmedDigest: contract.contentDigest,
      caps: { global: { maxCostMicros: 100 } },
    };
    expect(() => store.applyOnce("loop", "start-rollback", { loopId }, (ctx) =>
      ctx.startGoal(startInput))).toThrow("simulated disk full");
    expect(store.health()).toMatchObject({ revision: 0, lastSequence: 0 });
    expect(store.getLoop(loopId)).toBeUndefined();
    expect(store.getContract(loopId)).toBeUndefined();
    expect(store.getRun(runId)).toBeUndefined();
    expect(store.getTask(taskId)).toBeUndefined();
    expect(store.readEvents(0, 50).events).toEqual([]);
    expect(store.listOutbox()).toEqual([]);
    expect(store.readReceipt("loop", "start-rollback")).toBeUndefined();
    expect(store.getGlobalCaps()).toEqual({});

    const started = store.applyOnce("loop", "start-rollback", { loopId }, (ctx) =>
      ctx.startGoal(startInput));
    expect(started.replayed).toBe(false);
    expect(started.result.loopId).toBe(loopId);
    expect(store.getGlobalCaps()).toEqual({ maxCostMicros: 100 });

    let leaked: TransitionContext | undefined;
    const attemptId = ids.next("attempt");
    const leaseId = ids.next("lease");
    const reservationId = ids.next("res");
    const reserveData = reserveInput({
      loopId,
      expectedRevision: 1,
      expectedEpoch: 0,
      attemptId,
      leaseId,
      reservationId,
      requested: { iterations: 1, toolCalls: 2, durationMs: 50, costMicros: 50 },
    });
    expect(() => store.applyOnce("admission", "reserve-abort", { attemptId }, (ctx) => {
      leaked = ctx;
      const reserved = ctx.reserveAttempt(reserveData);
      expect(reserved.accepted).toBe(true);
      throw new Error("aborted after domain writes");
    })).toThrow("aborted after domain writes");
    expect(store.getAttempt(attemptId)).toBeUndefined();
    expect(store.getLease(leaseId)).toBeUndefined();
    expect(store.getReservation(reservationId)).toBeUndefined();
    expect(store.getActiveLease()).toBeUndefined();
    expect(store.getLoop(loopId)?.revision).toBe(1);
    expect(store.listOutbox()).toHaveLength(1);
    expect(store.readEvents(0, 50).events.map((event) => event.type))
      .toEqual(["goal.confirmed"]);
    expect(store.readReceipt("admission", "reserve-abort")).toBeUndefined();

    failCommit = true;
    expect(() => store.applyOnce("admission", "reserve-fault", { attemptId }, (ctx) =>
      ctx.reserveAttempt(reserveData))).toThrow("simulated disk full");
    expect(store.getAttempt(attemptId)).toBeUndefined();
    expect(store.getLease(leaseId)).toBeUndefined();
    expect(store.getReservation(reservationId)).toBeUndefined();
    expect(store.listOutbox()).toHaveLength(1);
    expect(store.readReceipt("admission", "reserve-fault")).toBeUndefined();

    expect(() => leaked!.getLoop(loopId)).toThrow(failure("INVALID_INPUT"));
    expect(() => leaked!.reserveAttempt(reserveData)).toThrow(failure("INVALID_INPUT"));
    expect(() => store.applyOnce("test", "use-old-context", { n: 1 }, (ctx) => {
      void ctx.getLoop(loopId);
      leaked!.getLoop(loopId);
      return { ok: true };
    })).toThrow(failure("INVALID_INPUT"));
    expect(store.readReceipt("test", "use-old-context")).toBeUndefined();

    const reserved = acceptedReservation(store.applyOnce(
      "admission",
      "reserve-ok",
      { attemptId },
      (ctx) => ctx.reserveAttempt(reserveData),
    ).result);
    expect(store.getAttempt(attemptId)).toEqual(reserved.attempt);
    expect(store.getLease(leaseId)).toEqual(reserved.lease);
    expect(store.getReservation(reservationId)).toEqual(reserved.reservation);
    expect(store.getLoop(loopId)?.revision).toBe(2);
    expect(store.getLoop(loopId)?.epoch).toBe(1);
    expect(store.getTask(taskId)?.status).toBe("running");
    expect(store.listOutbox()).toHaveLength(2);
    const dispatch = store.listOutbox().find((intent) => intent.kind === ATTEMPT_DISPATCH_KIND);
    expect(dispatch).toMatchObject({
      key: `dispatch:${attemptId}`,
      payload: {
        loopId,
        runId,
        taskId,
        attemptId,
        leaseId,
        reservationId,
        role: "worker",
        epoch: 1,
        provider: "test",
        model: "model-1",
      },
      status: "pending",
    });
    expect(store.readEvents(0, 50).events.map((event) => event.type)).toEqual([
      "goal.confirmed", "attempt.reserved",
    ]);
    expect(store.readReceipt("admission", "reserve-ok")?.result).toEqual(reserved);

    // A fault while settling usage rolls back the receipt, reservation change,
    // event and outer command receipt together.
    failCommit = true;
    const settleInput: SettleUsageInput = {
      loopId,
      attemptId,
      providerAttemptId: "provider-rollback",
      epoch: 1,
      usage: { iterations: 1, toolCalls: 1, durationMs: 10, costMicros: 20 },
      certainty: "exact",
      final: true,
    };
    expect(() => store.applyOnce("usage", "settle-rollback", {
      providerAttemptId: "provider-rollback",
    }, (ctx) => ctx.settleUsage(settleInput))).toThrow("simulated disk full");
    expect(store.getUsageReceipt("provider-rollback")).toBeUndefined();
    expect(store.getReservation(reservationId)?.status).toBe("held");
    expect(store.getReservation(reservationId)?.outstanding.costMicros).toBe(50);
    expect(store.getLedgerTotals({ loopId }).spent.costMicros).toBe(0);
    expect(store.getLedgerTotals({ loopId }).outstanding.costMicros).toBe(50);
    expect(store.readReceipt("usage", "settle-rollback")).toBeUndefined();
  });

  test("reserves atomically, validates state/epoch/slot/limits and shares caps with reviewers", () => {
    const home = makeHome();
    const clock = createVirtualClock({ start: "2026-02-03T00:00:00.000Z" });
    const store = open(home, { clock: () => clock.now(), faults: undefined });
    const contract = makeContract({
      limits: { maxAttempts: 3, maxIterations: 4, maxToolCalls: 10, maxDurationMs: 1_000, maxCostMicros: 500 },
    });
    const ids = createSeededIds(11);
    const started = startGoal(store, contract, ids);
    const { loopId } = started;

    const workerAttempt = ids.next("attempt");
    const worker = acceptedReservation(reserve(store, reserveInput({
      loopId,
      expectedRevision: 1,
      expectedEpoch: 0,
      attemptId: workerAttempt,
      leaseId: ids.next("lease"),
      reservationId: ids.next("res"),
      requested: { iterations: 2, toolCalls: 4, durationMs: 400, costMicros: 300 },
    })));
    expect(worker.loop).toMatchObject({ revision: 2, epoch: 1 });
    expect(worker.task.status).toBe("running");
    expect(worker.attempt).toMatchObject({
      attemptId: workerAttempt,
      ordinal: 1,
      role: "worker",
      status: "reserved",
      epoch: 1,
      provider: "test",
      model: "model-1",
    });
    expect(worker.lease).toEqual({
      leaseId: worker.lease.leaseId,
      loopId,
      taskId: started.taskId,
      attemptId: workerAttempt,
      slot: "writer",
      epoch: 1,
      status: "active",
      acquiredAt: "2026-02-03T00:00:00.000Z",
    });
    expect(worker.reservation).toMatchObject({
      role: "worker",
      status: "held",
      requested: { attempts: 1, iterations: 2, toolCalls: 4, durationMs: 400, costMicros: 300 },
      outstanding: { attempts: 1, iterations: 2, toolCalls: 4, durationMs: 400, costMicros: 300 },
      pricingKind: "priced",
      finalReported: false,
    });
    expect("pricingUpperBoundMicros" in worker.reservation).toBe(false);
    expect("releasedAt" in worker.lease).toBe(false);
    expect(store.listOutbox().map((intent) => intent.key)).toEqual([
      `${loopId}.r1.admission.activate`,
      `dispatch:${workerAttempt}`,
    ]);
    expect(store.getLedgerTotals({ loopId })).toEqual({
      spent: { attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0 },
      outstanding: { attempts: 1, iterations: 2, toolCalls: 4, durationMs: 400, costMicros: 300 },
    });

    // Slot race: independent reviewer contender cannot skip sequential release.
    const blockedReviewer = reserve(store, reserveInput({
      loopId,
      expectedRevision: 2,
      expectedEpoch: 1,
      role: "reviewer",
      attemptId: ids.next("attempt"),
      requested: { iterations: 1, toolCalls: 1, durationMs: 100, costMicros: 50 },
    }));
    expect(blockedReviewer).toMatchObject({ accepted: false, reason: "SLOT_BUSY" });
    expect(store.getAttempt(workerAttempt)).toEqual(worker.attempt);
    expect(store.getLoop(loopId)).toMatchObject({ revision: 2, epoch: 1 });

    for (const [input, expected] of [
      [reserveInput({
        loopId, expectedRevision: 1, expectedEpoch: 1, attemptId: ids.next("attempt"),
      }), { accepted: false, reason: "REVISION_CONFLICT", currentRevision: 2 }],
      [reserveInput({
        loopId, expectedRevision: 2, expectedEpoch: 0, attemptId: ids.next("attempt"),
      }), { accepted: false, reason: "EPOCH_CONFLICT", currentEpoch: 1 }],
    ] as const) {
      expect(reserve(store, input)).toMatchObject(expected);
    }
    expect(store.getLedgerTotals({ loopId }).outstanding.attempts).toBe(1);
    expect(store.listAttempts().length).toBe(1);

    // Stale epoch releases do not touch the active lease.
    const staleReleaseKey = `release-stale:${worker.lease.leaseId}`;
    const staleRelease = store.applyOnce("lease", staleReleaseKey, {
      attemptId: workerAttempt,
    }, (ctx) => ctx.releaseLease({
      loopId,
      attemptId: workerAttempt,
      leaseId: worker.lease.leaseId,
      expectedEpoch: 0,
    })).result;
    expect(staleRelease).toMatchObject({
      accepted: false,
      reason: "EPOCH_CONFLICT",
      currentEpoch: 1,
    });
    expect(store.getActiveLease()).toEqual(worker.lease);
    expect(store.getLoop(loopId)?.revision).toBe(2);

    const released = acceptedRelease(store.applyOnce("lease", "release-worker", {
      attemptId: workerAttempt,
    }, (ctx) => ctx.releaseLease({
      loopId,
      attemptId: workerAttempt,
      leaseId: worker.lease.leaseId,
      expectedEpoch: 1,
    })).result);
    expect(released.lease).toMatchObject({ status: "released", releasedAt: expect.any(String) });
    expect(released.loop).toMatchObject({ revision: 3, epoch: 1 });
    expect(store.getActiveLease()).toBeUndefined();
    expect(reserve(store, reserveInput({
      loopId,
      expectedRevision: 2,
      expectedEpoch: 1,
      attemptId: ids.next("attempt"),
      leaseId: ids.next("lease"),
      reservationId: ids.next("res"),
    }))).toMatchObject({
      accepted: false,
      reason: "REVISION_CONFLICT",
      currentRevision: 3,
    });
    // A second release of the same lease at the same epoch is not active.
    expect(store.applyOnce("lease", "release-worker-again", {
      attemptId: workerAttempt,
    }, (ctx) => ctx.releaseLease({
      loopId,
      attemptId: workerAttempt,
      leaseId: worker.lease.leaseId,
      expectedEpoch: 1,
    })).result).toMatchObject({ accepted: false, reason: "LEASE_NOT_ACTIVE" });

    // Unknown pricing is denied rather than treated as zero cost.
    const unpricedAttempt = ids.next("attempt");
    const unpriced = reserve(store, reserveInput({
      loopId,
      expectedRevision: 3,
      expectedEpoch: 1,
      attemptId: unpricedAttempt,
      requested: { iterations: 1, toolCalls: 1, durationMs: 100, costMicros: 0 },
      pricing: { kind: "unpriced" },
    }));
    expect(unpriced).toMatchObject({ accepted: false, reason: "UNPRICED" });
    expect(store.getAttempt(unpricedAttempt)).toBeUndefined();
    expect(store.listOutbox().some((intent) => intent.key === `dispatch:${unpricedAttempt}`))
      .toBe(false);
    expect(store.getLoop(loopId)?.revision).toBe(3);

    // A reviewer reacquires only after the writer lease is released under the
    // same contract caps, and bounded pricing reserves at least its bound.
    const reviewerAttempt = ids.next("attempt");
    const reviewer = acceptedReservation(reserve(store, reserveInput({
      loopId,
      expectedRevision: 3,
      expectedEpoch: 1,
      role: "reviewer",
      attemptId: reviewerAttempt,
      leaseId: ids.next("lease"),
      reservationId: ids.next("res"),
      requested: { iterations: 1, toolCalls: 1, durationMs: 100, costMicros: 50 },
      pricing: { kind: "bounded", upperBoundMicros: 150 },
    })));
    expect(reviewer.attempt).toMatchObject({ role: "reviewer", ordinal: 2, epoch: 2 });
    expect(reviewer.task.status).toBe("verifying");
    expect(reviewer.reservation).toMatchObject({
      pricingKind: "bounded",
      pricingUpperBoundMicros: 150,
      requested: { attempts: 1, iterations: 1, toolCalls: 1, durationMs: 100, costMicros: 150 },
      outstanding: { attempts: 1, iterations: 1, toolCalls: 1, durationMs: 100, costMicros: 150 },
    });
    expect(store.getLoop(loopId)).toMatchObject({ revision: 4, epoch: 2 });

    // Reviewer capacity never bypasses contract iteration or attempt caps.
    const reviewerAgain = reserve(store, reserveInput({
      loopId,
      expectedRevision: 4,
      expectedEpoch: 2,
      role: "reviewer",
      attemptId: ids.next("attempt"),
      requested: { iterations: 1, toolCalls: 1, durationMs: 100, costMicros: 10 },
    }));
    expect(reviewerAgain).toMatchObject({ accepted: false, reason: "SLOT_BUSY" });
    expect(acceptedRelease(store.applyOnce("lease", "release-reviewer", {
      attemptId: reviewerAttempt,
    }, (ctx) => ctx.releaseLease({
      loopId,
      attemptId: reviewerAttempt,
      leaseId: reviewer.lease.leaseId,
      expectedEpoch: 2,
    })).result).loop.revision).toBe(5);
    const iterationCapped = reserve(store, reserveInput({
      loopId,
      expectedRevision: 5,
      expectedEpoch: 2,
      role: "reviewer",
      attemptId: ids.next("attempt"),
      requested: { iterations: 2, toolCalls: 1, durationMs: 100, costMicros: 10 },
    }));
    expect(iterationCapped).toMatchObject({
      accepted: false,
      reason: "LIMIT_EXCEEDED",
      dimension: "iterations",
      scope: "contract",
      limit: 4,
    });
    const secondWorkerAttempt = ids.next("attempt");
    const secondWorker = acceptedReservation(reserve(store, reserveInput({
      loopId,
      expectedRevision: 5,
      expectedEpoch: 2,
      attemptId: secondWorkerAttempt,
      requested: { iterations: 1, toolCalls: 1, durationMs: 100, costMicros: 10 },
    })));
    expect(secondWorker.attempt).toMatchObject({ role: "worker", ordinal: 3, epoch: 3 });
    expect(acceptedRelease(store.applyOnce("lease", "release-worker-2", {
      attemptId: secondWorkerAttempt,
    }, (ctx) => ctx.releaseLease({
      loopId,
      attemptId: secondWorkerAttempt,
      leaseId: secondWorker.lease.leaseId,
      expectedEpoch: 3,
    })).result).loop.revision).toBe(7);
    const attemptCapped = reserve(store, reserveInput({
      loopId,
      expectedRevision: 7,
      expectedEpoch: 3,
      attemptId: ids.next("attempt"),
      requested: { iterations: 1, toolCalls: 1, durationMs: 100, costMicros: 10 },
    }));
    expect(attemptCapped).toMatchObject({ accepted: false, reason: "ATTEMPT_LIMIT" });
    expect(store.getLedgerTotals({ loopId }).outstanding.attempts).toBe(3);
    expect(store.getLedgerTotals({ loopId }).spent.costMicros).toBe(0);
  });

  test("rejects reservation when desired state is paused and enforces lifetime/global caps", () => {
    const home = makeHome();
    const clock = createVirtualClock({ start: "2026-02-04T00:00:00.000Z" });
    const store = open(home, { clock: () => clock.now() });
    const cappedContract = makeContract({
      limits: { maxAttempts: 3, maxIterations: 5, maxToolCalls: 20, maxDurationMs: 1_000, maxCostMicros: 1_000 },
      goal: "Capped goal",
    });
    const ids = createSeededIds(13);
    const capped = startGoal(store, cappedContract, ids, {
      caps: {
        global: { maxCostMicros: 300 },
        lifetime: { maxIterations: 3, maxAttempts: 2 },
      },
    });
    const { loopId } = capped;
    expect(capped.result.loop.caps).toEqual({
      lifetime: { maxAttempts: 2, maxIterations: 3 },
    });
    expect(store.getGlobalCaps()).toEqual({ maxCostMicros: 300 });
    const firstAttempt = ids.next("attempt");
    const first = acceptedReservation(reserve(store, reserveInput({
      loopId,
      expectedRevision: 1,
      expectedEpoch: 0,
      attemptId: firstAttempt,
      requested: { iterations: 2, toolCalls: 2, durationMs: 100, costMicros: 60 },
    })));
    expect(first.reservation.requested.costMicros).toBe(60);
    expect(acceptedRelease(store.applyOnce("lease", "release-first", {
      attemptId: firstAttempt,
    }, (ctx) => ctx.releaseLease({
      loopId,
      attemptId: firstAttempt,
      leaseId: first.lease.leaseId,
      expectedEpoch: 1,
    })).result).loop.revision).toBe(3);

    const lifetimeCapped = reserve(store, reserveInput({
      loopId,
      expectedRevision: 3,
      expectedEpoch: 1,
      attemptId: ids.next("attempt"),
      requested: { iterations: 2, toolCalls: 1, durationMs: 100, costMicros: 10 },
    }));
    expect(lifetimeCapped).toMatchObject({
      accepted: false,
      reason: "LIMIT_EXCEEDED",
      dimension: "iterations",
      scope: "lifetime",
      limit: 3,
      required: 4,
    });

    // A second loop contends for the configured global cost cap.
    const otherContract = makeContract({
      limits: { maxAttempts: 3, maxIterations: 5, maxToolCalls: 20, maxDurationMs: 1_000, maxCostMicros: 1_000 },
      goal: "Second capped goal",
    });
    const other = startGoal(store, otherContract, ids, {
      caps: { global: { maxCostMicros: 300 } },
    });
    const secondAttempt = ids.next("attempt");
    const lifetimeAllowed = acceptedReservation(reserve(store, reserveInput({
      loopId,
      expectedRevision: 3,
      expectedEpoch: 1,
      attemptId: secondAttempt,
      requested: { iterations: 1, toolCalls: 1, durationMs: 100, costMicros: 150 },
    })));
    expect(lifetimeAllowed.reservation.outstanding.costMicros).toBe(150);
    expect(acceptedRelease(store.applyOnce("lease", "release-second", {
      attemptId: secondAttempt,
    }, (ctx) => ctx.releaseLease({
      loopId,
      attemptId: secondAttempt,
      leaseId: lifetimeAllowed.lease.leaseId,
      expectedEpoch: 2,
    })).result).loop.revision).toBe(5);

    const globalCapped = reserve(store, reserveInput({
      loopId: other.loopId,
      expectedRevision: 1,
      expectedEpoch: 0,
      attemptId: ids.next("attempt"),
      requested: { iterations: 1, toolCalls: 1, durationMs: 100, costMicros: 100 },
    }));
    expect(globalCapped).toMatchObject({
      accepted: false,
      reason: "LIMIT_EXCEEDED",
      dimension: "costMicros",
      scope: "global",
      limit: 300,
      required: 310,
    });
    expect(store.listAttempts({ loopId: other.loopId })).toEqual([]);
    expect(store.listOutbox().filter((intent) => intent.payload &&
      (intent.payload as Record<string, unknown>).loopId === other.loopId)).toHaveLength(1);

    // Pausing the persisted loop blocks new reservations without mutating it.
    store.close();
    stores.length = 0;
    const raw = new DatabaseSync(home.dbPath);
    try {
      raw.prepare("UPDATE loops SET desired_state = 'paused' WHERE loop_id = ?").run(loopId);
    } finally {
      raw.close();
    }
    const reopened = open(home, { clock: () => clock.now() });
    const beforeRevision = reopened.getLoop(loopId)?.revision;
    const paused = reserve(reopened, reserveInput({
      loopId,
      expectedRevision: beforeRevision!,
      expectedEpoch: 2,
      attemptId: ids.next("attempt"),
    }));
    expect(paused).toMatchObject({ accepted: false, reason: "NOT_RUNNING" });
    expect(reopened.getLoop(loopId)).toMatchObject({
      desired: "paused", revision: beforeRevision, epoch: 2,
    });
    expect(reopened.listAttempts({ loopId })).toHaveLength(2);
  });

  test("settles multiple provider attempts once, retains uncertainty and rejects stale decisions", () => {
    const home = makeHome();
    const clock = createVirtualClock({ start: "2026-02-05T00:00:00.000Z" });
    const store = open(home, { clock: () => clock.now() });
    const contract = makeContract({
      limits: { maxAttempts: 3, maxIterations: 10, maxToolCalls: 100, maxDurationMs: 10_000, maxCostMicros: 1_000 },
    });
    const ids = createSeededIds(17);
    const { loopId } = startGoal(store, contract, ids);
    const attemptId = ids.next("attempt");
    const reservationId = ids.next("res");
    const reserved = acceptedReservation(reserve(store, reserveInput({
      loopId,
      expectedRevision: 1,
      expectedEpoch: 0,
      attemptId,
      reservationId,
      requested: { iterations: 3, toolCalls: 10, durationMs: 300, costMicros: 500 },
    }), "reserve-a"));

    let settleSequence = 0;
    const settleUsage = (input: SettleUsageInput) => {
      settleSequence += 1;
      return settle(store, input, `settle-${settleSequence}`);
    };

    const first = settleUsage({
      loopId,
      attemptId,
      providerAttemptId: "provider-1",
      epoch: 1,
      usage: { iterations: 1, toolCalls: 2, durationMs: 100, costMicros: 100 },
      certainty: "exact",
      final: false,
    });
    expect(first).toMatchObject({
      accepted: true,
      duplicate: false,
      reconciled: false,
      stale: false,
      decisionApplied: false,
      staleDecision: false,
      receipt: {
        providerAttemptId: "provider-1",
        status: "settled",
        certainty: "exact",
        charged: true,
        usage: { attempts: 1, iterations: 1, toolCalls: 2, durationMs: 100, costMicros: 100 },
        stale: false,
        final: false,
      },
      reservation: {
        status: "held",
        outstanding: { attempts: 0, iterations: 2, toolCalls: 8, durationMs: 200, costMicros: 400 },
        finalReported: false,
      },
      loopRevision: 2,
    });
    expect("lease" in first).toBe(false);
    const second = settleUsage({
      loopId,
      attemptId,
      providerAttemptId: "provider-2",
      epoch: 1,
      usage: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 75 },
      certainty: "exact",
      final: false,
    });
    expect(second).toMatchObject({
      accepted: true,
      duplicate: false,
      receipt: {
        usage: { attempts: 0, iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 75 },
      },
      reservation: {
        status: "held",
        outstanding: { attempts: 0, iterations: 1, toolCalls: 7, durationMs: 150, costMicros: 325 },
      },
    });
    expect(store.getLedgerTotals({ loopId })).toEqual({
      spent: { attempts: 1, iterations: 2, toolCalls: 3, durationMs: 150, costMicros: 175 },
      outstanding: { attempts: 0, iterations: 1, toolCalls: 7, durationMs: 150, costMicros: 325 },
    });
    expect(store.listUsageReceipts({ attemptId })).toHaveLength(2);
    expect(store.listOutbox()).toHaveLength(2);

    const duplicate = settleUsage({
      loopId,
      attemptId,
      providerAttemptId: "provider-2",
      epoch: 1,
      usage: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 75 },
      certainty: "exact",
      final: false,
    });
    expect(duplicate).toMatchObject({
      accepted: true,
      duplicate: true,
      reconciled: false,
      receipt: { usage: { attempts: 0, costMicros: 75 } },
    });
    expect(store.getLedgerTotals({ loopId }).spent.costMicros).toBe(175);
    expect(store.listUsageReceipts({ attemptId })).toHaveLength(2);
    expect(settleUsage({
      loopId,
      attemptId,
      providerAttemptId: "provider-2",
      epoch: 1,
      usage: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 90 },
      certainty: "exact",
      final: false,
    })).toEqual({ accepted: false, reason: "DUPLICATE_CONFLICT" });
    expect(store.getLedgerTotals({ loopId }).spent.costMicros).toBe(175);
    expect(store.getUsageReceipt("provider-2")?.usage.costMicros).toBe(75);

    const uncertain = settleUsage({
      loopId,
      attemptId,
      providerAttemptId: "provider-3",
      epoch: 1,
      usage: null,
      certainty: "uncertain",
      final: true,
    });
    expect(uncertain).toMatchObject({
      accepted: true,
      duplicate: false,
      reconciled: false,
      receipt: {
        status: "uncertain",
        certainty: "uncertain",
        charged: false,
        usage: { attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0 },
        final: true,
      },
      reservation: {
        status: "uncertain",
        outstanding: { attempts: 0, iterations: 1, toolCalls: 7, durationMs: 150, costMicros: 325 },
        finalReported: false,
      },
    });
    expect(settleUsage({
      loopId,
      attemptId,
      providerAttemptId: "provider-3",
      epoch: 1,
      usage: null,
      certainty: "uncertain",
      final: true,
    })).toMatchObject({ accepted: true, duplicate: true });
    expect(store.getLedgerTotals({ loopId })).toEqual({
      spent: { attempts: 1, iterations: 2, toolCalls: 3, durationMs: 150, costMicros: 175 },
      outstanding: { attempts: 0, iterations: 1, toolCalls: 7, durationMs: 150, costMicros: 325 },
    });
    expect(store.getReservation(reservationId)?.status).toBe("uncertain");

    const reconciled = settleUsage({
      loopId,
      attemptId,
      providerAttemptId: "provider-3",
      epoch: 1,
      usage: { iterations: 1, toolCalls: 0, durationMs: 20, costMicros: 20 },
      certainty: "exact",
      final: true,
    });
    expect(reconciled).toMatchObject({
      accepted: true,
      duplicate: false,
      reconciled: true,
      receipt: {
        status: "reconciled",
        certainty: "exact",
        charged: true,
        usage: { attempts: 0, iterations: 1, toolCalls: 0, durationMs: 20, costMicros: 20 },
      },
      reservation: {
        status: "settled",
        outstanding: { attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0 },
        finalReported: true,
      },
    });
    expect(store.getLedgerTotals({ loopId })).toEqual({
      spent: { attempts: 1, iterations: 3, toolCalls: 3, durationMs: 170, costMicros: 195 },
      outstanding: { attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0 },
    });
    expect(settleUsage({
      loopId,
      attemptId,
      providerAttemptId: "provider-3",
      epoch: 1,
      usage: { iterations: 1, toolCalls: 0, durationMs: 20, costMicros: 20 },
      certainty: "exact",
      final: true,
    })).toMatchObject({ accepted: true, duplicate: true });
    expect(store.getLedgerTotals({ loopId }).spent.costMicros).toBe(195);

    const workerRelease = acceptedRelease(store.applyOnce("lease", "release-a", {
      attemptId,
    }, (ctx) => ctx.releaseLease({
      loopId,
      attemptId,
      leaseId: reserved.lease.leaseId,
      expectedEpoch: 1,
    })).result);
    expect(workerRelease.loop.revision).toBe(3);
    const nextAttempt = ids.next("attempt");
    const next = acceptedReservation(reserve(store, reserveInput({
      loopId,
      expectedRevision: 3,
      expectedEpoch: 1,
      attemptId: nextAttempt,
      requested: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 100 },
    }), "reserve-b"));
    expect(next.loop).toMatchObject({ revision: 4, epoch: 2 });

    // Late usage from the old epoch is charged once, but its stale release
    // decision must never release the replacement attempt's lease.
    const late = settleUsage({
      loopId,
      attemptId,
      providerAttemptId: "provider-late",
      epoch: 1,
      usage: { iterations: 0, toolCalls: 1, durationMs: 10, costMicros: 30 },
      certainty: "exact",
      final: true,
      decision: "release",
    });
    expect(late).toMatchObject({
      accepted: true,
      duplicate: false,
      stale: true,
      decisionApplied: false,
      staleDecision: true,
      receipt: { stale: true, decisionApplied: false, staleDecision: true },
    });
    expect("lease" in late).toBe(false);
    expect(store.getActiveLease()).toEqual(next.lease);
    expect(store.getLoop(loopId)).toMatchObject({
      revision: 4, epoch: 2, desired: "running", observed: "active",
    });
    expect(store.getReservation(next.reservation.reservationId)).toEqual(next.reservation);
    expect(store.getLedgerTotals({ loopId }).spent.costMicros).toBe(225);
    expect(store.getLedgerTotals({ loopId }).outstanding.costMicros).toBe(100);
    expect(settleUsage({
      loopId,
      attemptId,
      providerAttemptId: "provider-late",
      epoch: 1,
      usage: { iterations: 0, toolCalls: 1, durationMs: 10, costMicros: 30 },
      certainty: "exact",
      final: true,
      decision: "release",
    })).toMatchObject({ accepted: true, duplicate: true, stale: true });
    expect(store.getLedgerTotals({ loopId }).spent.costMicros).toBe(225);
    expect(store.getActiveLease()).toEqual(next.lease);

    const applied = settleUsage({
      loopId,
      attemptId: nextAttempt,
      providerAttemptId: "provider-next",
      epoch: 2,
      usage: { iterations: 1, toolCalls: 1, durationMs: 25, costMicros: 40 },
      certainty: "exact",
      final: true,
      decision: "release",
    });
    expect(applied).toMatchObject({
      accepted: true,
      stale: false,
      decisionApplied: true,
      staleDecision: false,
      reservation: {
        status: "settled",
        outstanding: { attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0 },
      },
      loopRevision: 5,
      lease: { leaseId: next.lease.leaseId, status: "released" },
    });
    expect(store.getActiveLease()).toBeUndefined();
    expect(store.getLoop(loopId)).toMatchObject({ revision: 5, epoch: 2 });
    expect(store.getLedgerTotals({ loopId }).spent.costMicros).toBe(265);

    const missing = settleUsage({
      loopId,
      attemptId: "missing-attempt",
      providerAttemptId: "missing-provider",
      epoch: 1,
      usage: { costMicros: 1 },
      certainty: "exact",
      final: true,
    });
    expect(missing).toEqual({ accepted: false, reason: "UNKNOWN_ATTEMPT" });
    expect(store.getUsageReceipt("missing-provider")).toBeUndefined();
    expect(store.readEvents(0, 50).events.map((event) => event.type))
      .toContain("usage.rejected");

    // Validate negative input shapes roll back without durable receipts.
    for (const invalid of [
      {
        loopId,
        attemptId,
        providerAttemptId: "bad-certainty",
        epoch: 2,
        usage: { costMicros: 1 },
        certainty: "guess",
        final: true,
      },
      {
        loopId,
        attemptId,
        providerAttemptId: "bad-usage",
        epoch: 2,
        usage: null,
        certainty: "exact",
        final: true,
      },
      {
        loopId,
        attemptId,
        providerAttemptId: "bad-decision",
        epoch: 2,
        usage: { costMicros: 1 },
        certainty: "exact",
        final: true,
        decision: "resume",
      },
      {
        loopId,
        attemptId,
        providerAttemptId: "bad-usage-shape",
        epoch: 2,
        usage: { costMicros: 1, secret: "canary" },
        certainty: "exact",
        final: true,
      },
    ]) {
      expect(() => store.applyOnce("usage", `invalid:${invalid.providerAttemptId}`, {
        providerAttemptId: invalid.providerAttemptId,
      }, (ctx) => ctx.settleUsage(invalid as never))).toThrow(failure("INVALID_INPUT"));
      expect(store.getUsageReceipt(invalid.providerAttemptId)).toBeUndefined();
      expect(store.readReceipt("usage", `invalid:${invalid.providerAttemptId}`)).toBeUndefined();
    }

    // Optional fields survive canonical JSON and reopen.
    store.close();
    stores.length = 0;
    const reopened = open(home, { clock: () => clock.now() });
    expect(reopened.getLoop(loopId)).toMatchObject({ revision: 5, epoch: 2 });
    expect(reopened.getUsageReceipt("provider-3")).toMatchObject({
      status: "reconciled",
      usage: { attempts: 0, iterations: 1, toolCalls: 0, durationMs: 20, costMicros: 20 },
    });
    expect(reopened.getReservation(reservationId)).toMatchObject({ status: "settled" });
    expect("pricingUpperBoundMicros" in reopened.getReservation(reservationId)!).toBe(false);
    expect(reopened.getLedgerTotals({ loopId }).spent.costMicros).toBe(265);
  });

  test("rejects missing reservation receipts and validates reserve input shapes", () => {
    const home = makeHome();
    const clock = createVirtualClock({ start: "2026-02-06T00:00:00.000Z" });
    const store = open(home, { clock: () => clock.now() });
    const contract = makeContract();
    const ids = createSeededIds(19);
    const { loopId, taskId } = startGoal(store, contract, ids);
    const attemptId = ids.next("attempt");
    const reserved = acceptedReservation(reserve(store, reserveInput({
      loopId,
      expectedRevision: 1,
      expectedEpoch: 0,
      attemptId,
    })));
    store.close();
    stores.length = 0;
    const raw = new DatabaseSync(home.dbPath);
    try {
      raw.prepare("DELETE FROM reservations WHERE reservation_id = ?")
        .run(reserved.reservation.reservationId);
    } finally {
      raw.close();
    }
    const reopened = open(home, { clock: () => clock.now() });
    expect(reopened.getAttempt(attemptId)).toEqual(reserved.attempt);
    expect(reopened.getReservation(reserved.reservation.reservationId)).toBeUndefined();
    const settled = settle(reopened, {
      loopId,
      attemptId,
      providerAttemptId: "provider-missing-reservation",
      epoch: 1,
      usage: { costMicros: 5 },
      certainty: "exact",
      final: true,
    }, "settle-missing-reservation");
    expect(settled).toEqual({ accepted: false, reason: "MISSING_RESERVATION" });
    expect(reopened.getUsageReceipt("provider-missing-reservation")).toBeUndefined();
    expect(reopened.getLedgerTotals({ loopId }).spent.costMicros).toBe(0);
    expect(acceptedRelease(reopened.applyOnce("lease", "release-missing-reservation", {
      attemptId,
    }, (ctx) => ctx.releaseLease({
      loopId,
      attemptId,
      leaseId: reserved.lease.leaseId,
      expectedEpoch: 1,
    })).result).loop.revision).toBe(3);

    const before = reopened.health();
    for (const invalid of [
      {
        ...reserveInput({ loopId, expectedRevision: 3, expectedEpoch: 1, attemptId: "bad-attempt" }),
        requested: { iterations: 0, toolCalls: 1, durationMs: 1, costMicros: 1 },
      },
      {
        ...reserveInput({ loopId, expectedRevision: 3, expectedEpoch: 1, attemptId: "bad-attempt" }),
        requested: { iterations: 1, toolCalls: 1, durationMs: 1, costMicros: 1, extra: true },
      },
      {
        ...reserveInput({ loopId, expectedRevision: 3, expectedEpoch: 1, attemptId: "bad-attempt" }),
        expectedRevision: -1,
      },
    ]) {
      expect(() => reopened.applyOnce("admission", "invalid-reserve", { attemptId: "bad-attempt" }, (ctx) =>
        ctx.reserveAttempt(invalid as never))).toThrow(failure("INVALID_INPUT"));
      expect(reopened.readReceipt("admission", "invalid-reserve")).toBeUndefined();
    }
    expect(reopened.health()).toEqual(before);
    expect(reopened.getTask(taskId)?.status).toBe("running");

    const malformedPricing = [
      { kind: "bounded", upperBoundMicros: 0 },
      { kind: "bounded", upperBoundMicros: 1.5 },
      { kind: "weird" },
      {},
    ];
    for (const pricing of malformedPricing) {
      const attempt = ids.next("attempt");
      expect(reserve(reopened, reserveInput({
        loopId,
        expectedRevision: 3,
        expectedEpoch: 1,
        attemptId: attempt,
        pricing: pricing as never,
      }))).toMatchObject({ accepted: false, reason: "UNPRICED" });
      expect(reopened.getAttempt(attempt)).toBeUndefined();
    }
  });
  test("F08: global caps apply across loops, omission, higher limits, start order and reopen", () => {
    const home = makeHome();
    const clock = createVirtualClock({ start: "2026-02-07T00:00:00.000Z" });
    const store = open(home, { clock: () => clock.now() });
    const ids = createSeededIds(23);
    const contractB = makeContract({ goal: "Contender started before caps" });
    const contractA = makeContract({ goal: "Contender installing caps" });
    const contractHigher = makeContract({ goal: "Attempted relaxation" });

    // Loop B starts before any global cap exists and omits caps.
    const loopB = startGoal(store, contractB, ids);
    expect(store.getGlobalCaps()).toEqual({});
    // Loop A installs the authoritative durable home-global bound.
    const loopA = startGoal(store, contractA, ids, {
      caps: { global: { maxCostMicros: 100 } },
    });
    expect(loopA.result.loop.caps).toEqual({});
    expect(store.getGlobalCaps()).toEqual({ maxCostMicros: 100 });

    // A later start cannot silently relax the durable bound.
    const beforeRelax = store.health();
    expect(() => startGoal(store, contractHigher, ids, {
      caps: { global: { maxCostMicros: 500 } },
    })).toThrow(failure("INVALID_INPUT"));
    expect(store.health()).toEqual(beforeRelax);
    expect(store.getGlobalCaps()).toEqual({ maxCostMicros: 100 });
    expect(store.listLoops()).toHaveLength(2);

    const winnerB = ids.next("attempt");
    const reservedB = acceptedReservation(reserve(store, reserveInput({
      loopId: loopB.loopId,
      expectedRevision: 1,
      expectedEpoch: 0,
      attemptId: winnerB,
      requested: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 60 },
    })));
    expect(reservedB.reservation.outstanding.costMicros).toBe(60);
    expect(acceptedRelease(store.applyOnce("lease", "release-global-b", {
      attemptId: winnerB,
    }, (ctx) => ctx.releaseLease({
      loopId: loopB.loopId,
      attemptId: winnerB,
      leaseId: reservedB.lease.leaseId,
      expectedEpoch: 1,
    })).result).loop.revision).toBe(3);
    expect(store.getActiveLease()).toBeUndefined();

    // Loop A enforces global outstanding from B despite having no caps input.
    const contenderA = ids.next("attempt");
    const rejectedA = reserve(store, reserveInput({
      loopId: loopA.loopId,
      expectedRevision: 1,
      expectedEpoch: 0,
      attemptId: contenderA,
      requested: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 60 },
    }));
    expect(rejectedA).toMatchObject({
      accepted: false,
      reason: "LIMIT_EXCEEDED",
      dimension: "costMicros",
      scope: "global",
      limit: 100,
      required: 120,
    });
    expect(store.getAttempt(contenderA)).toBeUndefined();
    expect(store.listOutbox().some((intent) => intent.key === `dispatch:${contenderA}`))
      .toBe(false);
    expect(store.health().revision).toBeGreaterThan(beforeRelax.revision);

    // Durable across reopen; spent usage also counts against the global bound.
    store.close();
    stores.length = 0;
    const reopened = open(home, { clock: () => clock.now() });
    expect(reopened.getGlobalCaps()).toEqual({ maxCostMicros: 100 });
    const settledB = settle(reopened, {
      loopId: loopB.loopId,
      attemptId: winnerB,
      providerAttemptId: "provider-global-b",
      epoch: 1,
      usage: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 60 },
      certainty: "exact",
      final: true,
    }, "settle-global-b");
    expect(settledB).toMatchObject({ accepted: true, stale: true });
    expect(reopened.getLedgerTotals().spent.costMicros).toBe(60);
    expect(reopened.getLedgerTotals().outstanding.costMicros).toBe(0);
    const spentContender = ids.next("attempt");
    const rejectedSpent = reserve(reopened, reserveInput({
      loopId: loopA.loopId,
      expectedRevision: 1,
      expectedEpoch: 0,
      attemptId: spentContender,
      requested: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 50 },
    }));
    expect(rejectedSpent).toMatchObject({
      accepted: false,
      reason: "LIMIT_EXCEEDED",
      dimension: "costMicros",
      scope: "global",
      limit: 100,
      required: 110,
    });
    expect(reopened.getAttempt(spentContender)).toBeUndefined();

    // A stricter configured bound may tighten atomically, and is then durable.
    const tightenedLoop = startGoal(reopened, contractHigher, ids, {
      caps: { global: { maxCostMicros: 80 } },
    });
    expect(tightenedLoop.result.desired).toBe("running");
    expect(reopened.getGlobalCaps()).toEqual({ maxCostMicros: 80 });
    expect(reopened.listOutbox().filter((intent) =>
      intent.kind === ATTEMPT_DISPATCH_KIND &&
      (intent.payload as Record<string, unknown>).loopId === loopA.loopId)).toHaveLength(0);
  });

  test("F08: same-loop contract money race has one winner in an isolated store", () => {
    const home = makeHome();
    const clock = createVirtualClock({ start: "2026-02-07T01:00:00.000Z" });
    const store = open(home, { clock: () => clock.now() });
    const ids = createSeededIds(24);
    const contractMoney = makeContract({
      goal: "Contract money race",
      limits: { maxCostMicros: 100 },
    });
    const loopC = startGoal(store, contractMoney, ids);
    const firstC = ids.next("attempt");
    const winnerC = acceptedReservation(reserve(store, reserveInput({
      loopId: loopC.loopId,
      expectedRevision: 1,
      expectedEpoch: 0,
      attemptId: firstC,
      requested: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 60 },
    })));
    expect(acceptedRelease(store.applyOnce("lease", "release-money-c", {
      attemptId: firstC,
    }, (ctx) => ctx.releaseLease({
      loopId: loopC.loopId,
      attemptId: firstC,
      leaseId: winnerC.lease.leaseId,
      expectedEpoch: 1,
    })).result).loop.revision).toBe(3);
    const loserC = reserve(store, reserveInput({
      loopId: loopC.loopId,
      expectedRevision: 3,
      expectedEpoch: 1,
      attemptId: ids.next("attempt"),
      requested: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 60 },
    }));
    expect(loserC).toMatchObject({
      accepted: false,
      reason: "LIMIT_EXCEEDED",
      dimension: "costMicros",
      scope: "contract",
      limit: 100,
      required: 120,
    });
    expect(store.listAttempts({ loopId: loopC.loopId }).map((attempt) => attempt.attemptId))
      .toEqual([firstC]);
    expect(store.getLoop(loopC.loopId)).toMatchObject({ revision: 3, epoch: 1 });
    expect(store.listOutbox().filter((intent) =>
      intent.kind === ATTEMPT_DISPATCH_KIND &&
      (intent.payload as Record<string, unknown>).loopId === loopC.loopId)).toHaveLength(1);
    expect(store.listReservations({ loopId: loopC.loopId })).toHaveLength(1);
    expect(store.getActiveLease()).toBeUndefined();
  });

  test("F08: independent contenders race the final writer slot with one winner", () => {
    const home = makeHome();
    const clock = createVirtualClock({ start: "2026-02-07T02:00:00.000Z" });
    const store = open(home, { clock: () => clock.now() });
    const ids = createSeededIds(25);
    const contractA = makeContract({ goal: "Slot contender A" });
    const contractB = makeContract({ goal: "Slot contender B" });
    const loopA = startGoal(store, contractA, ids);
    const loopB = startGoal(store, contractB, ids);
    const attemptA = ids.next("attempt");
    const winnerA = acceptedReservation(reserve(store, reserveInput({
      loopId: loopA.loopId,
      expectedRevision: 1,
      expectedEpoch: 0,
      attemptId: attemptA,
      requested: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 60 },
    })));
    const contenderB = reserve(store, reserveInput({
      loopId: loopB.loopId,
      expectedRevision: 1,
      expectedEpoch: 0,
      attemptId: ids.next("attempt"),
      requested: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 60 },
    }));
    expect(contenderB).toMatchObject({ accepted: false, reason: "SLOT_BUSY" });
    expect(store.listAttempts({ loopId: loopB.loopId })).toEqual([]);
    expect(store.getActiveLease()?.attemptId).toBe(attemptA);
    expect(winnerA.reservation.outstanding.costMicros).toBe(60);
    expect(store.listOutbox().filter((intent) => intent.kind === ATTEMPT_DISPATCH_KIND))
      .toHaveLength(1);
    expect(store.getLoop(loopB.loopId)).toMatchObject({ revision: 1, epoch: 0 });
  });

  test("enforces one task+ordinal ceiling across worker and reviewer reservations", () => {
    const home = makeHome();
    const clock = createVirtualClock({ start: "2026-02-07T03:00:00.000Z" });
    const store = open(home, { clock: () => clock.now() });
    const contract = makeContract({
      goal: "Mixed role attempt ceiling",
      limits: { maxAttempts: 2, maxIterations: 5, maxToolCalls: 10, maxDurationMs: 1_000, maxCostMicros: 500 },
    });
    const ids = createSeededIds(26);
    const { loopId, taskId } = startGoal(store, contract, ids);

    const workerAttempt = ids.next("attempt");
    const worker = acceptedReservation(reserve(store, reserveInput({
      loopId,
      expectedRevision: 1,
      expectedEpoch: 0,
      role: "worker",
      attemptId: workerAttempt,
      requested: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 20 },
    })));
    expect(worker.attempt).toMatchObject({ role: "worker", ordinal: 1, taskId });
    expect(acceptedRelease(store.applyOnce("lease", "release-mixed-worker", {
      attemptId: workerAttempt,
    }, (ctx) => ctx.releaseLease({
      loopId,
      attemptId: workerAttempt,
      leaseId: worker.lease.leaseId,
      expectedEpoch: 1,
    })).result).loop.revision).toBe(3);

    const reviewerAttempt = ids.next("attempt");
    const reviewer = acceptedReservation(reserve(store, reserveInput({
      loopId,
      expectedRevision: 3,
      expectedEpoch: 1,
      role: "reviewer",
      attemptId: reviewerAttempt,
      requested: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 20 },
    })));
    expect(reviewer.attempt).toMatchObject({ role: "reviewer", ordinal: 2, taskId });
    expect(acceptedRelease(store.applyOnce("lease", "release-mixed-reviewer", {
      attemptId: reviewerAttempt,
    }, (ctx) => ctx.releaseLease({
      loopId,
      attemptId: reviewerAttempt,
      leaseId: reviewer.lease.leaseId,
      expectedEpoch: 2,
    })).result).loop.revision).toBe(5);

    for (const role of ["worker", "reviewer"] as const) {
      const rejectedAttempt = ids.next("attempt");
      const rejected = reserve(store, reserveInput({
        loopId,
        expectedRevision: 5,
        expectedEpoch: 2,
        role,
        attemptId: rejectedAttempt,
        requested: { iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 20 },
      }));
      expect(rejected).toMatchObject({ accepted: false, reason: "ATTEMPT_LIMIT" });
      expect(store.getAttempt(rejectedAttempt)).toBeUndefined();
    }
    expect(store.listAttempts({ loopId }).map((attempt) => [attempt.role, attempt.ordinal]))
      .toEqual([["worker", 1], ["reviewer", 2]]);
    expect(store.listOutbox().filter((intent) => intent.kind === ATTEMPT_DISPATCH_KIND))
      .toHaveLength(2);
    expect(store.getLoop(loopId)).toMatchObject({ revision: 5, epoch: 2 });
  });

  test("replays domain mutations after a lost reply without duplicate rows or intents", () => {
    const home = makeHome();
    const clock = createVirtualClock({ start: "2026-02-08T00:00:00.000Z" });
    let failAfterCommit = true;
    const store = open(home, {
      clock: () => clock.now(),
      faults: {
        afterCommit: () => {
          if (failAfterCommit) throw new Error("simulated lost reply");
        },
      },
    });
    const contract = makeContract();
    const ids = createSeededIds(29);
    const loopId = ids.next("loop");
    const runId = ids.next("run");
    const taskId = ids.next("task");
    const startPayload = { loopId, request: "lost-reply-start" };
    const startInput: StartGoalInput = {
      loopId,
      runId,
      taskId,
      actor: "user",
      contract,
      confirmedDigest: contract.contentDigest,
      caps: { global: { maxCostMicros: 100 } },
    };
    expect(() => store.applyOnce("loop", "lost-start", startPayload, (ctx) =>
      ctx.startGoal(startInput))).toThrow("simulated lost reply");
    failAfterCommit = false;
    const startReplay = store.applyOnce<StartGoalResult>(
      "loop", "lost-start", startPayload, () => {
        throw new Error("replayed start transition must not run");
      },
    );
    expect(startReplay.replayed).toBe(true);
    expect(startReplay.result.loopId).toBe(loopId);
    expect(store.listLoops()).toHaveLength(1);

    const attemptId = ids.next("attempt");
    const reservePayload = { attemptId, request: "lost-reply-reserve" };
    const reserveData = reserveInput({
      loopId,
      expectedRevision: 1,
      expectedEpoch: 0,
      attemptId,
      requested: { iterations: 1, toolCalls: 2, durationMs: 50, costMicros: 60 },
    });
    failAfterCommit = true;
    expect(() => store.applyOnce("admission", "lost-reserve", reservePayload, (ctx) =>
      ctx.reserveAttempt(reserveData))).toThrow("simulated lost reply");
    failAfterCommit = false;
    const reserveReplay = store.applyOnce<AttemptReserved>(
      "admission", "lost-reserve", reservePayload, () => {
        throw new Error("replayed reserve transition must not run");
      },
    );
    expect(reserveReplay.replayed).toBe(true);
    expect(reserveReplay.result).toMatchObject({
      accepted: true,
      attempt: { attemptId, ordinal: 1, epoch: 1 },
      lease: { status: "active", epoch: 1 },
      reservation: { requested: { costMicros: 60 }, outstanding: { costMicros: 60 } },
    });
    expect(store.listAttempts({ loopId })).toHaveLength(1);
    expect(store.listReservations({ loopId })).toHaveLength(1);
    expect(store.listUsageReceipts()).toEqual([]);
    expect(store.listOutbox().map((intent) => intent.key)).toEqual([
      `${loopId}.r1.admission.activate`,
      `dispatch:${attemptId}`,
    ]);
    expect(store.readEvents(0, 50).events.map((event) => event.type)).toEqual([
      "goal.confirmed", "attempt.reserved",
    ]);
    expect(store.getLoop(loopId)).toMatchObject({ revision: 2, epoch: 1 });
    store.close();
    stores.length = 0;
    const reopened = open(home, { clock: () => clock.now() });
    expect(reopened.getAttempt(attemptId)?.epoch).toBe(1);
    expect(reopened.getActiveLease()?.attemptId).toBe(attemptId);
    expect(reopened.getLedgerTotals({ loopId }).outstanding.costMicros).toBe(60);
    expect(reopened.listOutbox()).toHaveLength(2);
  });
  test("retains estimated usage and holds until an exact reconciliation", () => {
    const home = makeHome();
    const clock = createVirtualClock({ start: "2026-02-09T00:00:00.000Z" });
    const store = open(home, { clock: () => clock.now() });
    const contract = makeContract({
      limits: { maxAttempts: 2, maxIterations: 5, maxToolCalls: 10, maxDurationMs: 500, maxCostMicros: 500 },
    });
    const ids = createSeededIds(37);
    const { loopId } = startGoal(store, contract, ids);
    const attemptId = ids.next("attempt");
    const reserved = acceptedReservation(reserve(store, reserveInput({
      loopId,
      expectedRevision: 1,
      expectedEpoch: 0,
      attemptId,
      requested: { iterations: 1, toolCalls: 1, durationMs: 10, costMicros: 50 },
    })));
    const estimated = settle(store, {
      loopId,
      attemptId,
      providerAttemptId: "provider-estimate",
      epoch: 1,
      usage: { iterations: 1, costMicros: 20 },
      certainty: "estimated",
      final: true,
    }, "settle-estimate");
    expect(estimated).toMatchObject({
      accepted: true,
      duplicate: false,
      reconciled: false,
      receipt: {
        status: "uncertain",
        certainty: "estimated",
        charged: true,
        usage: { attempts: 0, iterations: 1, toolCalls: 0, durationMs: 0, costMicros: 20 },
        final: true,
      },
      reservation: {
        status: "uncertain",
        finalReported: false,
        outstanding: { attempts: 1, iterations: 0, toolCalls: 1, durationMs: 10, costMicros: 30 },
      },
    });
    expect(store.getLedgerTotals({ loopId })).toEqual({
      spent: { attempts: 0, iterations: 1, toolCalls: 0, durationMs: 0, costMicros: 20 },
      outstanding: { attempts: 1, iterations: 0, toolCalls: 1, durationMs: 10, costMicros: 30 },
    });
    expect(settle(store, {
      loopId,
      attemptId,
      providerAttemptId: "provider-estimate",
      epoch: 1,
      usage: { iterations: 1, costMicros: 20 },
      certainty: "estimated",
      final: true,
    }, "settle-estimate-duplicate")).toMatchObject({ accepted: true, duplicate: true });
    expect(store.getLedgerTotals({ loopId }).spent.costMicros).toBe(20);

    const exact = settle(store, {
      loopId,
      attemptId,
      providerAttemptId: "provider-estimate",
      epoch: 1,
      usage: { costMicros: 15, iterations: 1 },
      certainty: "exact",
      final: true,
    }, "settle-estimate-exact");
    expect(exact).toMatchObject({
      accepted: true,
      duplicate: false,
      reconciled: true,
      receipt: {
        status: "reconciled",
        certainty: "exact",
        charged: true,
        usage: { attempts: 1, iterations: 1, toolCalls: 0, durationMs: 0, costMicros: 15 },
      },
      reservation: {
        status: "settled",
        finalReported: true,
        outstanding: { attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0 },
      },
    });
    expect(store.getLedgerTotals({ loopId })).toEqual({
      spent: { attempts: 1, iterations: 1, toolCalls: 0, durationMs: 0, costMicros: 15 },
      outstanding: { attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0 },
    });
    expect(settle(store, {
      loopId,
      attemptId,
      providerAttemptId: "provider-estimate",
      epoch: 1,
      usage: { costMicros: 15, iterations: 1 },
      certainty: "exact",
      final: true,
    }, "settle-estimate-exact-duplicate")).toMatchObject({ accepted: true, duplicate: true });
    expect(store.getLedgerTotals({ loopId }).spent.costMicros).toBe(15);
    if (!exact.accepted) throw new Error("Exact usage reconciliation was rejected");
    expect(store.getReservation(reserved.reservation.reservationId)).toEqual(
      exact.reservation,
    );

    store.close();
    stores.length = 0;
    const reopened = open(home, { clock: () => clock.now() });
    expect(reopened.getUsageReceipt("provider-estimate")).toMatchObject({
      status: "reconciled",
      usage: { attempts: 1, iterations: 1, costMicros: 15 },
    });
    expect(reopened.getLedgerTotals({ loopId }).spent.costMicros).toBe(15);
  });

  test("F08: simultaneous independent contenders race the writer slot with one winner", async () => {
    const home = makeHome();
    const clock = createVirtualClock({ start: "2026-02-10T00:00:00.000Z" });
    const store = open(home, { clock: () => clock.now() });
    const ids = createSeededIds(41);
    const contractA = makeContract({ goal: "Simultaneous slot A" });
    const contractB = makeContract({ goal: "Simultaneous slot B" });
    const loopA = startGoal(store, contractA, ids);
    const loopB = startGoal(store, contractB, ids);
    store.close();
    stores.length = 0;
    const contenderIds = createSeededIds(42);
    const configs: ContenderConfig[] = [
      {
        contender: "slot-a",
        loopId: loopA.loopId,
        role: "worker",
        mode: "slot",
        attemptId: contenderIds.next("attempt"),
        leaseId: contenderIds.next("lease"),
        reservationId: contenderIds.next("res"),
      },
      {
        contender: "slot-b",
        loopId: loopB.loopId,
        role: "worker",
        mode: "slot",
        attemptId: contenderIds.next("attempt"),
        leaseId: contenderIds.next("lease"),
        reservationId: contenderIds.next("res"),
      },
    ];
    const outcomes = await runSimultaneousContenders(home, configs);
    const winners = [...outcomes.entries()].filter(([, outcome]) => outcome.accepted);
    const losers = [...outcomes.entries()].filter(([, outcome]) => !outcome.accepted);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]![1]).toMatchObject({ accepted: false, reason: "SLOT_BUSY" });
    const [winnerName, winner] = winners[0]!;
    const winnerLoop = winnerName === "slot-a" ? loopA : loopB;
    const loserLoop = winnerName === "slot-a" ? loopB : loopA;
    expect(winner).toMatchObject({
      accepted: true,
      leaseStatus: "active",
      loopRevision: 2,
    });

    const reopened = open(home, { clock: () => clock.now() });
    expect(reopened.listAttempts()).toHaveLength(1);
    expect(reopened.listAttempts()[0]).toMatchObject({
      attemptId: winner.attemptId,
      loopId: winnerLoop.loopId,
      ordinal: 1,
      role: "worker",
      epoch: 1,
    });
    expect(reopened.listReservations()).toHaveLength(1);
    expect(reopened.listReservations()[0]).toMatchObject({
      reservationId: winner.reservationId,
      attemptId: winner.attemptId,
      status: "held",
      outstanding: { attempts: 1, iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 60 },
    });
    expect(reopened.getActiveLease()).toMatchObject({
      leaseId: winner.leaseId,
      attemptId: winner.attemptId,
      status: "active",
    });
    expect(reopened.getLoop(winnerLoop.loopId)).toMatchObject({ revision: 2, epoch: 1 });
    expect(reopened.getLoop(loserLoop.loopId)).toMatchObject({ revision: 1, epoch: 0 });
    expect(reopened.listAttempts({ loopId: loserLoop.loopId })).toEqual([]);
    const dispatch = reopened.listOutbox().filter((intent) =>
      intent.kind === ATTEMPT_DISPATCH_KIND);
    expect(dispatch).toHaveLength(1);
    expect(dispatch[0]?.key).toBe(`dispatch:${winner.attemptId}`);
    expect(reopened.listOutbox()).toHaveLength(3);
    expect(reopened.readEvents(0, 50).events.filter((event) =>
      event.type === "attempt.reserved")).toHaveLength(1);
    expect(reopened.readEvents(0, 50).events.filter((event) =>
      event.type === "admission.rejected")).toHaveLength(1);
    expect(reopened.getLedgerTotals()).toEqual({
      spent: { attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0 },
      outstanding: { attempts: 1, iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 60 },
    });
  }, 10_000);

  test("F08: simultaneous independent contenders race the final money cap with one winner", async () => {
    const home = makeHome();
    const clock = createVirtualClock({ start: "2026-02-10T01:00:00.000Z" });
    const store = open(home, { clock: () => clock.now() });
    const ids = createSeededIds(43);
    const contractA = makeContract({ goal: "Simultaneous money A" });
    const contractB = makeContract({ goal: "Simultaneous money B" });
    const loopA = startGoal(store, contractA, ids, {
      caps: { global: { maxCostMicros: 100 } },
    });
    const loopB = startGoal(store, contractB, ids);
    expect(store.getGlobalCaps()).toEqual({ maxCostMicros: 100 });
    store.close();
    stores.length = 0;
    const contenderIds = createSeededIds(44);
    const configs: ContenderConfig[] = [
      {
        contender: "money-a",
        loopId: loopA.loopId,
        role: "worker",
        mode: "money",
        attemptId: contenderIds.next("attempt"),
        leaseId: contenderIds.next("lease"),
        reservationId: contenderIds.next("res"),
      },
      {
        contender: "money-b",
        loopId: loopB.loopId,
        role: "worker",
        mode: "money",
        attemptId: contenderIds.next("attempt"),
        leaseId: contenderIds.next("lease"),
        reservationId: contenderIds.next("res"),
      },
    ];
    const outcomes = await runSimultaneousContenders(home, configs);
    const winners = [...outcomes.entries()].filter(([, outcome]) => outcome.accepted);
    const losers = [...outcomes.entries()].filter(([, outcome]) => !outcome.accepted);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]![1]).toMatchObject({
      accepted: false,
      reason: "LIMIT_EXCEEDED",
      dimension: "costMicros",
      scope: "global",
      limit: 100,
      required: 120,
    });
    const [winnerName, winner] = winners[0]!;
    const winnerLoop = winnerName === "money-a" ? loopA : loopB;
    const loserLoop = winnerName === "money-a" ? loopB : loopA;
    expect(winner).toMatchObject({
      accepted: true,
      leaseStatus: "released",
      loopRevision: 3,
    });

    const reopened = open(home, { clock: () => clock.now() });
    expect(reopened.getGlobalCaps()).toEqual({ maxCostMicros: 100 });
    expect(reopened.listAttempts()).toHaveLength(1);
    expect(reopened.listAttempts()[0]).toMatchObject({
      attemptId: winner.attemptId,
      loopId: winnerLoop.loopId,
      ordinal: 1,
      role: "worker",
      epoch: 1,
    });
    expect(reopened.listReservations()).toHaveLength(1);
    expect(reopened.listReservations()[0]).toMatchObject({
      reservationId: winner.reservationId,
      attemptId: winner.attemptId,
      status: "held",
      outstanding: { attempts: 1, iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 60 },
    });
    expect(reopened.getLease(winner.leaseId!)).toMatchObject({
      status: "released",
      epoch: 1,
    });
    expect(reopened.getActiveLease()).toBeUndefined();
    expect(reopened.getLoop(winnerLoop.loopId)).toMatchObject({ revision: 3, epoch: 1 });
    expect(reopened.getLoop(loserLoop.loopId)).toMatchObject({ revision: 1, epoch: 0 });
    expect(reopened.listAttempts({ loopId: loserLoop.loopId })).toEqual([]);
    const dispatch = reopened.listOutbox().filter((intent) =>
      intent.kind === ATTEMPT_DISPATCH_KIND);
    expect(dispatch).toHaveLength(1);
    expect(dispatch[0]?.key).toBe(`dispatch:${winner.attemptId}`);
    expect(reopened.listOutbox()).toHaveLength(3);
    expect(reopened.readEvents(0, 50).events.filter((event) =>
      event.type === "attempt.reserved")).toHaveLength(1);
    expect(reopened.readEvents(0, 50).events.filter((event) =>
      event.type === "admission.rejected")).toHaveLength(1);
    expect(reopened.readEvents(0, 50).events.filter((event) =>
      event.type === "lease.released")).toHaveLength(1);
    expect(reopened.getLedgerTotals()).toEqual({
      spent: { attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0 },
      outstanding: { attempts: 1, iterations: 1, toolCalls: 1, durationMs: 50, costMicros: 60 },
    });
    reopened.close();
    stores.length = 0;
    const durable = open(home, { clock: () => clock.now() });
    expect(durable.getGlobalCaps()).toEqual({ maxCostMicros: 100 });
    expect(durable.listAttempts().map((attempt) => attempt.attemptId))
      .toEqual([winner.attemptId]);
    expect(durable.listReservations()).toHaveLength(1);
    expect(durable.getActiveLease()).toBeUndefined();
    expect(durable.listOutbox().filter((intent) =>
      intent.kind === ATTEMPT_DISPATCH_KIND)).toHaveLength(1);
  }, 10_000);

});
