import { existsSync, lstatSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  STORE_MIGRATIONS, STORE_SCHEMA_VERSION, StoreError, openStore, startDaemon,
  type DaemonHandle, type Migration, type Store,
} from "@looper/daemon";
import { afterEach, describe, expect, test } from "vitest";
import { createGate } from "../support/barriers.js";
import { createTestHome, type TestHome } from "../support/home.js";
import {
  createDaemonHarness, type DaemonHarness, type DaemonHome,
} from "../support/daemon.js";
import { RawClient } from "../support/raw-client.js";
import {
  spawnStorageFixture, type StorageFixture,
} from "../support/simulation.js";

const harnesses: DaemonHarness[] = [];
const homes: TestHome[] = [];
const stores: Store[] = [];
const clients: RawClient[] = [];
const fixtures: StorageFixture[] = [];
const servers: net.Server[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  for (const server of servers.splice(0)) {
    if (!server.listening) continue;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const fixture of fixtures.splice(0)) {
    try {
      await fixture.dispose();
    } catch {
      // Keep tearing down after a failed assertion.
    }
  }
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // The store may already be closed by the scenario.
    }
  }
  for (const home of homes.splice(0)) home.dispose();
  for (const harness of harnesses.splice(0)) await harness.cleanup();
});

function makeTestHome(prefix: string): TestHome {
  const home = createTestHome(prefix);
  homes.push(home);
  return home;
}

function makeHarness(): DaemonHarness {
  const harness = createDaemonHarness();
  harnesses.push(harness);
  return harness;
}

function deterministicClock(): () => Date {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 0, 1) + tick++ * 1000);
}

function seedPriorStore(home: Pick<TestHome, "home">): void {
  const store = openStore(home.home, { clock: () => new Date(0) });
  try {
    store.applyOnce("chaos", "prior", { expectedRevision: 0 }, (context) => {
      context.expectRevision(0);
      context.setMetadata("counter", "1");
      context.emit({
        type: "test.prior",
        correlationId: "prior",
        data: { kept: true },
      });
      context.enqueue({
        key: "effect:prior",
        kind: "test.effect",
        payload: { kept: true },
      });
      return { kept: true };
    });
  } finally {
    store.close();
  }
}

function seedDaemonEvents(home: DaemonHome, count: number): void {
  const store = openStore(home.home, { clock: deterministicClock() });
  try {
    store.applyOnce("test", "seed", { count }, (context) => {
      for (let index = 1; index <= count; index += 1) {
        context.emit({
          type: "test.event",
          correlationId: `cmd-${index}`,
          data: { index },
        });
      }
      return { ok: true };
    });
  } finally {
    store.close();
  }
}

async function connect(socketPath: string): Promise<RawClient> {
  const client = await RawClient.connect(socketPath);
  clients.push(client);
  return client;
}

function findErrorLine(lines: readonly string[]): { code?: string } | undefined {
  for (const line of lines) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (
        typeof parsed === "object" && parsed !== null &&
        (parsed as { event?: unknown }).event === "daemon.error"
      ) {
        return parsed as { code?: string };
      }
    } catch {
      // Non-JSON diagnostics are left in the captured stream.
    }
  }
  return undefined;
}

async function rawReplacementServer(socketPath: string): Promise<{
  readonly server: net.Server;
  readonly ino: number;
}> {
  unlinkSync(socketPath);
  const server = net.createServer((socket) => {
    socket.on("error", () => undefined);
    socket.end("replacement\n");
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ path: socketPath }, () => resolve());
  });
  return { server, ino: lstatSync(socketPath).ino };
}

function receiveOnce(socketPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let data = "";
    socket.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf8");
    });
    socket.on("error", reject);
    socket.on("end", () => resolve(data));
  });
}

describe("fault recovery at real process and storage boundaries", () => {
  test("F01: explicit test gate holds recovery without sleeps", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    const gate = createGate();
    const pending = startDaemon(home.config, {
      recoveryBarrier: () => gate.enter(),
    });
    let handle: DaemonHandle | undefined;
    try {
      await gate.entered;
      const client = await connect(home.socketPath);
      await client.helloResult(home.config.installation);
      expect(await client.statusResult()).toMatchObject({
        recoveryStage: "starting",
        ready: false,
      });
      gate.release();
      handle = await pending;
      expect(await client.statusResult()).toMatchObject({
        recoveryStage: "ready",
        ready: true,
      });
    } finally {
      gate.release();
      if (handle !== undefined) {
        await handle.close().catch(() => undefined);
      } else {
        try {
          const late = await pending;
          await late.close();
        } catch {
          // Startup may already have failed or been released.
        }
      }
    }
    expect(existsSync(home.socketPath)).toBe(false);
  });

  test("F01: killed owner releases ownership and live replacement endpoints survive", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    seedDaemonEvents(home, 1);

    const owner = harness.spawn(home);
    await owner.ready;
    const original = lstatSync(home.socketPath);
    expect(original.isSocket()).toBe(true);

    const contender = harness.spawn(home);
    expect(await contender.exited).toEqual({ code: 3, signal: null });
    expect(findErrorLine(contender.stderrLines)).toMatchObject({ code: "OWNER_BUSY" });
    const afterContender = lstatSync(home.socketPath);
    expect(afterContender.dev).toBe(original.dev);
    expect(afterContender.ino).toBe(original.ino);
    const firstClient = await connect(home.socketPath);
    await firstClient.helloResult(home.config.installation);
    expect((await firstClient.statusResult()).ready).toBe(true);

    const death = await owner.kill();
    expect(death).toEqual({ code: null, signal: "SIGKILL" });
    expect(lstatSync(home.socketPath).isSocket()).toBe(true);
    expect(existsSync(home.ownerLockPath)).toBe(true);

    const replacement = harness.spawn(home);
    await replacement.ready;
    const recovered = lstatSync(home.socketPath);
    expect(recovered.isSocket()).toBe(true);
    expect(recovered.ino === original.ino && recovered.dev === original.dev).toBe(false);
    const afterKill = await connect(home.socketPath);
    await afterKill.helloResult(home.config.installation);
    expect(await afterKill.statusResult()).toMatchObject({
      ready: true, revision: 1, lastSequence: 1, schemaVersion: STORE_SCHEMA_VERSION,
    });

    const { server, ino } = await rawReplacementServer(home.socketPath);
    const stopped = await replacement.stop("SIGTERM");
    expect(stopped).toEqual({ code: 0, signal: null });
    const remaining = lstatSync(home.socketPath, { throwIfNoEntry: false });
    expect(remaining).toBeDefined();
    expect(remaining!.isSocket()).toBe(true);
    expect(remaining!.ino).toBe(ino);
    expect(await receiveOnce(home.socketPath)).toBe("replacement\n");
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("F02: killed storage fixture replays committed mutation once and rejects conflict", async () => {
    const home = makeTestHome("looper-f2-");
    seedPriorStore(home);

    const fixture = spawnStorageFixture(home, {
      mode: "commit-after",
      scope: "chaos",
      key: "cmd-1",
      expectedRevision: 1,
    });
    fixtures.push(fixture);
    const barrier = await fixture.barrier;
    expect(barrier).toEqual({
      stage: "afterCommit",
      scope: "chaos",
      key: "cmd-1",
      revision: 2,
      lastSequence: 2,
      events: 1,
      intents: 1,
    });
    const exit = await fixture.kill();
    expect(exit).toEqual({ code: null, signal: "SIGKILL" });
    expect(fixture.stderr()).toBe("");

    const store = openStore(home.home, { clock: () => new Date(0) });
    stores.push(store);
    expect(store.health()).toMatchObject({
      schemaVersion: STORE_SCHEMA_VERSION,
      revision: 2,
      lastSequence: 2,
    });
    expect(store.getMetadata("counter")).toBe("2");
    expect(store.readReceipt("chaos", "prior")).toMatchObject({
      result: { kept: true }, revision: 1, lastSequence: 1,
    });
    const committed = store.readReceipt("chaos", "cmd-1");
    expect(committed).toMatchObject({
      result: { key: "cmd-1", count: 2 },
      revision: 2,
      lastSequence: 2,
      createdAt: "1970-01-01T00:00:00.000Z",
    });
    expect(store.readEvents(0, 10).events.map((event) => event.sequence)).toEqual([1, 2]);
    expect(store.readEvents(0, 10).events.map((event) => event.type)).toEqual([
      "test.prior", "test.fixture.committed",
    ]);
    expect(store.listOutbox().map((intent) => intent.key)).toEqual([
      "effect:prior", "effect:cmd-1",
    ]);

    const replay = store.applyOnce("chaos", "cmd-1", { expectedRevision: 1 }, () => {
      throw new Error("replayed transition must not run");
    });
    expect(replay).toMatchObject({
      replayed: true,
      revision: 2,
      result: { key: "cmd-1", count: 2 },
    });
    expect(Number.isNaN(Date.parse(replay.createdAt))).toBe(false);
    expect(() => store.applyOnce("chaos", "cmd-1", { expectedRevision: 99 }, () => {
      throw new Error("conflicting transition must not run");
    })).toThrow(expect.objectContaining({ name: "StoreError", code: "CONFLICT" }));
    expect(store.health()).toMatchObject({ revision: 2, lastSequence: 2 });
    expect(store.readEvents(0, 10).events).toHaveLength(2);
    expect(store.listOutbox()).toHaveLength(2);

    const beforeHome = makeTestHome("looper-f2-before-");
    seedPriorStore(beforeHome);
    const beforeFixture = spawnStorageFixture(beforeHome, {
      mode: "commit-before",
      scope: "chaos",
      key: "cmd-1",
      expectedRevision: 1,
    });
    fixtures.push(beforeFixture);
    expect(await beforeFixture.barrier).toEqual({
      stage: "beforeCommit",
      scope: "chaos",
      key: "cmd-1",
      revision: 2,
      lastSequence: 2,
      events: 1,
      intents: 1,
    });
    expect(await beforeFixture.kill()).toEqual({ code: null, signal: "SIGKILL" });
    const beforeStore = openStore(beforeHome.home, { clock: () => new Date(0) });
    stores.push(beforeStore);
    expect(beforeStore.health()).toMatchObject({ revision: 1, lastSequence: 1 });
    expect(beforeStore.getMetadata("counter")).toBe("1");
    expect(beforeStore.readReceipt("chaos", "cmd-1")).toBeUndefined();
    expect(beforeStore.readEvents(0, 10).events.map((event) => event.type))
      .toEqual(["test.prior"]);
    expect(beforeStore.listOutbox().map((intent) => intent.key)).toEqual(["effect:prior"]);
    const fresh = beforeStore.applyOnce("chaos", "cmd-1", { expectedRevision: 1 }, (context) => {
      context.expectRevision(1);
      context.setMetadata("counter", "2");
      context.emit({ type: "test.fixture.committed", correlationId: "cmd-1" });
      context.enqueue({
        key: "effect:cmd-1", kind: "test.effect", payload: { key: "cmd-1" },
      });
      return { key: "cmd-1", count: 2 };
    });
    expect(fresh).toMatchObject({
      replayed: false, revision: 2, result: { key: "cmd-1", count: 2 },
    });
    expect(beforeStore.applyOnce("chaos", "cmd-1", { expectedRevision: 1 }, () => {
      throw new Error("replayed transition must not run");
    })).toMatchObject({ replayed: true, revision: 2 });
  });

  test("F03: interrupted migration, failed transaction and full disk preserve prior records", async () => {
    const home = makeTestHome("looper-f3-");
    seedPriorStore(home);

    const fixture = spawnStorageFixture(home, {
      mode: "migration-after",
      scope: "chaos",
      key: "unused",
      expectedRevision: 0,
    });
    fixtures.push(fixture);
    expect(await fixture.barrier).toEqual({
      stage: "migration-after",
      version: STORE_SCHEMA_VERSION + 1,
      name: "chaos-marker",
    });
    expect(await fixture.kill()).toEqual({ code: null, signal: "SIGKILL" });
    expect(fixture.stderr()).toBe("");

    let store = openStore(home.home, { clock: () => new Date(0) });
    stores.push(store);
    expect(store.health()).toMatchObject({
      schemaVersion: STORE_SCHEMA_VERSION, revision: 1, lastSequence: 1,
    });
    expect(store.getMetadata("counter")).toBe("1");
    expect(store.readReceipt("chaos", "prior")).toMatchObject({ result: { kept: true } });
    expect(store.readEvents(0, 10).events.map((event) => event.type)).toEqual(["test.prior"]);
    expect(store.listOutbox().map((intent) => intent.key)).toEqual(["effect:prior"]);
    store.close();

    const raw = new DatabaseSync(home.dbPath);
    try {
      expect(raw.prepare("PRAGMA user_version").get()?.user_version)
        .toBe(STORE_SCHEMA_VERSION);
      const marker = raw.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chaos_marker'",
      ).get();
      expect(marker).toBeUndefined();
      expect(Number(raw.prepare("SELECT COUNT(*) AS count FROM receipts").get()?.count)).toBe(1);
    } finally {
      raw.close();
    }

    store = openStore(home.home, {
      clock: () => new Date(0),
      faults: {
        beforeCommit: () => {
          throw new Error("simulated disk full");
        },
      },
    });
    stores.push(store);
    expect(() => store!.applyOnce("chaos", "disk-full", { n: 1 }, (context) => {
      context.setMetadata("counter", "2");
      context.emit({ type: "test.disk-full", correlationId: "disk-full" });
      context.enqueue({
        key: "effect:disk-full", kind: "test.effect", payload: {},
      });
      return { ok: true };
    })).toThrow("simulated disk full");
    expect(store.health()).toMatchObject({ revision: 1, lastSequence: 1 });
    expect(store.getMetadata("counter")).toBe("1");
    expect(store.readReceipt("chaos", "disk-full")).toBeUndefined();
    expect(store.readEvents(0, 10).events.map((event) => event.type)).toEqual(["test.prior"]);
    expect(store.listOutbox().map((intent) => intent.key)).toEqual(["effect:prior"]);
    expect(() => store!.applyOnce("chaos", "aborted", { n: 2 }, (context) => {
      context.setMetadata("counter", "bad");
      context.emit({ type: "test.aborted", correlationId: "aborted" });
      context.enqueue({
        key: "effect:aborted", kind: "test.effect", payload: {},
      });
      throw new Error("aborted transition");
    })).toThrow("aborted transition");
    expect(store.health()).toMatchObject({ revision: 1, lastSequence: 1 });
    expect(store.getMetadata("counter")).toBe("1");
    expect(store.readReceipt("chaos", "aborted")).toBeUndefined();
    expect(store.readEvents(0, 10).events).toHaveLength(1);
    expect(store.listOutbox()).toHaveLength(1);
    store.close();

    const nextVersion = STORE_SCHEMA_VERSION + 1;
    const failingV2: Migration = {
      version: nextVersion,
      name: "failing-chaos-upgrade",
      up(db) {
        db.exec(`
          CREATE TABLE chaos_partial (id INTEGER PRIMARY KEY);
          DELETE FROM receipts;
          DELETE FROM events;
          DELETE FROM outbox;
          DELETE FROM metadata WHERE key = 'counter';
        `);
        throw new Error("failed migration");
      },
    };
    let migrationError: unknown;
    try {
      openStore(home.home, {
        clock: () => new Date(0),
        migrations: [...STORE_MIGRATIONS, failingV2],
      });
    } catch (error) {
      migrationError = error;
    }
    expect(migrationError).toBeInstanceOf(StoreError);
    expect(migrationError).toMatchObject({ code: "MIGRATION_FAILED" });

    store = openStore(home.home, { clock: () => new Date(0) });
    stores.push(store);
    expect(store.health()).toMatchObject({
      schemaVersion: STORE_SCHEMA_VERSION, revision: 1, lastSequence: 1,
    });
    expect(store.getMetadata("counter")).toBe("1");
    expect(store.readReceipt("chaos", "prior")).toMatchObject({ result: { kept: true } });
    store.close();

    const workingV2: Migration = {
      version: nextVersion,
      name: "add-chaos-marker",
      up(db) {
        db.exec("CREATE TABLE chaos_marker (id INTEGER PRIMARY KEY) STRICT");
      },
    };
    store = openStore(home.home, {
      clock: () => new Date(0),
      migrations: [...STORE_MIGRATIONS, workingV2],
    });
    stores.push(store);
    expect(store.health()).toMatchObject({
      schemaVersion: nextVersion, revision: 1, lastSequence: 1,
    });
    expect(store.applyOnce("chaos", "prior", { expectedRevision: 0 }, () => {
      throw new Error("replayed transition must not run");
    })).toMatchObject({ replayed: true, result: { kept: true } });
    store.close();

    let newerError: unknown;
    try {
      openStore(home.home, { clock: () => new Date(0) });
    } catch (error) {
      newerError = error;
    }
    expect(newerError).toBeInstanceOf(StoreError);
    expect(newerError).toMatchObject({ code: "SCHEMA_NEWER" });
    store = openStore(home.home, {
      clock: () => new Date(0),
      migrations: [...STORE_MIGRATIONS, workingV2],
    });
    stores.push(store);
    expect(store.health()).toMatchObject({
      schemaVersion: nextVersion, revision: 1, lastSequence: 1,
    });
    expect(store.getMetadata("counter")).toBe("1");
    expect(store.readEvents(0, 10).events.map((event) => event.type)).toEqual(["test.prior"]);
    expect(store.listOutbox().map((intent) => intent.key)).toEqual(["effect:prior"]);
    store.close();

    const verify = new DatabaseSync(home.dbPath);
    try {
      expect(Number(verify.prepare("SELECT COUNT(*) AS count FROM receipts").get()?.count)).toBe(1);
      expect(Number(verify.prepare("SELECT COUNT(*) AS count FROM events").get()?.count)).toBe(1);
      expect(Number(verify.prepare("SELECT COUNT(*) AS count FROM outbox").get()?.count)).toBe(1);
    } finally {
      verify.close();
    }
  });

  test("F04: malformed, oversized and incompatible frames leave real daemon state intact", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    seedDaemonEvents(home, 2);
    writeFileSync(
      join(home.home, "config.yaml"),
      "transport:\n  max_frame_bytes: 1024\n  max_queue_bytes: 4096\n",
      { mode: 0o600 },
    );

    const daemon = harness.spawn(home);
    await daemon.ready;
    const healthy = await connect(home.socketPath);
    await healthy.helloResult(home.config.installation);
    const baseline = await healthy.statusResult();
    expect(baseline).toMatchObject({ ready: true, revision: 1, lastSequence: 2 });

    const malformed = await connect(home.socketPath);
    await malformed.writeRaw('{"v":1,"secret":"canary"\n');
    await malformed.waitForClose();
    expect(malformed.closed).toBe(true);

    const oversized = await connect(home.socketPath);
    await oversized.writeRaw("x".repeat(2048));
    await oversized.waitForClose();
    expect(oversized.closed).toBe(true);

    const incompatible = await connect(home.socketPath);
    await incompatible.writeRaw(
      '{"v":2,"id":"v2-1","kind":"command","method":"daemon.status","params":{}}\n',
    );
    const rejected = await incompatible.readFrame();
    expect(rejected).toMatchObject({
      v: 1, id: "v2-1", kind: "error",
      error: { code: "INCOMPATIBLE", retryable: false },
    });
    await incompatible.waitForClose();

    const major = await connect(home.socketPath);
    await major.writeRaw(`${JSON.stringify({
      v: 1,
      id: "major-2",
      kind: "command",
      method: "hello",
      params: {
        majors: [2],
        client: "test",
        installation: home.config.installation,
      },
    })}\n`);
    expect(await major.readFrame()).toMatchObject({
      v: 1, id: "major-2", kind: "error",
      error: { code: "INCOMPATIBLE", retryable: false },
    });
    await major.waitForClose();

    const identity = await connect(home.socketPath);
    const mismatch = await identity.hello({
      ...home.config.installation,
      instance: "stable",
    });
    expect(mismatch).toMatchObject({
      kind: "error", error: { code: "INCOMPATIBLE" },
    });
    await identity.waitForClose();

    expect(await healthy.statusResult()).toEqual(baseline);
    expect((await healthy.subscribe(0)).kind).toBe("result");
    expect((await healthy.nextEvent()).sequence).toBe(1);
    expect((await healthy.nextEvent()).sequence).toBe(2);

    const stopped = await daemon.stop("SIGTERM");
    expect(stopped).toEqual({ code: 0, signal: null });
    expect(daemon.stderrLines.join("\n")).not.toContain("canary");

    const store = openStore(home.home, { clock: () => new Date(0) });
    stores.push(store);
    expect(store.health()).toMatchObject({
      schemaVersion: STORE_SCHEMA_VERSION, revision: 1, lastSequence: 2,
    });
    expect(store.readEvents(0, 10).events.map((event) => event.sequence)).toEqual([1, 2]);
    expect(store.readEvents(0, 10).events.map((event) => event.type))
      .toEqual(["test.event", "test.event"]);
    expect(store.listOutbox()).toEqual([]);
  });
});
