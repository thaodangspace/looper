import { describe, expect, test } from "vitest";
import {
  MAX_INTERPRETER_QUEUE, MAX_INTERPRETER_STEPS, createSeededIds, describeEffect,
  runEventInterpreter,
  type Clock, type EffectInput, type InterpreterOutcome,
} from "@looper/core";
import {
  STORE_MIGRATIONS, STORE_SCHEMA_VERSION, StoreError, openStore,
  type Migration, type Store,
} from "@looper/daemon";
import { createTestHome } from "../support/home.js";
import {
  assertLedgerSnapshot, runOwnershipSimulation, runProtocolSimulation,
  runSeededStoreHistory,
} from "../support/simulation.js";
import { createVirtualClock } from "../support/virtual-clock.js";

describe("core determinism primitives", () => {
  test("injects wall and monotonic time and deterministic IDs", () => {
    const clock = createVirtualClock();
    expect(clock.snapshot()).toEqual({
      wall: "2026-01-01T00:00:00.000Z",
      monotonicMs: 0,
    });
    clock.advance(1500);
    expect(clock.now().toISOString()).toBe("2026-01-01T00:00:01.500Z");
    expect(clock.monotonicMs()).toBe(1500);
    clock.setWall("2025-12-31T23:59:59.000Z");
    expect(clock.now().toISOString()).toBe("2025-12-31T23:59:59.000Z");
    expect(clock.monotonicMs()).toBe(1500);
    expect(() => clock.advance(-1)).toThrow(RangeError);
    expect(() => clock.advance(1.5)).toThrow(RangeError);
    expect(() => createVirtualClock({ monotonicStart: -1 })).toThrow(RangeError);

    const first = createSeededIds(7);
    const second = createSeededIds(7);
    const other = createSeededIds(8);
    const sequence = [first.next(), first.next("req"), first.next()];
    expect(sequence).toEqual([second.next(), second.next("req"), second.next()]);
    expect(first.next()).not.toBe(other.next());
    for (const seed of [-1, 1.5, 0x1_0000_0000, Number.NaN]) {
      expect(() => createSeededIds(seed)).toThrow(RangeError);
    }
    for (const prefix of ["", "1bad", "bad prefix", "a".repeat(33)]) {
      expect(() => createSeededIds(1).next(prefix)).toThrow(RangeError);
    }
  });

  test("validates and freezes declarative effect descriptions", () => {
    const payload = { nested: ["one"] };
    const effect = describeEffect({ key: "effect-1", kind: "test.effect", payload });
    expect(effect).toEqual({ key: "effect-1", kind: "test.effect", payload });
    expect(Object.isFrozen(effect)).toBe(true);
    expect(effect.payload).toBe(payload);

    for (const invalid of [
      null,
      [],
      {},
      { key: "a", kind: "b" },
      { key: "a", kind: "b", payload: {} , extra: true },
      { key: "bad key", kind: "b", payload: {} },
      { key: "a", kind: "", payload: {} },
      { key: "a", kind: "b", payload: undefined },
      { key: 7, kind: "b", payload: {} },
    ]) {
      expect(() => describeEffect(invalid as unknown as EffectInput)).toThrow(RangeError);
    }
  });

  test("seeded interpreter bounds steps and emits deterministic minimal traces", () => {
    const effect = describeEffect({
      key: "effect-1",
      kind: "test.effect",
      payload: { secret: "canary-payload" },
    });
    const events = Array.from({ length: 5 }, () => ({ type: "step", effect }));
    const run = (
      seed: number,
      maxSteps = 5,
      options: { readonly blocked?: boolean } = {},
    ) => {
      const clock = createVirtualClock({ monotonicStart: 10 });
      const ids = createSeededIds(seed);
      return runEventInterpreter({
        seed,
        maxSteps,
        clock,
        ids,
        initialState: { total: 0 },
        initialEvents: events,
        interpret(state, _event, controls): InterpreterOutcome<{ total: number }> {
          clock.advance(10);
          const choice = controls.nextInt(4);
          const id = controls.ids.next("event");
          return {
            state: { total: state.total + choice },
            summary: `step:${controls.step}:${id}:${choice}`,
            ...(options.blocked === true && controls.step === 1
              ? { status: "blocked" as const }
              : {}),
          };
        },
      });
    };

    const first = run(9);
    const second = run(9);
    expect(first).toEqual(second);
    expect(first.status).toBe("done");
    expect(first.steps).toBe(5);
    expect(first.pendingEvents).toBe(0);
    expect(first.trace).toHaveLength(5);
    expect(first.trace[0]).toEqual({
      step: 1,
      type: "step",
      effectKey: "effect-1",
      summary: expect.stringContaining("step:1:"),
      at: "2026-01-01T00:00:00.000Z",
      elapsedMs: 0,
    });
    expect(first.trace.map((entry) => entry.elapsedMs)).toEqual([0, 10, 20, 30, 40]);
    expect(Object.keys(first.trace[0]!).sort()).toEqual([
      "at", "effectKey", "elapsedMs", "step", "summary", "type",
    ]);
    expect(JSON.stringify(first)).not.toContain("canary-payload");
    expect(run(10).trace).not.toEqual(first.trace);

    const bounded = run(9, 2);
    expect(bounded).toMatchObject({
      status: "step-limit", steps: 2, pendingEvents: 3,
    });
    expect(bounded.trace).toHaveLength(2);
    const blocked = run(9, 5, { blocked: true });
    expect(blocked).toMatchObject({ status: "blocked", steps: 1, pendingEvents: 4 });

    const base = {
      seed: 1,
      maxSteps: 1,
      clock: createVirtualClock(),
      ids: createSeededIds(1),
      initialState: {},
      initialEvents: [{ type: "step" }],
      interpret: (state: {}) => ({ state, summary: "ok" }),
    };
    expect(() => runEventInterpreter({ ...base, seed: -1 })).toThrow(RangeError);
    expect(() => runEventInterpreter({ ...base, maxSteps: 0 })).toThrow(RangeError);
    expect(() => runEventInterpreter({
      ...base, maxSteps: MAX_INTERPRETER_STEPS + 1,
    })).toThrow(RangeError);
    expect(() => runEventInterpreter({
      ...base, extra: true,
    } as unknown as typeof base)).toThrow(RangeError);
    expect(() => runEventInterpreter({
      ...base, initialEvents: [{ type: "bad type" }],
    })).toThrow(RangeError);
    expect(() => runEventInterpreter({
      ...base,
      clock: {
        now: () => new Date("invalid"),
        monotonicMs: () => 0,
      } satisfies Clock,
    })).toThrow(RangeError);
    let monotonic = 5;
    expect(() => runEventInterpreter({
      ...base,
      clock: {
        now: () => new Date(0),
        monotonicMs: () => (monotonic -= 10),
      },
      initialEvents: [{ type: "a" }, { type: "b" }],
    })).toThrow(/monotonic/);
    expect(() => runEventInterpreter({
      ...base,
      initialEvents: Array.from({ length: MAX_INTERPRETER_QUEUE + 1 }, () => ({ type: "step" })),
    })).toThrow(RangeError);
    expect(() => runEventInterpreter({
      ...base,
      interpret: (state: {}) => ({
        state,
        summary: "emit",
        events: Array.from({ length: MAX_INTERPRETER_QUEUE + 1 }, () => ({ type: "step" })),
      }),
    })).toThrow(/queue exceeded/);
    expect(() => runEventInterpreter({
      ...base,
      verify: () => {
        throw new Error("invariant failed");
      },
    })).toThrow("invariant failed");
  });

  test("rejects backward monotonic samples above baseline and accepts equal readings", () => {
    const backward = [0, 10, 5];
    expect(() => runEventInterpreter({
      seed: 1,
      maxSteps: 2,
      clock: {
        now: () => new Date(0),
        monotonicMs: () => backward.shift()!,
      },
      ids: createSeededIds(1),
      initialState: 0,
      initialEvents: [{ type: "a" }, { type: "b" }],
      interpret: (state) => ({ state, summary: "step" }),
    })).toThrow(/monotonic/);

    const equal = [5, 10, 10];
    const result = runEventInterpreter({
      seed: 1,
      maxSteps: 2,
      clock: {
        now: () => new Date(0),
        monotonicMs: () => equal.shift()!,
      },
      ids: createSeededIds(1),
      initialState: 0,
      initialEvents: [{ type: "a" }, { type: "b" }],
      interpret: (state) => ({ state, summary: "step" }),
    });
    expect(result.status).toBe("done");
    expect(result.steps).toBe(2);
    expect(result.trace.map((entry) => entry.elapsedMs)).toEqual([5, 5]);
  });
});

describe("deterministic fault simulation", () => {
  test("F01: seeded contenders keep one owner and preserve live endpoints", () => {
    const first = runOwnershipSimulation({ seed: 1 });
    const second = runOwnershipSimulation({ seed: 1 });
    expect(first).toEqual(second);
    expect(first.status).toBe("done");
    expect(first.steps).toBe(9);
    expect(first.state.homes.a.owners).toEqual([]);
    expect(first.state.homes.a.endpoint).toMatchObject({ live: true, owner: null });
    expect(first.state.homes.a.foreignInode).toBe(first.state.homes.a.endpoint!.ino);
    expect(first.state.homes.b.endpoint).toBeNull();
    expect(first.state.refusals).toBeGreaterThanOrEqual(2);
    expect(first.state.recoveries).toBe(1);
    expect(first.state.livePreserved).toBe(1);
    expect(runOwnershipSimulation({ seed: 2 }).trace).not.toEqual(first.trace);

    expect(() => runOwnershipSimulation({ seed: 1, faultyCleanup: true }))
      .toThrow(/F01 invariant: live endpoint deleted/);
  });

  test("F02: seeded command histories replay exactly and reject conflicts", () => {
    const first = runSeededStoreHistory({ seed: 7, steps: 24 });
    const second = runSeededStoreHistory({ seed: 7, steps: 24 });
    expect(first).toEqual(second);
    expect(first.status).toBe("done");
    expect(first.steps).toBe(24);
    expect(new Set(first.actions)).toEqual(new Set(["commit", "replay", "conflict"]));
    expect(first.snapshot.revision).toBeGreaterThanOrEqual(5);
    expect(first.snapshot.lastSequence).toBe(first.snapshot.revision);
    expect(first.snapshot.receiptKeys).toHaveLength(first.snapshot.revision);
    expect(first.trace).toHaveLength(24);
    assertLedgerSnapshot(first.snapshot);
    expect(runSeededStoreHistory({ seed: 11, steps: 24 }).trace).not.toEqual(first.trace);

    const duplicateSequence = {
      ...first.snapshot,
      events: first.snapshot.events.map((event, index) => (
        index === 1 ? { ...event, sequence: 1 } : event
      )),
    };
    expect(() => assertLedgerSnapshot(duplicateSequence))
      .toThrow("non-contiguous event sequence");
    expect(() => assertLedgerSnapshot({ ...first.snapshot, counter: "0" }))
      .toThrow("metadata counter mismatch");
    expect(() => assertLedgerSnapshot({
      ...first.snapshot,
      events: first.snapshot.events.map((event, index) => (
        index === 1 ? { ...event, correlationId: first.snapshot.events[0]!.correlationId } : event
      )),
    })).toThrow("event and receipt order mismatch");
  });

  test("F03: failed transactions, migration failure and full disk preserve prior state", () => {
    const run = () => {
      const home = createTestHome("looper-f3-");
      const clock = createVirtualClock({ start: "2026-03-01T00:00:00.000Z" });
      const trace: unknown[] = [];
      let store: Store | undefined;
      try {
        store = openStore(home.home, { clock: () => clock.now() });
        const priorPayload = { expectedRevision: 0 };
        const prior = store.applyOnce("sim", "prior", priorPayload, (context) => {
          context.expectRevision(0);
          context.setMetadata("counter", "1");
          context.emit({
            type: "sim.prior", correlationId: "prior", data: { kept: true },
          });
          context.enqueue({
            key: "effect:prior", kind: "sim.effect", payload: { kept: true },
          });
          return { kept: true };
        });
        trace.push({ step: "prior", at: prior.createdAt, revision: prior.revision });

        expect(() => store!.applyOnce("sim", "aborted", { n: 1 }, (context) => {
          context.setMetadata("counter", "bad");
          context.emit({ type: "sim.aborted", correlationId: "aborted" });
          context.enqueue({
            key: "effect:aborted", kind: "sim.effect", payload: {},
          });
          throw new Error("aborted transition");
        })).toThrow("aborted transition");
        const afterAbort = {
          health: store.health(),
          counter: store.getMetadata("counter"),
          receipt: store.readReceipt("sim", "aborted"),
          events: store.readEvents(0, 10).events.map((event) => event.type),
          outbox: store.listOutbox().map((intent) => intent.key),
        };
        expect(afterAbort).toEqual({
          health: expect.objectContaining({ revision: 1, lastSequence: 1 }),
          counter: "1",
          receipt: undefined,
          events: ["sim.prior"],
          outbox: ["effect:prior"],
        });
        trace.push({ step: "aborted", ...afterAbort, receipt: null });
        store.close();

        store = openStore(home.home, {
          clock: () => clock.now(),
          faults: {
            beforeCommit: () => {
              throw new Error("simulated disk full");
            },
          },
        });
        expect(() => store!.applyOnce("sim", "disk-full", { n: 2 }, (context) => {
          context.setMetadata("counter", "2");
          context.emit({ type: "sim.disk-full", correlationId: "disk-full" });
          context.enqueue({
            key: "effect:disk-full", kind: "sim.effect", payload: {},
          });
          return { ok: true };
        })).toThrow("simulated disk full");
        const afterDisk = {
          health: store.health(),
          counter: store.getMetadata("counter"),
          receipt: store.readReceipt("sim", "disk-full"),
          events: store.readEvents(0, 10).events.map((event) => event.type),
          outbox: store.listOutbox().map((intent) => intent.key),
        };
        expect(afterDisk).toEqual({
          health: expect.objectContaining({ revision: 1, lastSequence: 1 }),
          counter: "1",
          receipt: undefined,
          events: ["sim.prior"],
          outbox: ["effect:prior"],
        });
        trace.push({ step: "disk-full", ...afterDisk, receipt: null });
        store.close();

        const nextVersion = STORE_SCHEMA_VERSION + 1;
        const failingV2: Migration = {
          version: nextVersion,
          name: "simulated-failing-upgrade",
          up(db) {
            db.exec(`
              CREATE TABLE marker (id INTEGER PRIMARY KEY);
              DELETE FROM receipts;
              DELETE FROM events;
              DELETE FROM outbox;
              DELETE FROM metadata WHERE key = 'counter';
            `);
            throw new Error("simulated migration failure");
          },
        };
        let migrationError: unknown;
        try {
          openStore(home.home, {
            clock: () => clock.now(),
            migrations: [...STORE_MIGRATIONS, failingV2],
          });
        } catch (error) {
          migrationError = error;
        }
        expect(migrationError).toBeInstanceOf(StoreError);
        expect(migrationError).toMatchObject({ code: "MIGRATION_FAILED" });
        store = openStore(home.home, { clock: () => clock.now() });
        expect(store.health()).toMatchObject({
          schemaVersion: STORE_SCHEMA_VERSION, revision: 1, lastSequence: 1,
        });
        expect(store.getMetadata("counter")).toBe("1");
        expect(store.readReceipt("sim", "prior")).toMatchObject({ result: { kept: true } });
        expect(store.readEvents(0, 10).events.map((event) => event.type)).toEqual(["sim.prior"]);
        expect(store.listOutbox().map((intent) => intent.key)).toEqual(["effect:prior"]);
        trace.push({
          step: "failed-migration",
          health: store.health(),
          counter: store.getMetadata("counter"),
          events: store.readEvents(0, 10).events.map((event) => event.type),
          outbox: store.listOutbox().map((intent) => intent.key),
        });
        store.close();

        const workingV2: Migration = {
          version: nextVersion,
          name: "add-marker",
          up(db) {
            db.exec("CREATE TABLE marker (id INTEGER PRIMARY KEY) STRICT");
          },
        };
        store = openStore(home.home, {
          clock: () => clock.now(),
          migrations: [...STORE_MIGRATIONS, workingV2],
        });
        expect(store.health()).toMatchObject({ schemaVersion: nextVersion, revision: 1 });
        expect(store.applyOnce("sim", "prior", priorPayload, () => {
          throw new Error("replay must not run");
        })).toMatchObject({ replayed: true, result: { kept: true } });
        trace.push({ step: "upgraded", health: store.health() });
        store.close();

        let newerError: unknown;
        try {
          openStore(home.home, { clock: () => clock.now() });
        } catch (error) {
          newerError = error;
        }
        expect(newerError).toBeInstanceOf(StoreError);
        expect(newerError).toMatchObject({ code: "SCHEMA_NEWER" });
        store = openStore(home.home, {
          clock: () => clock.now(),
          migrations: [...STORE_MIGRATIONS, workingV2],
        });
        expect(store.getMetadata("counter")).toBe("1");
        expect(store.listOutbox().map((intent) => intent.key)).toEqual(["effect:prior"]);
        trace.push({
          step: "reopened-v2",
          health: store.health(),
          counter: store.getMetadata("counter"),
        });
        store.close();
        store = undefined;
        return trace;
      } finally {
        if (store !== undefined) store.close();
        home.dispose();
      }
    };
    const first = run();
    expect(run()).toEqual(first);
    expect(first.map((entry) => (entry as { step: string }).step)).toEqual([
      "prior", "aborted", "disk-full", "failed-migration", "upgraded", "reopened-v2",
    ]);
  });

  test("F04: malformed, oversized, incompatible and slow traffic preserve ledger", () => {
    const first = runProtocolSimulation({ seed: 5 });
    const second = runProtocolSimulation({ seed: 5 });
    expect(first).toEqual(second);
    expect(first.status).toBe("done");
    expect(first.steps).toBe(6);
    expect(first.state.clients.healthy).toEqual({ open: true, queueBytes: 0 });
    expect(first.state.clients.slow).toEqual({ open: false, queueBytes: 0 });
    expect(first.state.offendersRejected).toBe(4);
    expect(first.state.validRequests).toBe(2);
    expect(first.state.ledger).toEqual({ revision: 0, lastSequence: 0 });
    expect(JSON.stringify(first)).not.toContain("canary");
    expect(runProtocolSimulation({ seed: 6 }).trace).not.toEqual(first.trace);
    expect(() => runProtocolSimulation({ seed: 5, faultyQueue: true }))
      .toThrow(/F04 invariant: queue bound exceeded/);
  });
});
