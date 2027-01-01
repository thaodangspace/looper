import { createHash } from "node:crypto";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_READ_LIMIT, MAX_READ_LIMIT, openStore, STORE_MIGRATIONS, STORE_SCHEMA_VERSION,
  type Migration, type OpenStoreOptions, type Store, type Transition,
  type TransitionContext,
} from "@looper/daemon";
import { afterEach, describe, expect, test } from "vitest";
import { createTestHome, type TestHome } from "../support/home.js";

const homes: TestHome[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // Teardown must keep going even if a test already closed or broke a store.
    }
  }
  for (const home of homes.splice(0)) home.dispose();
});

function makeHome(): TestHome {
  const home = createTestHome();
  homes.push(home);
  return home;
}

function makeClock(start = Date.UTC(2026, 0, 1)): {
  readonly clock: () => Date;
  readonly calls: () => number;
} {
  let tick = start;
  let calls = 0;
  return {
    clock: () => {
      calls += 1;
      const value = new Date(tick);
      tick += 1000;
      return value;
    },
    calls: () => calls,
  };
}

function open(home: TestHome, options: OpenStoreOptions): Store {
  const store = openStore(home.home, options);
  stores.push(store);
  return store;
}

function failure(code: string, details?: Record<string, unknown>) {
  return expect.objectContaining({
    name: "StoreError",
    code,
    ...(details === undefined ? {} : { details }),
  });
}

describe("durable single-writer store", () => {
  test("opens a WAL store with numbered schema and health facts", () => {
    const home = makeHome();
    const store = open(home, { clock: makeClock().clock });
    expect(existsSync(home.dbPath)).toBe(true);
    expect(store.health()).toEqual({
      schemaVersion: STORE_SCHEMA_VERSION,
      revision: 0,
      lastSequence: 0,
      journalMode: "wal",
      foreignKeys: true,
      synchronous: "full",
      busyTimeoutMs: 5000,
    });
    expect(store.readEvents()).toEqual({
      events: [], nextCursor: 0, hasMore: false, firstSequence: null, lastSequence: 0,
    });
    expect(() => store.readEvents(1, DEFAULT_READ_LIMIT))
      .toThrow(failure("GAP", { lastSequence: 0 }));
    expect(store.listOutbox()).toEqual([]);
    expect(store.getMetadata("counter")).toBeUndefined();
    expect(store.readReceipt("test", "missing")).toBeUndefined();
    store.close();
    store.close();
    expect(() => store.health()).toThrow(failure("STORE_CLOSED"));
  });

  test("A0.3: replays a committed mutation after a lost reply and reopen exactly once", () => {
    const home = makeHome();
    const clock = makeClock();
    let transitions = 0;
    const payload = { expectedRevision: 0, delta: 1 };
    const transition: Transition<{ acceptedRevision: number; counter: number }> = (ctx) => {
      transitions += 1;
      ctx.expectRevision(payload.expectedRevision);
      const current = Number(ctx.getMetadata("counter") ?? "0");
      ctx.setMetadata("counter", String(current + payload.delta));
      ctx.emit({
        type: "test.counter.changed",
        correlationId: "cmd-1",
        causationId: "test-scope",
        data: { counter: current + 1 },
      });
      ctx.enqueue({
        key: "effect-1",
        kind: "test.effect",
        payload: { counter: current + 1 },
      });
      return { acceptedRevision: ctx.revision + 1, counter: current + 1 };
    };

    const interrupted = open(home, {
      clock: clock.clock,
      faults: { afterCommit: () => { throw new Error("simulated lost reply"); } },
    });
    expect(() => interrupted.applyOnce("test", "cmd-1", payload, transition))
      .toThrow("simulated lost reply");
    expect(transitions).toBe(1);
    interrupted.close();

    const reopened = open(home, { clock: clock.clock });
    const replay = reopened.applyOnce("test", "cmd-1", payload, () => {
      throw new Error("replayed transition must not run");
    });
    expect(replay).toMatchObject({
      scope: "test",
      key: "cmd-1",
      revision: 1,
      lastSequence: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      result: { acceptedRevision: 1, counter: 1 },
      replayed: true,
    });
    expect(transitions).toBe(1);
    expect(clock.calls()).toBe(1);
    expect(reopened.health()).toMatchObject({ revision: 1, lastSequence: 1 });
    expect(reopened.getMetadata("counter")).toBe("1");
    expect(reopened.readReceipt("test", "cmd-1")).toEqual({
      scope: "test",
      key: "cmd-1",
      payloadHash: replay.payloadHash,
      result: { acceptedRevision: 1, counter: 1 },
      revision: 1,
      lastSequence: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    const events = reopened.readEvents(0, 10);
    expect(events.events).toHaveLength(1);
    expect(events.events[0]).toMatchObject({
      sequence: 1,
      type: "test.counter.changed",
      timestamp: "2026-01-01T00:00:00.000Z",
      correlationId: "cmd-1",
      causationId: "test-scope",
      data: { counter: 1 },
    });
    const outbox = reopened.listOutbox();
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      sequence: 1,
      key: "effect-1",
      kind: "test.effect",
      payload: { counter: 1 },
      status: "pending",
    });

    expect(reopened.applyOnce("test", "cmd-1", payload, () => {
      throw new Error("replayed transition must not run");
    })).toEqual(replay);
    const reordered = { delta: 1, expectedRevision: 0 };
    expect(reopened.applyOnce("test", "cmd-1", reordered, () => {
      throw new Error("reordered replay transition must not run");
    })).toEqual(replay);
    expect(() => reopened.applyOnce("test", "cmd-1", { ...payload, delta: 2 }, () => {
      throw new Error("conflicting transition must not run");
    })).toThrow(failure("CONFLICT"));
    expect(transitions).toBe(1);
    expect(reopened.health()).toMatchObject({ revision: 1, lastSequence: 1 });
    expect(reopened.getMetadata("counter")).toBe("1");
    expect(reopened.readEvents(0, 10).events).toHaveLength(1);
    expect(reopened.listOutbox()).toHaveLength(1);
  });

  test("checks receipts before revision checks and rolls back stale transitions", () => {
    const home = makeHome();
    const clock = makeClock();
    const store = open(home, { clock: clock.clock });
    const firstPayload = { expectedRevision: 0, value: "one" };
    const first = store.applyOnce("test", "first", firstPayload, (ctx) => {
      ctx.expectRevision(firstPayload.expectedRevision);
      ctx.setMetadata("state", "one");
      return { ok: true, revision: ctx.revision + 1 };
    });
    expect(first).toMatchObject({ revision: 1, replayed: false });

    store.applyOnce("test", "second", { expectedRevision: 1 }, (ctx) => {
      ctx.expectRevision(1);
      ctx.setMetadata("state", "two");
      ctx.emit({ type: "test.second", correlationId: "cmd-2" });
      return { ok: true };
    });

    const replay = store.applyOnce("test", "first", firstPayload, () => {
      throw new Error("replayed transition must not run");
    });
    expect(replay).toMatchObject({ replayed: true, revision: 1, result: { ok: true, revision: 1 } });
    expect(store.health()).toMatchObject({ revision: 2, lastSequence: 1 });

    let called = 0;
    expect(() => store.applyOnce("test", "third", { expectedRevision: 0 }, (ctx) => {
      called += 1;
      ctx.setMetadata("state", "three");
      ctx.emit({ type: "test.third", correlationId: "cmd-3" });
      ctx.enqueue({ key: "effect-3", kind: "test.effect", payload: {} });
      ctx.expectRevision(0);
      return { ok: true };
    })).toThrow(failure("CONFLICT"));
    expect(called).toBe(1);
    expect(store.getMetadata("state")).toBe("two");
    expect(store.health()).toMatchObject({ revision: 2, lastSequence: 1 });
    expect(store.readEvents(0, 10).events).toHaveLength(1);
    expect(store.listOutbox()).toEqual([]);
    expect(store.readReceipt("test", "third")).toBeUndefined();

    const fresh = store.applyOnce("test", "fourth", { expectedRevision: 2 }, (ctx) => {
      ctx.expectRevision(2);
      ctx.setMetadata("state", "four");
      return { ok: true, revision: ctx.revision + 1 };
    });
    expect(fresh).toMatchObject({ revision: 3, replayed: false });
    expect(store.getMetadata("state")).toBe("four");
  });

  test("rolls back interrupted transitions and before-commit failures without consuming sequence", () => {
    const home = makeHome();
    const clock = makeClock();
    let failCommit = true;
    const store = open(home, {
      clock: clock.clock,
      faults: {
        beforeCommit: () => {
          if (failCommit) {
            failCommit = false;
            throw new Error("simulated disk full");
          }
        },
      },
    });
    const increment: Transition<{ count: number }> = (ctx) => {
      const count = Number(ctx.getMetadata("count") ?? "0") + 1;
      ctx.setMetadata("count", String(count));
      ctx.emit({ type: "test.incremented", correlationId: "cmd-increment", data: { count } });
      ctx.enqueue({ key: "effect-count", kind: "test.effect", payload: { count } });
      return { count };
    };

    expect(() => store.applyOnce("test", "abort-transition", { n: 1 }, (ctx) => {
      ctx.setMetadata("count", "bad");
      ctx.emit({ type: "test.aborted", correlationId: "cmd-abort" });
      ctx.enqueue({ key: "effect-abort", kind: "test.effect", payload: {} });
      throw new Error("aborted transition");
    })).toThrow("aborted transition");
    expect(store.health()).toMatchObject({ revision: 0, lastSequence: 0 });
    expect(store.getMetadata("count")).toBeUndefined();
    expect(store.readReceipt("test", "abort-transition")).toBeUndefined();
    expect(store.readEvents(0, 10).events).toEqual([]);
    expect(store.listOutbox()).toEqual([]);

    expect(() => store.applyOnce("test", "abort-commit", { n: 2 }, increment))
      .toThrow("simulated disk full");
    expect(store.health()).toMatchObject({ revision: 0, lastSequence: 0 });
    expect(store.getMetadata("count")).toBeUndefined();
    expect(store.readReceipt("test", "abort-commit")).toBeUndefined();
    expect(store.readEvents(0, 10).events).toEqual([]);
    expect(store.listOutbox()).toEqual([]);

    const applied = store.applyOnce("test", "abort-commit", { n: 2 }, increment);
    expect(applied).toMatchObject({ replayed: false, revision: 1, lastSequence: 1, result: { count: 1 } });
    expect(store.health()).toMatchObject({ revision: 1, lastSequence: 1 });
    expect(store.getMetadata("count")).toBe("1");
    expect(store.readEvents(0, 10).events.map((event) => event.sequence)).toEqual([1]);
    expect(store.listOutbox()).toHaveLength(1);
    expect(clock.calls()).toBe(2);
  });

  test("enforces unique outbox intents atomically", () => {
    const home = makeHome();
    const store = open(home, { clock: makeClock().clock });
    store.applyOnce("test", "k1", { n: 1 }, (ctx) => {
      ctx.emit({ type: "test.event", correlationId: "k1" });
      ctx.enqueue({ key: "intent-1", kind: "test.effect", payload: { n: 1 } });
      return { n: 1 };
    });
    expect(store.health()).toMatchObject({ revision: 1, lastSequence: 1 });

    expect(() => store.applyOnce("test", "k2", { n: 2 }, (ctx) => {
      ctx.setMetadata("state", "changed");
      ctx.emit({ type: "test.event", correlationId: "k2" });
      ctx.enqueue({ key: "intent-1", kind: "test.effect", payload: { n: 2 } });
      return { n: 2 };
    })).toThrow(failure("CONFLICT"));
    expect(store.health()).toMatchObject({ revision: 1, lastSequence: 1 });
    expect(store.getMetadata("state")).toBeUndefined();
    expect(store.readReceipt("test", "k2")).toBeUndefined();
    expect(store.readEvents(0, 10).events).toHaveLength(1);
    expect(store.listOutbox()).toHaveLength(1);

    expect(() => store.applyOnce("test", "k3", { n: 3 }, (ctx) => {
      ctx.emit({ type: "test.event", correlationId: "k3" });
      ctx.enqueue({ key: "intent-3", kind: "test.effect", payload: {} });
      ctx.enqueue({ key: "intent-3", kind: "test.effect", payload: {} });
      return { n: 3 };
    })).toThrow(failure("CONFLICT"));
    expect(store.health()).toMatchObject({ revision: 1, lastSequence: 1 });
    expect(store.listOutbox()).toHaveLength(1);
    expect(store.readReceipt("test", "k3")).toBeUndefined();
  });

  test("rejects newer schemas and preserves prior data across failed migrations", () => {
    const home = makeHome();
    const clock = makeClock();
    const initial = open(home, { clock: clock.clock });
    const priorPayload = { expectedRevision: 0, value: "prior" };
    initial.applyOnce("test", "prior", priorPayload, (ctx) => {
      ctx.expectRevision(0);
      ctx.setMetadata("counter", "42");
      ctx.emit({ type: "test.prior", correlationId: "cmd-prior", data: { kept: true } });
      ctx.enqueue({ key: "effect-prior", kind: "test.effect", payload: { kept: true } });
      return { accepted: true };
    });
    initial.close();

    const nextVersion = STORE_SCHEMA_VERSION + 1;
    const failingNext: Migration = {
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
    expect(() => openStore(home.home, {
      clock: clock.clock,
      migrations: [...STORE_MIGRATIONS, failingNext],
    })).toThrow(failure("MIGRATION_FAILED"));

    const stillCurrent = open(home, { clock: clock.clock });
    expect(stillCurrent.health()).toMatchObject({
      schemaVersion: STORE_SCHEMA_VERSION, revision: 1, lastSequence: 1,
    });
    expect(stillCurrent.getMetadata("counter")).toBe("42");
    expect(stillCurrent.readEvents(0, 10).events).toHaveLength(1);
    expect(stillCurrent.listOutbox()).toHaveLength(1);
    expect(stillCurrent.applyOnce("test", "prior", priorPayload, () => {
      throw new Error("replayed transition must not run");
    })).toMatchObject({ replayed: true, result: { accepted: true } });
    stillCurrent.close();

    const hookFailingNext: Migration = {
      version: nextVersion,
      name: "simulated-after-failure",
      up(db) {
        db.exec("CREATE TABLE marker (id INTEGER PRIMARY KEY)");
      },
    };
    expect(() => openStore(home.home, {
      clock: clock.clock,
      migrations: [...STORE_MIGRATIONS, hookFailingNext],
      faults: {
        migration: (info) => {
          if (info.version === nextVersion && info.stage === "after") {
            throw new Error("hook failure");
          }
        },
      },
    })).toThrow(failure("MIGRATION_FAILED"));
    const stillCurrentAfterHook = open(home, { clock: clock.clock });
    expect(stillCurrentAfterHook.health().schemaVersion).toBe(STORE_SCHEMA_VERSION);
    expect(stillCurrentAfterHook.getMetadata("counter")).toBe("42");
    stillCurrentAfterHook.close();

    const workingNext: Migration = {
      version: nextVersion,
      name: "add-marker",
      up(db) {
        db.exec("CREATE TABLE marker (id INTEGER PRIMARY KEY)");
      },
    };
    const upgraded = open(home, {
      clock: clock.clock,
      migrations: [...STORE_MIGRATIONS, workingNext],
    });
    expect(upgraded.health()).toMatchObject({
      schemaVersion: nextVersion, revision: 1, lastSequence: 1,
    });
    expect(upgraded.getMetadata("counter")).toBe("42");
    expect(upgraded.readEvents(0, 10).events).toHaveLength(1);
    expect(upgraded.listOutbox()).toHaveLength(1);
    upgraded.close();

    expect(() => openStore(home.home, { clock: clock.clock })).toThrow(failure("SCHEMA_NEWER"));
    const upgradedAgain = open(home, {
      clock: clock.clock,
      migrations: [...STORE_MIGRATIONS, workingNext],
    });
    expect(upgradedAgain.health()).toMatchObject({
      schemaVersion: nextVersion, revision: 1, lastSequence: 1,
    });
    expect(upgradedAgain.getMetadata("counter")).toBe("42");
    expect(upgradedAgain.readEvents(0, 10).events).toHaveLength(1);
    expect(upgradedAgain.listOutbox()).toHaveLength(1);
    expect(upgradedAgain.applyOnce("test", "prior", priorPayload, () => {
      throw new Error("replayed transition must not run");
    })).toMatchObject({ replayed: true });
  });

  test("a failed initial migration rolls back cleanly and remains openable", () => {
    const home = makeHome();
    const clock = makeClock();
    const failingV1: Migration = {
      version: 1,
      name: "failing-initial",
      up(db) {
        db.exec("CREATE TABLE partial (id INTEGER PRIMARY KEY)");
        throw new Error("broken first migration");
      },
    };
    expect(() => openStore(home.home, { clock: clock.clock, migrations: [failingV1] }))
      .toThrow(failure("MIGRATION_FAILED"));
    const store = open(home, { clock: clock.clock });
    expect(store.health()).toMatchObject({ schemaVersion: STORE_SCHEMA_VERSION, revision: 0, lastSequence: 0 });
  });

  test("bounds event reads and detects retention and cursor gaps", () => {
    const home = makeHome();
    const clock = makeClock();
    const store = open(home, { clock: clock.clock });
    for (let index = 1; index <= 3; index += 1) {
      store.applyOnce("test", `k${index}`, { index }, (ctx) => {
        ctx.emit({ type: "test.event", correlationId: `cmd-${index}`, data: { index } });
        ctx.enqueue({ key: `intent-${index}`, kind: "test.effect", payload: { index } });
        return { index };
      });
    }
    expect(store.health()).toMatchObject({ revision: 3, lastSequence: 3 });

    const firstPage = store.readEvents(0, 2);
    expect(firstPage.events.map((event) => event.sequence)).toEqual([1, 2]);
    expect(firstPage).toMatchObject({
      nextCursor: 2, hasMore: true, firstSequence: 1, lastSequence: 3,
    });
    const secondPage = store.readEvents(firstPage.nextCursor, 2);
    expect(secondPage.events.map((event) => event.sequence)).toEqual([3]);
    expect(secondPage).toMatchObject({
      nextCursor: 3, hasMore: false, firstSequence: 1, lastSequence: 3,
    });
    expect(store.readEvents(3, 2)).toMatchObject({
      events: [], nextCursor: 3, hasMore: false, firstSequence: 1, lastSequence: 3,
    });
    expect(store.readEvents(0, MAX_READ_LIMIT).events).toHaveLength(3);

    for (const [after, limit] of [
      [-1, 10], [1.5, 10], [Number.NaN, 10], [Number.MAX_SAFE_INTEGER + 1, 10],
      [0, 0], [0, -1], [0, 1.5], [0, Number.NaN], [0, MAX_READ_LIMIT + 1], [0, Number.POSITIVE_INFINITY],
    ]) {
      expect(() => store.readEvents(after, limit)).toThrow(failure("INVALID_INPUT"));
    }
    expect(() => store.readEvents(4, 10))
      .toThrow(failure("GAP", { firstSequence: 1, lastSequence: 3 }));
    expect(() => store.listOutbox(0)).toThrow(failure("INVALID_INPUT"));
    expect(() => store.listOutbox(MAX_READ_LIMIT + 1)).toThrow(failure("INVALID_INPUT"));

    store.close();
    const fixture = new DatabaseSync(home.dbPath);
    try {
      fixture.exec("DELETE FROM events WHERE sequence = 1");
    } finally {
      fixture.close();
    }
    const reopened = open(home, { clock: clock.clock });
    expect(() => reopened.readEvents(0, 10))
      .toThrow(failure("GAP", { firstSequence: 2, lastSequence: 3 }));
    const retained = reopened.readEvents(1, 10);
    expect(retained.events.map((event) => event.sequence)).toEqual([2, 3]);
    expect(retained).toMatchObject({ nextCursor: 3, hasMore: false, firstSequence: 2, lastSequence: 3 });
    expect(() => reopened.readEvents(4, 10))
      .toThrow(failure("GAP", { firstSequence: 2, lastSequence: 3 }));
  });

  test("validates inputs, transition lifecycle, metadata reservations and closed stores", () => {
    const home = makeHome();
    let clockCalls = 0;
    const store = open(home, {
      clock: () => {
        clockCalls += 1;
        return new Date(Date.UTC(2026, 0, 1));
      },
    });
    expect(() => openStore("relative", { clock: makeClock().clock }))
      .toThrow(failure("INVALID_INPUT"));
    expect(() => openStore(join(home.root, "missing"), { clock: makeClock().clock }))
      .toThrow(failure("INVALID_INPUT"));
    expect(() => openStore(home.home, {} as OpenStoreOptions))
      .toThrow(failure("INVALID_INPUT"));
    expect(() => openStore(home.home, {
      clock: makeClock().clock,
      faults: { unknown: () => undefined } as never,
    })).toThrow(failure("INVALID_INPUT"));
    expect(() => openStore(home.home, {
      clock: makeClock().clock,
      migrations: [],
    })).toThrow(failure("INVALID_INPUT"));
    expect(() => openStore(home.home, {
      clock: makeClock().clock,
      migrations: [{ version: 2, name: "skipped", up: () => undefined }],
    })).toThrow(failure("INVALID_INPUT"));

    for (const [scope, key] of [["", "k"], ["bad scope", "k"], ["test", ""], ["test", "bad/key"]]) {
      expect(() => store.applyOnce(scope!, key!, {}, () => ({})), `${scope}/${key}`)
        .toThrow(failure("INVALID_INPUT"));
    }
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const payload of [
      undefined, () => undefined, Number.NaN, Number.POSITIVE_INFINITY, 1n, new Date(),
      new Map(), [1, , 2], circular, { nested: undefined },
    ]) {
      expect(() => store.applyOnce("test", "bad-payload", payload, () => ({ ok: true })))
        .toThrow(failure("INVALID_INPUT"));
    }
    expect(() => store.applyOnce("test", "bad-result-undefined", {}, () => undefined))
      .toThrow(failure("INVALID_INPUT"));
    expect(() => store.applyOnce("test", "bad-result-async", {}, () => Promise.resolve({ ok: true }) as never))
      .toThrow(failure("INVALID_INPUT"));
    expect(() => store.applyOnce("test", "bad-result-bigint", {}, () => 1n))
      .toThrow(failure("INVALID_INPUT"));
    expect(() => store.applyOnce("test", "huge", { value: "x".repeat(1024 * 1024) }, () => ({ ok: true })))
      .toThrow(failure("INVALID_INPUT"));
    expect(() => store.applyOnce("test", "bad-event", {}, (ctx) => {
      ctx.emit({ type: "bad type", correlationId: "cmd-1" });
      return {};
    })).toThrow(failure("INVALID_INPUT"));
    expect(() => store.applyOnce("test", "bad-intent", {}, (ctx) => {
      ctx.enqueue({ key: "intent-1", kind: "test.effect", payload: undefined as never });
      return {};
    })).toThrow(failure("INVALID_INPUT"));
    expect(() => store.applyOnce("test", "reserved-get", {}, (ctx) => ctx.getMetadata("revision")))
      .toThrow(failure("INVALID_INPUT"));
    expect(() => store.applyOnce("test", "reserved-set", {}, (ctx) => {
      ctx.setMetadata("last_sequence", "99");
      return {};
    })).toThrow(failure("INVALID_INPUT"));
    expect(() => store.getMetadata("revision")).toThrow(failure("INVALID_INPUT"));
    expect(() => store.getMetadata("bad key")).toThrow(failure("INVALID_INPUT"));
    expect(() => store.applyOnce("test", "outer", {}, () =>
      store.applyOnce("test", "inner", {}, () => ({ ok: true })))).toThrow(failure("INVALID_INPUT"));

    const linked = makeHome();
    writeFileSync(join(linked.root, "target"), "");
    symlinkSync(join(linked.root, "target"), linked.dbPath);
    expect(() => openStore(linked.home, { clock: makeClock().clock }))
      .toThrow(failure("INVALID_INPUT"));

    expect(store.health()).toMatchObject({ revision: 0, lastSequence: 0 });
    expect(store.readEvents(0, 10).events).toEqual([]);
    expect(store.listOutbox()).toEqual([]);
    expect(clockCalls).toBe(0);

    let leaked: TransitionContext | undefined;
    const applied = store.applyOnce("test", "leak", {}, (ctx) => {
      leaked = ctx;
      ctx.setMetadata("kept", "yes");
      return { ok: true };
    });
    expect(applied).toMatchObject({ revision: 1, replayed: false });
    expect(() => leaked!.setMetadata("kept", "no")).toThrow(failure("INVALID_INPUT"));
    expect(store.getMetadata("kept")).toBe("yes");
    expect(clockCalls).toBe(1);

    store.close();
    for (const operation of [
      () => store.health(),
      () => store.applyOnce("test", "closed", {}, () => ({})),
      () => store.readEvents(0, 10),
      () => store.readReceipt("test", "leak"),
      () => store.listOutbox(),
      () => store.getMetadata("kept"),
    ]) {
      expect(operation).toThrow(failure("STORE_CLOSED"));
    }
    expect(() => store.close()).not.toThrow();
  });

  test("R2: receipts store only hashed keys and payload hashes, never raw payloads", () => {
    const home = makeHome();
    const store = open(home, { clock: makeClock().clock });
    const opaqueKey = "OpaqueReceiptKey918273645";
    const yamlCanary = "sk-yamlCommentCanary1234567890";
    const payload = {
      method: "loop.start",
      params: {
        projectPath: "/tmp/project",
        source: { content: `goal: x\n# ${yamlCanary}\n`, kind: "yaml" },
      },
    };
    let transitions = 0;
    const applied = store.applyOnce("loop.mutation", opaqueKey, payload, (ctx) => {
      transitions += 1;
      ctx.emit({ type: "test.receipt", correlationId: "cmd-safe" });
      return { ok: true };
    });
    expect(applied).toMatchObject({ key: opaqueKey, replayed: false, result: { ok: true } });
    expect(applied.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    const replay = store.applyOnce("loop.mutation", opaqueKey, payload, () => {
      throw new Error("replayed transition must not run");
    });
    expect(replay).toMatchObject({ key: opaqueKey, replayed: true, result: { ok: true } });
    expect(replay.payloadHash).toBe(applied.payloadHash);
    expect(store.readReceipt("loop.mutation", opaqueKey)).toEqual({
      scope: "loop.mutation",
      key: opaqueKey,
      payloadHash: applied.payloadHash,
      result: { ok: true },
      revision: applied.revision,
      lastSequence: applied.lastSequence,
      createdAt: applied.createdAt,
    });
    expect(() => store.applyOnce(
      "loop.mutation",
      opaqueKey,
      { ...payload, extra: 1 },
      () => { throw new Error("conflicting transition must not run"); },
    )).toThrow(failure("CONFLICT"));
    expect(transitions).toBe(1);

    const raw = new DatabaseSync(home.dbPath);
    try {
      const rows = raw.prepare(
        "SELECT key, payload_hash, payload_json FROM receipts WHERE scope = ?",
      ).all("loop.mutation") as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(String(row.key)).toMatch(/^h1-[0-9a-f]{64}$/);
      expect(String(row.key).includes(opaqueKey)).toBe(false);
      expect(String(row.payload_hash)).toBe(applied.payloadHash);
      expect(String(row.payload_json).includes(yamlCanary)).toBe(false);
      expect(String(row.payload_json).includes("goal: x")).toBe(false);
    } finally {
      raw.close();
    }
    for (const file of [home.dbPath, `${home.dbPath}-wal`]) {
      if (!existsSync(file)) continue;
      const bytes = readFileSync(file);
      expect(bytes.includes(Buffer.from(opaqueKey, "utf8"))).toBe(false);
      expect(bytes.includes(Buffer.from(yamlCanary, "utf8"))).toBe(false);
    }
    store.close();
  });

  test("R2: legacy raw receipts replay exactly, conflict on different payloads, and remain stored", () => {
    const home = makeHome();
    const clock = makeClock();
    const seed = open(home, { clock: clock.clock });
    seed.applyOnce("test", "seed", { n: 0 }, () => ({ seeded: true }));
    seed.close();

    // Simulate a receipt written by the previous version: raw caller key
    // and raw canonical payload (including a YAML comment) in payload_json.
    const legacyKey = "LegacyOpaqueReceiptKey564738";
    const legacyCanary = "sk-legacyCommentCanary1234567890";
    const content = `goal: legacy\n# ${legacyCanary}\n`;
    const payload = { content, method: "loop.start" };
    const canonical = JSON.stringify({ content, method: "loop.start" });
    const payloadHash = createHash("sha256").update(canonical, "utf8").digest("hex");
    const legacyResult = { loopId: "legacy-loop", ok: true };
    const fixture = new DatabaseSync(home.dbPath);
    try {
      fixture.prepare(`
        INSERT INTO receipts (
          scope, key, payload_hash, payload_json, result_json, revision, last_sequence, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        "loop.mutation",
        legacyKey,
        payloadHash,
        canonical,
        JSON.stringify(legacyResult),
        1,
        0,
        "2026-01-01T00:00:00.000Z",
      );
    } finally {
      fixture.close();
    }

    const store = open(home, { clock: clock.clock });
    let transitions = 0;
    const replay = store.applyOnce("loop.mutation", legacyKey, payload, () => {
      transitions += 1;
      throw new Error("replayed transition must not run");
    });
    expect(replay).toMatchObject({
      key: legacyKey,
      payloadHash,
      replayed: true,
      result: legacyResult,
      revision: 1,
    });
    expect(store.readReceipt("loop.mutation", legacyKey)).toMatchObject({
      key: legacyKey,
      payloadHash,
      result: legacyResult,
    });
    expect(() => store.applyOnce(
      "loop.mutation",
      legacyKey,
      { ...payload, content: `${content}x` },
      () => { transitions += 1; throw new Error("conflicting transition must not run"); },
    )).toThrow(failure("CONFLICT"));
    expect(transitions).toBe(0);
    expect(store.health()).toMatchObject({ revision: 1, lastSequence: 0 });
    store.close();

    // The legacy row is neither rewritten nor discarded: its historical
    // exposure remains in stored bytes until an operator remediates it.
    const verify = new DatabaseSync(home.dbPath);
    try {
      const row = verify.prepare(
        "SELECT key, payload_json FROM receipts WHERE scope = ?",
      ).get("loop.mutation") as Record<string, unknown>;
      expect(String(row.key)).toBe(legacyKey);
      expect(String(row.payload_json).includes(legacyCanary)).toBe(true);
    } finally {
      verify.close();
    }
    expect(readFileSync(home.dbPath).includes(Buffer.from(legacyKey, "utf8"))).toBe(true);
  });
});
