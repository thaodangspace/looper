import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ClientError, createClient,
} from "@looper/client";
import {
  DAEMON_VERSION, DaemonError, openStore, resolveConfig, startDaemon, STORE_SCHEMA_VERSION,
  type DaemonHandle,
} from "@looper/daemon";
import {
  encodeFrame, FrameReader, HELLO_CAPABILITIES, type ClientFrame, type EventFrame,
} from "@looper/protocol";
import { afterEach, describe, expect, test } from "vitest";
import {
  createDaemonHarness, type DaemonHarness, type DaemonHome,
} from "../support/daemon.js";
import { RawClient, type RawResponse } from "../support/raw-client.js";

const harnesses: DaemonHarness[] = [];
const handles: DaemonHandle[] = [];
const clients: RawClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  for (const handle of handles.splice(0)) {
    try {
      await handle.close();
    } catch {
      // Best-effort teardown for a failed assertion.
    }
  }
  for (const harness of harnesses.splice(0)) await harness.cleanup();
});

function makeHarness(): DaemonHarness {
  const harness = createDaemonHarness();
  harnesses.push(harness);
  return harness;
}

function trackHandle(handle: DaemonHandle): DaemonHandle {
  handles.push(handle);
  return handle;
}

async function connect(socketPath: string): Promise<RawClient> {
  const client = await RawClient.connect(socketPath);
  clients.push(client);
  return client;
}

function deferred(): { readonly promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function deterministicClock(start = Date.UTC(2026, 0, 1)): () => Date {
  let tick = 0;
  return () => new Date(start + tick++ * 1000);
}

function seedEvents(
  home: DaemonHome,
  count: number,
  options: { readonly type?: string; readonly prefix?: string } = {},
): void {
  const type = options.type ?? "test.event";
  const prefix = options.prefix ?? "cmd";
  const store = openStore(home.home, { clock: deterministicClock() });
  try {
    for (let offset = 0; offset < count; offset += 64) {
      const batch = Math.min(64, count - offset);
      const start = offset;
      store.applyOnce("test", `seed-${prefix}-${start}`, { start, batch }, (context) => {
        for (let index = 0; index < batch; index += 1) {
          const sequence = start + index + 1;
          context.emit({
            type,
            correlationId: `${prefix}-${sequence}`,
            ...(sequence % 2 === 1 ? { causationId: `${prefix}-scope` } : {}),
            data: { internal: sequence, secret: `canary-${sequence}` },
          });
        }
        return { ok: true };
      });
    }
  } finally {
    store.close();
  }
}

function deleteEvent(home: DaemonHome, sequence: number): void {
  const db = new DatabaseSync(home.dbPath);
  try {
    db.prepare("DELETE FROM events WHERE sequence = ?").run(sequence);
  } finally {
    db.close();
  }
}

function setSchemaVersion(home: DaemonHome, version: number): void {
  const db = new DatabaseSync(home.dbPath);
  try {
    db.exec(`PRAGMA user_version = ${version}`);
  } finally {
    db.close();
  }
}

function findErrorLine(lines: readonly string[]): { code?: string; message?: string } | undefined {
  for (const line of lines) {
    const parsed: unknown = JSON.parse(line);
    if (
      typeof parsed === "object" && parsed !== null &&
      (parsed as { event?: unknown }).event === "daemon.error"
    ) {
      return parsed as { code?: string; message?: string };
    }
  }
  return undefined;
}

function expectErrorResponse(response: RawResponse, code: string): void {
  expect(response.kind).toBe("error");
  if (response.kind === "error") expect(response.error.code).toBe(code);
}

describe("single-owner local daemon", () => {
  test("serves hello, status and durable events over a private v1 socket and restarts", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    seedEvents(home, 3);

    const daemon = harness.spawn(home);
    await daemon.ready;

    const socketStat = lstatSync(home.socketPath);
    expect(socketStat.isSocket()).toBe(true);
    expect(socketStat.mode & 0o777).toBe(0o600);
    expect(lstatSync(home.home).mode & 0o777).toBe(0o700);
    expect(lstatSync(home.ownerLockPath).mode & 0o777).toBe(0o600);

    const client = await connect(home.socketPath);
    const hello = await client.helloResult(home.config.installation);
    expect(hello).toEqual({
      major: 1,
      installation: home.config.installation,
      capabilities: ["daemon.status", "events.subscribe"],
    });

    const status = await client.statusResult();
    expect(status).toEqual({
      version: DAEMON_VERSION,
      installation: home.config.installation,
      home: home.home,
      schemaVersion: STORE_SCHEMA_VERSION,
      recoveryStage: "ready",
      ready: true,
      revision: 1,
      lastSequence: 3,
    });

    const subscribed = await client.subscribe(0);
    expect(subscribed).toEqual({
      v: 1,
      id: expect.any(String),
      kind: "result",
      method: "events.subscribe",
      result: { cursor: 0 },
    });
    const events: EventFrame[] = [];
    for (let index = 0; index < 3; index += 1) events.push(await client.nextEvent());
    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3]);
    expect(events.map((event) => event.type)).toEqual(["test.event", "test.event", "test.event"]);
    expect(events.map((event) => event.correlationId)).toEqual(["cmd-1", "cmd-2", "cmd-3"]);
    expect(events[0]!.causationId).toBe("cmd-scope");
    expect(events[1]!.causationId).toBeUndefined();
    expect(events[2]!.causationId).toBe("cmd-scope");
    for (const event of events) {
      expect(event.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(Object.hasOwn(event, "data")).toBe(false);
    }

    client.end();
    await client.waitForClose();
    const reconnected = await connect(home.socketPath);
    await reconnected.helloResult(home.config.installation);
    expect((await reconnected.statusResult()).lastSequence).toBe(3);
    expect((await reconnected.subscribe(0)).kind).toBe("result");
    expect((await reconnected.nextEvent()).sequence).toBe(1);

    // Keep a live client connected while signalling so shutdown drains connections.
    const active = await connect(home.socketPath);
    await active.helloResult(home.config.installation);
    expect((await active.statusResult()).ready).toBe(true);

    const exit = await daemon.stop("SIGTERM");
    expect(exit).toEqual({ code: 0, signal: null });
    await active.waitForClose();
    expect(existsSync(home.socketPath)).toBe(false);
    expect(existsSync(home.dbPath)).toBe(true);

    const restarted = harness.spawn(home);
    await restarted.ready;
    const afterRestart = await connect(home.socketPath);
    await afterRestart.helloResult(home.config.installation);
    expect(await afterRestart.statusResult()).toMatchObject({
      ready: true,
      revision: 1,
      lastSequence: 3,
    });
    const stop = await restarted.stop("SIGTERM");
    expect(stop).toEqual({ code: 0, signal: null });
  });

  test("exposes starting status behind the recovery barrier and becomes ready", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    seedEvents(home, 1);

    const entered = deferred();
    const release = deferred();
    const startPromise = startDaemon(home.config, {
      recoveryBarrier: async () => {
        entered.resolve();
        await release.promise;
      },
    });
    let handle: DaemonHandle | undefined;
    try {
      await entered.promise;
      const client = await connect(home.socketPath);
      await client.helloResult(home.config.installation);

      const starting = await client.statusResult();
      expect(starting).toMatchObject({
        version: DAEMON_VERSION,
        installation: home.config.installation,
        home: home.home,
        schemaVersion: STORE_SCHEMA_VERSION,
        recoveryStage: "starting",
        ready: false,
        revision: 1,
        lastSequence: 1,
      });
      const earlySubscribe = await client.subscribe(0);
      expectErrorResponse(earlySubscribe, "UNAVAILABLE");
      if (earlySubscribe.kind === "error") expect(earlySubscribe.error.retryable).toBe(true);

      release.resolve();
      handle = trackHandle(await startPromise);
      const ready = await client.statusResult();
      expect(ready).toMatchObject({ recoveryStage: "ready", ready: true });
      expect((await client.subscribe(0)).kind).toBe("result");
      expect((await client.nextEvent()).sequence).toBe(1);
      client.end();
      await client.waitForClose();

      await handle.close();
      expect(existsSync(home.socketPath)).toBe(false);
      const restarted = trackHandle(await startDaemon(home.config));
      expect(restarted.status()).toMatchObject({ recoveryStage: "ready", ready: true });
      await restarted.close();
    } finally {
      release.resolve();
      if (handle === undefined) {
        try {
          const late = await startPromise;
          await late.close();
        } catch {
          // A failing assertion may already have aborted startup.
        }
      }
    }
  });

  test("F01: competing starts keep exactly one owner and never remove the live endpoint", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    const owner = harness.spawn(home);
    await owner.ready;
    const before = lstatSync(home.socketPath);

    const contender = harness.spawn(home);
    const contenderExit = await contender.exited;
    expect(contenderExit).toEqual({ code: 3, signal: null });
    expect(await contender.ready.catch(() => undefined)).toBeUndefined();
    expect(findErrorLine(contender.stderrLines)).toMatchObject({ code: "OWNER_BUSY" });
    expect(contender.stderrLines.join("\n")).not.toContain("canary");

    const after = lstatSync(home.socketPath);
    expect(after.dev).toBe(before.dev);
    expect(after.ino).toBe(before.ino);
    const client = await connect(home.socketPath);
    await client.helloResult(home.config.installation);
    expect((await client.statusResult()).ready).toBe(true);

    const racedHome = harness.createHome();
    const first = harness.spawn(racedHome);
    const second = harness.spawn(racedHome);
    const [firstReady, secondReady] = await Promise.allSettled([first.ready, second.ready]);
    expect([firstReady.status, secondReady.status].sort()).toEqual(["fulfilled", "rejected"]);
    const loser = firstReady.status === "rejected" ? first : second;
    const winner = firstReady.status === "fulfilled" ? first : second;
    expect((await loser.exited).code).toBe(3);
    const racedClient = await connect(racedHome.socketPath);
    await racedClient.helloResult(racedHome.config.installation);
    expect((await racedClient.statusResult()).ready).toBe(true);
    expect(winner.child.exitCode).toBeNull();
  });

  test("F01: process death releases ownership and a stale socket is recovered", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    seedEvents(home, 2);

    const first = harness.spawn(home);
    await first.ready;
    const oldSocket = lstatSync(home.socketPath);
    const death = await first.kill();
    expect(death.signal).toBe("SIGKILL");
    expect(lstatSync(home.socketPath).isSocket()).toBe(true);

    const second = harness.spawn(home);
    await second.ready;
    const newSocket = lstatSync(home.socketPath);
    expect(newSocket.isSocket()).toBe(true);
    expect(newSocket.ino === oldSocket.ino && newSocket.dev === oldSocket.dev).toBe(false);
    const client = await connect(home.socketPath);
    await client.helloResult(home.config.installation);
    expect(await client.statusResult()).toMatchObject({
      ready: true,
      revision: 1,
      lastSequence: 2,
    });
    const exited = await second.stop("SIGTERM");
    expect(exited).toEqual({ code: 0, signal: null });
    expect(existsSync(home.socketPath)).toBe(false);
  });

  test("F01: closing a daemon preserves a live replacement endpoint and unrelated files", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    const daemon = trackHandle(await startDaemon(home.config));
    unlinkSync(home.socketPath);
    const replacement = net.createServer((socket) => {
      socket.on("error", () => undefined);
      socket.end("replacement\n");
    });
    await new Promise<void>((resolve, reject) => {
      replacement.once("error", reject);
      replacement.listen({ path: home.socketPath }, () => resolve());
    });
    try {
      const before = lstatSync(home.socketPath);
      await daemon.close();
      const after = lstatSync(home.socketPath, { throwIfNoEntry: false });
      expect(after).toBeDefined();
      expect(after!.isSocket()).toBe(true);
      expect(after!.dev).toBe(before.dev);
      expect(after!.ino).toBe(before.ino);
      const received = await new Promise<string>((resolve, reject) => {
        const socket = net.createConnection({ path: home.socketPath });
        let data = "";
        socket.on("data", (chunk: Buffer) => {
          data += chunk.toString("utf8");
        });
        socket.on("error", reject);
        socket.on("end", () => resolve(data));
      });
      expect(received).toBe("replacement\n");
    } finally {
      if (replacement.listening) {
        await new Promise<void>((resolve) => replacement.close(() => resolve()));
      }
    }

    const second = trackHandle(await startDaemon(home.config));
    unlinkSync(home.socketPath);
    writeFileSync(home.socketPath, "unrelated", { mode: 0o600 });
    const fileBefore = lstatSync(home.socketPath);
    await second.close();
    const fileAfter = lstatSync(home.socketPath, { throwIfNoEntry: false });
    expect(fileAfter).toBeDefined();
    expect(fileAfter!.ino).toBe(fileBefore.ino);
    expect(readFileSync(home.socketPath, "utf8")).toBe("unrelated");
  });

  test("refuses unsafe permissions, non-socket endpoints, overlong paths and bad arguments", async () => {
    const harness = makeHarness();

    const unsafe = harness.createHome();
    chmodSync(unsafe.home, 0o755);
    const unsafeDaemon = harness.spawn(unsafe);
    expect(await unsafeDaemon.exited).toEqual({ code: 4, signal: null });
    expect(findErrorLine(unsafeDaemon.stderrLines)).toMatchObject({ code: "UNSAFE_PERMISSIONS" });
    expect(existsSync(unsafe.socketPath)).toBe(false);
    expect(existsSync(unsafe.dbPath)).toBe(false);
    expect(existsSync(unsafe.ownerLockPath)).toBe(false);

    const live = harness.createHome();
    const foreign = net.createServer((socket) => {
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve, reject) => {
      foreign.once("error", reject);
      foreign.listen({ path: live.socketPath }, () => resolve());
    });
    try {
      const liveStat = lstatSync(live.socketPath);
      const refused = harness.spawn(live);
      expect(await refused.exited).toEqual({ code: 4, signal: null });
      expect(findErrorLine(refused.stderrLines)).toMatchObject({ code: "LIVE_SOCKET" });
      expect(foreign.listening).toBe(true);
      expect(lstatSync(live.socketPath).ino).toBe(liveStat.ino);
    } finally {
      await new Promise<void>((resolve) => foreign.close(() => resolve()));
    }
    const liveRecovered = harness.spawn(live);
    await liveRecovered.ready;
    expect((await liveRecovered.stop("SIGTERM")).code).toBe(0);

    const nonSocket = harness.createHome();
    writeFileSync(nonSocket.socketPath, "sentinel", { mode: 0o600 });
    const blocked = harness.spawn(nonSocket);
    expect(await blocked.exited).toEqual({ code: 4, signal: null });
    expect(findErrorLine(blocked.stderrLines)).toMatchObject({ code: "UNSAFE_SOCKET_PATH" });
    expect(readFileSync(nonSocket.socketPath, "utf8")).toBe("sentinel");
    expect(existsSync(nonSocket.dbPath)).toBe(false);
    unlinkSync(nonSocket.socketPath);
    const recovered = harness.spawn(nonSocket);
    await recovered.ready;
    expect((await recovered.stop("SIGTERM")).code).toBe(0);

    const longBase = harness.createHome();
    const longHomePath = join(longBase.root, "n".repeat(75));
    mkdirSync(longHomePath, { mode: 0o700 });
    const longConfig = resolveConfig({
      instance: "test",
      home: longHomePath,
      userHome: longBase.userHome,
      env: {},
    });
    const longHome: DaemonHome = {
      ...longBase,
      home: longConfig.home,
      dbPath: join(longConfig.home, "looper.db"),
      socketPath: join(longConfig.home, "looper.sock"),
      ownerLockPath: join(longConfig.home, "looper.lock"),
      config: longConfig,
    };
    expect(Buffer.byteLength(longHome.socketPath)).toBeGreaterThan(103);
    const tooLong = harness.spawn(longHome);
    expect(await tooLong.exited).toEqual({ code: 4, signal: null });
    expect(findErrorLine(tooLong.stderrLines)).toMatchObject({ code: "SOCKET_PATH_TOO_LONG" });
    expect(existsSync(longHome.ownerLockPath)).toBe(false);
    expect(existsSync(longHome.socketPath)).toBe(false);

    const badArgs = harness.spawn(unsafe, { args: ["--unknown"] });
    expect(await badArgs.exited).toEqual({ code: 2, signal: null });
    expect(findErrorLine(badArgs.stderrLines)).toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  test("A0.2: independent homes and concurrent clients isolate reads and reconnect", async () => {
    const harness = makeHarness();
    const homeA = harness.createHome();
    const homeB = harness.createHome();
    seedEvents(homeA, 2, { type: "test.alpha", prefix: "alpha" });
    seedEvents(homeB, 1, { type: "test.beta", prefix: "beta" });

    const daemonA = harness.spawn(homeA);
    const daemonB = harness.spawn(homeB);
    await Promise.all([daemonA.ready, daemonB.ready]);

    const a1 = await connect(homeA.socketPath);
    const a2 = await connect(homeA.socketPath);
    const b1 = await connect(homeB.socketPath);

    // Interleave a fragmented frame on one connection with complete work on another.
    const helloFrame: ClientFrame = {
      v: 1,
      id: "fragmented-hello",
      kind: "command",
      method: "hello",
      params: { majors: [1], client: "test", installation: homeA.config.installation },
    };
    const helloBytes = encodeFrame(helloFrame, "client");
    await a1.writeRaw(helloBytes.subarray(0, 11));
    await b1.helloResult(homeB.config.installation);
    const bStatus = await b1.statusResult();
    expect(bStatus).toMatchObject({
      installation: homeB.config.installation,
      home: homeB.home,
      revision: 1,
      lastSequence: 1,
    });
    expect(bStatus.installation.installationId).not.toBe(homeA.config.installation.installationId);
    await a1.writeRaw(helloBytes.subarray(11));
    const fragmented = await a1.readFrame();
    expect(fragmented).toMatchObject({
      v: 1,
      id: "fragmented-hello",
      kind: "result",
      method: "hello",
    });

    await a2.helloResult(homeA.config.installation);
    const aStatus = await a2.statusResult();
    expect(aStatus).toMatchObject({
      installation: homeA.config.installation,
      home: homeA.home,
      revision: 1,
      lastSequence: 2,
    });
    expect((await a1.subscribe(0)).kind).toBe("result");
    expect((await a1.nextEvent()).type).toBe("test.alpha");
    expect((await a1.nextEvent()).sequence).toBe(2);
    expect((await b1.subscribe(0)).kind).toBe("result");
    expect((await b1.nextEvent()).type).toBe("test.beta");

    a1.end();
    await a1.waitForClose();
    expect((await a2.statusResult()).ready).toBe(true);
    expect((await a2.subscribe(0)).kind).toBe("result");
    expect((await a2.nextEvent()).sequence).toBe(1);

    const a3 = await connect(homeA.socketPath);
    await a3.helloResult(homeA.config.installation);
    expect((await a3.statusResult()).lastSequence).toBe(2);
    b1.end();
    await b1.waitForClose();
    const b2 = await connect(homeB.socketPath);
    await b2.helloResult(homeB.config.installation);
    expect((await b2.subscribe(0)).kind).toBe("result");
    expect((await b2.nextEvent()).type).toBe("test.beta");

    expect((await daemonA.stop("SIGTERM")).code).toBe(0);
    const surviving = await connect(homeB.socketPath);
    await surviving.helloResult(homeB.config.installation);
    expect((await surviving.statusResult()).ready).toBe(true);
    expect((await daemonB.stop("SIGTERM")).code).toBe(0);
  });

  test("F04: malformed, oversized, incompatible and out-of-order frames reject only the offender", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    seedEvents(home, 2);
    const config = resolveConfig({
      instance: "test",
      home: home.home,
      userHome: home.userHome,
      env: {},
      transport: { maxFrameBytes: 1024, maxQueueBytes: 4096 },
    });
    const handle = trackHandle(await startDaemon(config));

    const good = await connect(home.socketPath);
    await good.helloResult(home.config.installation);
    const baseline = await good.statusResult();
    expect(baseline).toMatchObject({ revision: 1, lastSequence: 2 });

    const malformed = await connect(home.socketPath);
    await malformed.writeRaw('{"v":1,"secret":"canary"\n');
    await malformed.waitForClose();

    const unknown = await connect(home.socketPath);
    await unknown.writeRaw('{"v":1,"id":"bad-1","kind":"command","method":"loop.pause","params":{}}\n');
    expectErrorResponse(await unknown.readFrame() as RawResponse, "INVALID_INPUT");
    await unknown.waitForClose();

    const oversized = await connect(home.socketPath);
    await oversized.writeRaw("x".repeat(2048));
    await oversized.waitForClose();

    const oldMajor = await connect(home.socketPath);
    await oldMajor.writeRaw('{"v":2,"id":"v2-1","kind":"command","method":"daemon.status","params":{}}\n');
    expectErrorResponse(await oldMajor.readFrame() as RawResponse, "INCOMPATIBLE");
    await oldMajor.waitForClose();

    const unsupportedHello = await connect(home.socketPath);
    await unsupportedHello.writeRaw(`${JSON.stringify({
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
    expectErrorResponse(await unsupportedHello.readFrame() as RawResponse, "INCOMPATIBLE");
    await unsupportedHello.waitForClose();

    const wrongInstall = await connect(home.socketPath);
    const mismatch = await wrongInstall.hello({
      ...home.config.installation,
      instance: "stable",
    });
    expectErrorResponse(mismatch, "INCOMPATIBLE");
    await wrongInstall.waitForClose();

    const beforeHello = await connect(home.socketPath);
    await beforeHello.sendJson({
      v: 1, id: "pre-1", kind: "command", method: "daemon.status", params: {},
    });
    expectErrorResponse(await beforeHello.readFrame() as RawResponse, "INVALID_INPUT");
    await beforeHello.waitForClose();

    const after = await good.statusResult();
    expect(after).toEqual(baseline);
    expect((await good.subscribe(0)).kind).toBe("result");
    expect((await good.nextEvent()).sequence).toBe(1);
    expect((await good.nextEvent()).sequence).toBe(2);
    await handle.close();
    const store = openStore(home.home, { clock: deterministicClock() });
    try {
      expect(store.health()).toMatchObject({ revision: 1, lastSequence: 2 });
      expect(store.readEvents(0, 10).events.map((event) => event.sequence)).toEqual([1, 2]);
    } finally {
      store.close();
    }
  });

  test("A0.4: cursor gaps return GAP with retention details without changing state", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    seedEvents(home, 3);
    deleteEvent(home, 1);
    const handle = trackHandle(await startDaemon(home.config));

    const client = await connect(home.socketPath);
    await client.helloResult(home.config.installation);
    const before = await client.statusResult();
    expect(before).toMatchObject({ revision: 1, lastSequence: 3 });

    const gap = await client.subscribe(0);
    expect(gap.kind).toBe("error");
    if (gap.kind === "error") {
      expect(gap.error).toMatchObject({
        code: "GAP",
        retryable: false,
        details: { firstSequence: 2, lastSequence: 3 },
      });
    }
    const high = await client.subscribe(4);
    expect(high.kind).toBe("error");
    if (high.kind === "error") {
      expect(high.error).toMatchObject({
        code: "GAP",
        details: { firstSequence: 2, lastSequence: 3 },
      });
    }
    expect(await client.statusResult()).toEqual(before);

    expect((await client.subscribe(1)).kind).toBe("result");
    const retained = [await client.nextEvent(), await client.nextEvent()];
    expect(retained.map((event) => event.sequence)).toEqual([2, 3]);
    expect((await client.subscribe(3)).kind).toBe("result");
    expect(await client.statusResult()).toEqual(before);

    await handle.close();
    const store = openStore(home.home, { clock: deterministicClock() });
    try {
      expect(store.readEvents(1, 10).events.map((event) => event.sequence)).toEqual([2, 3]);
    } finally {
      store.close();
    }
  });

  test("F04: a slow event consumer is disconnected while a healthy client continues", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    seedEvents(home, 1000);
    const config = resolveConfig({
      instance: "test",
      home: home.home,
      userHome: home.userHome,
      env: {},
      transport: { maxFrameBytes: 1024, maxQueueBytes: 4096 },
    });
    const handle = trackHandle(await startDaemon(config));

    const slow = await connect(home.socketPath);
    await slow.helloResult(home.config.installation);
    await slow.sendFrame({
      v: 1,
      id: "slow-subscribe",
      kind: "command",
      method: "events.subscribe",
      params: { cursor: 0 },
    });
    slow.pauseReading();

    const healthy = await connect(home.socketPath);
    await healthy.helloResult(home.config.installation);
    expect((await healthy.statusResult()).ready).toBe(true);

    // Let the in-process daemon drain its bounded stream and drop the paused reader.
    for (let turn = 0; turn < 1500; turn += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // A paused Unix socket only observes remote close once reading resumes.
    slow.resumeReading();
    await slow.waitForClose();
    expect(slow.closed).toBe(true);

    const status = await healthy.statusResult();
    expect(status).toMatchObject({ ready: true, revision: 16, lastSequence: 1000 });
    expect((await healthy.subscribe(999)).kind).toBe("result");
    expect((await healthy.nextEvent()).sequence).toBe(1000);
    await handle.close();
    const store = openStore(home.home, { clock: deterministicClock() });
    try {
      expect(store.health()).toMatchObject({ revision: 16, lastSequence: 1000 });
      expect(store.readEvents(0, 500).events).toHaveLength(500);
    } finally {
      store.close();
    }
  }, 15000);

  test("cleans up partial boot failures, recovers from abort and reports newer stores", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    seedEvents(home, 1);

    const failed = await startDaemon(home.config, {
      recoveryBarrier: () => {
        throw new Error("canary recovery failure");
      },
    }).then(() => undefined, (error: unknown) => error);
    expect(failed).toBeInstanceOf(DaemonError);
    expect(failed).toMatchObject({ code: "RECOVERY_FAILED" });
    expect((failed as Error).message).not.toContain("canary");
    expect(existsSync(home.socketPath)).toBe(false);
    const recovered = trackHandle(await startDaemon(home.config));
    expect(recovered.status()).toMatchObject({ recoveryStage: "ready", ready: true });
    await recovered.close();

    const abortHome = harness.createHome();
    const entered = deferred();
    const release = deferred();
    const controller = new AbortController();
    const pending = startDaemon(abortHome.config, {
      signal: controller.signal,
      recoveryBarrier: async () => {
        entered.resolve();
        await release.promise;
      },
    });
    try {
      await entered.promise;
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: "DaemonError", code: "ABORTED" });
      expect(existsSync(abortHome.socketPath)).toBe(false);
    } finally {
      release.resolve();
    }
    const restarted = trackHandle(await startDaemon(abortHome.config));
    expect(restarted.status()).toMatchObject({ recoveryStage: "ready", ready: true });
    await restarted.close();

    const newerHome = harness.createHome();
    setSchemaVersion(newerHome, STORE_SCHEMA_VERSION + 1);
    const newerDaemon = harness.spawn(newerHome);
    expect(await newerDaemon.exited).toEqual({ code: 5, signal: null });
    expect(findErrorLine(newerDaemon.stderrLines)).toMatchObject({ code: "STORE_SCHEMA_NEWER" });
    expect(existsSync(newerHome.socketPath)).toBe(false);
  });

  test("explicitly dispatches active loop frames and rejects malformed or unsupported methods safely", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    const handle = trackHandle(await startDaemon(home.config));
    const client = await connect(home.socketPath);
    const hello = await client.helloResult(home.config.installation);
    expect(hello.capabilities).toEqual(["daemon.status", "events.subscribe"]);

    const optedIn = await connect(home.socketPath);
    const optedFrame: ClientFrame = {
      v: 1,
      id: optedIn.nextId("hello"),
      kind: "command",
      method: "hello",
      params: {
        majors: [1],
        client: "test",
        installation: home.config.installation,
        capabilities: ["loop"],
      },
    };
    const optedHello = await optedIn.request(optedFrame);
    expect(optedHello).toMatchObject({
      kind: "result",
      method: "hello",
      result: {
        major: 1,
        installation: home.config.installation,
        capabilities: [...HELLO_CAPABILITIES],
      },
    });
    optedIn.end();
    await optedIn.waitForClose();

    const typed = await createClient({
      socketPath: home.socketPath,
      installation: home.config.installation,
      client: "test",
    });
    try {
      const listed = await typed.listLoops();
      expect(listed).toEqual({ loops: [], lastSequence: 0, truncated: false });
      const missing = await typed.inspectLoop({ loopId: "missing-loop" }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(missing).toBeInstanceOf(ClientError);
      expect(missing).toMatchObject({ code: "NOT_FOUND", retryable: false });
      expect((await typed.status()).revision).toBe(0);
      const notOptedIn = await connect(home.socketPath);
      await notOptedIn.helloResult(home.config.installation);
      await notOptedIn.writeRaw(`${JSON.stringify({
        v: 1, id: "loop-opt-1", kind: "command", method: "loop.list",
        params: { limit: 50 },
      })}\n`);
      const notOptedResponse = await notOptedIn.readFrame();
      expect(notOptedResponse).toMatchObject({
        kind: "error", error: { code: "INCOMPATIBLE", retryable: false },
      });
      await notOptedIn.waitForClose();
      const afterRejected = await typed.listLoops();
      expect(afterRejected).toEqual({ loops: [], lastSequence: 0, truncated: false });
    } finally {
      await typed.close();
    }
    client.end();
    await client.waitForClose();

    const canary = "sk-protocol-canary-123456";
    const unsupported = await connect(home.socketPath);
    await unsupported.helloResult(home.config.installation);
    await unsupported.writeRaw(`${JSON.stringify({
      v: 1, id: "loop-bad-1", kind: "command", method: "loop.amend",
      params: { canary },
    })}\n`);
    const unsupportedResponse = await unsupported.readFrame();
    expect(unsupportedResponse).toMatchObject({
      kind: "error", error: { code: "INVALID_INPUT", retryable: false },
    });
    expect(JSON.stringify(unsupportedResponse)).not.toContain(canary);
    await unsupported.waitForClose();

    const malformed = await connect(home.socketPath);
    await malformed.helloResult(home.config.installation);
    await malformed.writeRaw(`${JSON.stringify({
      v: 1, id: "loop-bad-2", kind: "command", method: "loop.pause",
      params: { canary },
    })}\n`);
    const malformedResponse = await malformed.readFrame();
    expect(malformedResponse).toMatchObject({
      kind: "error", error: { code: "INVALID_INPUT", retryable: false },
    });
    expect(JSON.stringify(malformedResponse)).not.toContain(canary);
    await malformed.waitForClose();

    await handle.close();
  });

  test("typed loop methods opt in per request and never mutate a daemon without loop capabilities", async () => {
    const home = makeHarness().createHome();
    let loopHello: Extract<ClientFrame, { method: "hello" }> | undefined;
    let legacyHelloCapabilitiesSeen = false;
    let receivedAfterHello = false;
    const server = net.createServer((socket) => {
      const reader = new FrameReader<"client">("client");
      socket.on("error", () => undefined);
      socket.on("data", (chunk: Buffer) => {
        let frames: ClientFrame[];
        try {
          frames = reader.push(chunk);
        } catch {
          socket.destroy();
          return;
        }
        for (const frame of frames) {
          if (frame.method !== "hello") {
            receivedAfterHello = true;
            continue;
          }
          if (frame.params.capabilities === undefined) legacyHelloCapabilitiesSeen = true;
          else if (frame.params.capabilities.includes("loop")) loopHello = frame;
          socket.write(encodeFrame({
            v: 1,
            id: frame.id,
            kind: "result",
            method: "hello",
            result: {
              major: 1,
              installation: home.config.installation,
              capabilities: ["daemon.status", "events.subscribe"],
            },
          }, "server"));
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(home.socketPath, () => resolve());
    });
    const client = await createClient({
      socketPath: home.socketPath,
      installation: home.config.installation,
      client: "test",
    });
    try {
      const error = await client.listLoops().then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(ClientError);
      expect(error).toMatchObject({ code: "INCOMPATIBLE", retryable: false });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(legacyHelloCapabilitiesSeen).toBe(true);
      expect(loopHello?.params.capabilities).toEqual(["loop"]);
      expect(receivedAfterHello).toBe(false);
    } finally {
      await client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("R2: subscriptions redact secret-bearing correlations while preserving sequence and type", async () => {
    const home = makeHarness().createHome();
    const recognizable = "sk-subscriptionCanary1234567890";
    const opaque = "OpaqueSubscriptionCanary918273645";
    const workerDir = join(home.home, "worker", ".looper", "worker");
    mkdirSync(workerDir, { recursive: true, mode: 0o700 });
    const authPath = join(workerDir, "auth.json");
    writeFileSync(authPath, JSON.stringify({
      fixture: { type: "api_key", key: opaque },
    }), { mode: 0o600 });
    chmodSync(authPath, 0o600);
    const store = openStore(home.home, { clock: deterministicClock() });
    try {
      store.applyOnce("test", "seed-r2-correlations", {}, (context) => {
        context.emit({
          type: "test.event",
          correlationId: recognizable,
          causationId: "cmd-scope",
        });
        context.emit({
          type: "test.event",
          correlationId: opaque,
          causationId: recognizable,
        });
        return { ok: true };
      });
    } finally {
      store.close();
    }
    const handle = trackHandle(await startDaemon(home.config));
    const client = await createClient({
      socketPath: home.socketPath,
      installation: home.config.installation,
      client: "test",
    });
    try {
      const subscription = await client.subscribe(0);
      const frames = [
        await subscription.next({ deadlineMs: 5_000 }),
        await subscription.next({ deadlineMs: 5_000 }),
      ];
      subscription.close();
      expect(frames.map((frame) => frame.sequence)).toEqual([1, 2]);
      expect(frames.map((frame) => frame.type)).toEqual(["test.event", "test.event"]);
      const serialized = JSON.stringify(frames);
      expect(serialized.includes(recognizable)).toBe(false);
      expect(serialized.includes(opaque)).toBe(false);
      expect(frames[0]!.correlationId).toBe("redacted");
      expect(frames[0]!.causationId).toBe("cmd-scope");
      expect(frames[1]!.correlationId).toBe("redacted");
      expect(frames[1]!.causationId).toBe("redacted");
    } finally {
      await client.close();
      await handle.close();
    }
  });

  test("R2: daemon boundary rejects YAML sources mixed with inline fields", async () => {
    const home = makeHarness().createHome();
    const handle = trackHandle(await startDaemon(home.config));
    const inlineCanary = "sk-mixedInlineCanary1234567890";
    const mixedSource = {
      kind: "yaml",
      content: "goal: from yaml\n",
      goal: inlineCanary,
      model: { provider: "fixture", model: "fixture-model" },
    };
    const frames: readonly Record<string, unknown>[] = [
      {
        v: 1,
        id: "loop-mixed-preview",
        kind: "command",
        method: "loop.preview",
        params: { projectPath: "/tmp/mixed-project", source: mixedSource },
      },
      {
        v: 1,
        id: "loop-mixed-start",
        kind: "command",
        method: "loop.start",
        key: "mixed-start-key",
        params: {
          projectPath: "/tmp/mixed-project",
          source: mixedSource,
          confirmedDigest: "0".repeat(64),
          configDigest: "0".repeat(64),
          confirm: true,
        },
      },
    ];
    for (const frame of frames) {
      const client = await connect(home.socketPath);
      const helloFrame: ClientFrame = {
        v: 1,
        id: client.nextId("hello"),
        kind: "command",
        method: "hello",
        params: {
          majors: [1],
          client: "test",
          installation: home.config.installation,
          capabilities: ["loop"],
        },
      };
      const hello = await client.request(helloFrame);
      expect(hello.kind).toBe("result");
      await client.writeRaw(`${JSON.stringify(frame)}\n`);
      const response = await client.readFrame();
      expect(response).toMatchObject({
        kind: "error",
        error: { code: "INVALID_INPUT", retryable: false },
      });
      expect(JSON.stringify(response).includes(inlineCanary)).toBe(false);
      await client.waitForClose();
    }
    const typed = await createClient({
      socketPath: home.socketPath,
      installation: home.config.installation,
      client: "test",
    });
    try {
      expect(await typed.listLoops()).toEqual({ loops: [], lastSequence: 0, truncated: false });
      expect((await typed.status()).revision).toBe(0);
    } finally {
      await typed.close();
      await handle.close();
    }
  });
});
