import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { WorkerAssignment } from "@looper/protocol";
import {
  MAX_WORKER_MESSAGE_BYTES, ProtocolError, WorkerMessageGate, decodeWorkerMessage,
  encodeWorkerMessage, validateWorkerMessage,
} from "@looper/protocol";
import type { ForkedWorker, WorkerLifecycleEvent, WorkerSettlement } from "@looper/daemon";
import { afterEach, describe, expect, test } from "vitest";
import {
  createScriptedWorkerFixture, loadFixtureWorkers, makeWorkerAssignment, waitForCondition,
  type FixtureWorkers, type ScriptedScenario, type ScriptedWorkerFixture,
} from "../support/scripted-worker.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

const fixtures: ScriptedWorkerFixture[] = [];
const handles: ForkedWorker[] = [];
const children: ChildProcess[] = [];
const knownPids = new Set<number>();

function makeFixture(scenario: ScriptedScenario, manifest?: "full" | "legacy"): ScriptedWorkerFixture {
  const fixture = createScriptedWorkerFixture({
    scenario,
    ...(manifest === undefined ? {} : { manifest }),
  });
  fixtures.push(fixture);
  return fixture;
}

function trackChild(child: ChildProcess): ChildProcess {
  children.push(child);
  return child;
}

function trackFork(handle: ForkedWorker): ForkedWorker {
  handles.push(handle);
  if (handle.pid !== undefined) knownPids.add(handle.pid);
  return handle;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForDead(pid: number, timeoutMs = 4_000): Promise<void> {
  await waitForCondition(() => !isProcessAlive(pid), timeoutMs, `process ${pid} to exit`);
}

interface WaitableChild extends ChildProcess {
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
}

function spawnNode(
  args: readonly string[],
  options: Parameters<typeof spawn>[2] = {},
): WaitableChild {
  const child = trackChild(spawn(process.execPath, [...args], {
    shell: false,
    ...options,
  })) as WaitableChild;
  const exited = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolveExit) => {
    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      resolveExit({ code, signal });
    };
    child.once("exit", (code, signal) => finish(code, signal));
    child.once("error", () => finish(null, null));
  });
  Object.defineProperty(child, "exited", { value: exited, enumerable: false });
  exited.catch(() => undefined);
  return child;
}

async function waitForExit(
  child: WaitableChild,
  timeoutMs = 4_000,
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
  return await new Promise((resolveExit, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for child exit"));
    }, timeoutMs);
    timer.unref?.();
    void child.exited.then((result) => {
      clearTimeout(timer);
      resolveExit(result);
    });
  });
}

afterEach(async () => {
  for (const handle of handles.splice(0).reverse()) {
    try {
      handle.abort("emergency_stop");
    } catch {
      // Teardown continues even after an aborted test.
    }
  }
  for (const fixture of fixtures) {
    for (const file of [fixture.pidFile, fixture.descendantPidFile]) {
      if (!existsSync(file)) continue;
      const raw = readFileSync(file, "utf8").trim();
      if (/^\d+$/.test(raw)) knownPids.add(Number(raw));
    }
  }
  for (const child of children.splice(0).reverse()) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // The child may already have exited.
      }
    }
    if (child.pid !== undefined) knownPids.add(child.pid);
  }
  try {
    await waitForCondition(() => {
      for (const pid of knownPids) {
        if (isProcessAlive(pid)) return false;
      }
      return true;
    }, 2_000, "fixture processes to exit", 10);
  } catch {
    for (const pid of knownPids) {
      if (isProcessAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Best-effort teardown of owned fixture processes.
        }
      }
    }
  }
  for (const fixture of fixtures.splice(0).reverse()) {
    try {
      fixture.dispose();
    } catch {
      // Keep tearing down remaining fixtures.
    }
  }
  knownPids.clear();
});

async function forkFixture(
  fixture: ScriptedWorkerFixture,
  options: {
    readonly workerId?: string;
    readonly assignment?: WorkerAssignment;
    readonly heartbeatIntervalMs?: number;
    readonly heartbeatTimeoutMs?: number;
    readonly deadlineMs?: number;
    readonly abortGraceMs?: number;
    readonly terminationTimeoutMs?: number;
    readonly handshakeTimeoutMs?: number;
  } = {},
): Promise<{
  readonly workers: FixtureWorkers;
  readonly handle: ForkedWorker;
  readonly events: WorkerLifecycleEvent[];
  readonly assignment: WorkerAssignment;
}> {
  const workers = await loadFixtureWorkers(fixture);
  const assignment = options.assignment ?? makeWorkerAssignment(fixture);
  const events: WorkerLifecycleEvent[] = [];
  const handle = trackFork(workers.forkWorker({
    workerId: options.workerId ?? "worker-1",
    assignment,
    environment: { home: fixture.home },
    ...(options.handshakeTimeoutMs === undefined
      ? {}
      : { handshakeTimeoutMs: options.handshakeTimeoutMs }),
    ...(options.heartbeatIntervalMs === undefined
      ? {}
      : { heartbeatIntervalMs: options.heartbeatIntervalMs }),
    ...(options.heartbeatTimeoutMs === undefined
      ? {}
      : { heartbeatTimeoutMs: options.heartbeatTimeoutMs }),
    ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
    ...(options.abortGraceMs === undefined ? {} : { abortGraceMs: options.abortGraceMs }),
    ...(options.terminationTimeoutMs === undefined
      ? {}
      : { terminationTimeoutMs: options.terminationTimeoutMs }),
    onEvent: (event) => {
      events.push(event);
    },
  }));
  return { workers, handle, events, assignment };
}

describe("fenced worker process boundary", () => {
  test("runs a scripted worker with explicit cwd, reduced environment and safe execArgv", async () => {
    const fixture = makeFixture({
      kind: "complete",
      observation: "scripted observation",
      handoffSummary: "ready for review",
    });
    const { handle, events, assignment } = await forkFixture(fixture, {
      heartbeatIntervalMs: 20,
      heartbeatTimeoutMs: 250,
      deadlineMs: 3_000,
      abortGraceMs: 100,
      terminationTimeoutMs: 1_000,
    });
    const workerPid = await fixture.readPid();
    knownPids.add(workerPid);
    const settlement = await handle.settled;
    expect(settlement).toMatchObject({
      workerId: "worker-1",
      assignmentId: "assignment-1",
      attemptId: "attempt-1",
      epoch: 1,
      reason: "worker_settled",
      claim: "completed",
      adapter: "scripted",
      spawned: true,
      exitConfirmed: true,
      exit: { code: 0, signal: null },
      containment: "confirmed",
      safeForNextWriter: true,
      duplicatesIgnored: 0,
      lateMessagesIgnored: 0,
      duplicateSettlementsIgnored: 0,
    });
    expect(settlement.heartbeatCount).toBeGreaterThanOrEqual(1);
    expect(settlement.observations).toEqual([
      { type: "progress", summary: "scripted observation" },
    ]);
    expect(settlement.usage).toHaveLength(1);
    expect(settlement.usage[0]).toMatchObject({
      providerAttemptId: "provider-attempt-1",
      usage: { iterations: 1, toolCalls: 2, durationMs: 25, costMicros: 42 },
      certainty: "exact",
      final: true,
      workerId: "worker-1",
      assignmentId: assignment.assignmentId,
      attemptId: assignment.attemptId,
      epoch: assignment.epoch,
    });
    expect(settlement.handoff?.handoff).toEqual({ summary: "ready for review" });

    const record = await fixture.readRecord();
    expect(record).toMatchObject({
      cwd: fixture.worktree,
      home: fixture.home,
      workerId: "worker-1",
      execArgv: [],
      role: "worker",
      loopId: "loop-1",
      attemptId: "attempt-1",
      epoch: 1,
      goal: assignment.context.goal,
    });
    const environmentKeys = record.env as string[];
    expect(environmentKeys).toEqual(expect.arrayContaining([
      "HOME", "LANG", "LC_ALL", "LOOPER_WORKER_ID", "PATH", "TMPDIR",
    ]));
    for (const forbidden of [
      "GITHUB_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GIT_DIR", "NODE_OPTIONS",
      "PI_CODING_AGENT_DIR", "LOOPER_HOME",
    ]) {
      expect(environmentKeys).not.toContain(forbidden);
    }
    expect(record.argv).toEqual([process.execPath, fixture.workerEntry]);

    const types = events.map((event) => event.type);
    expect(types[0]).toBe("worker.spawned");
    expect(types).toContain("worker.ready");
    expect(types).toContain("worker.assigned");
    expect(types).toContain("worker.exit");
    expect(types.filter((type) => type === "worker.settled")).toHaveLength(1);
    await waitForDead(workerPid);
    void workerPid;
  });

  test("production worker entry fails closed without an adapter and rejects script overrides", async () => {
    const entry = join(ROOT, "packages", "worker", "dist", "main.js");
    const run = async (extraEnv: Readonly<Record<string, string>>): Promise<{
      readonly exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null };
      readonly messages: readonly unknown[];
      readonly stderr: string;
    }> => {
      const child = spawnNode([entry], {
        cwd: ROOT,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: "/nonexistent",
          TMPDIR: "/tmp",
          LANG: "C",
          LC_ALL: "C",
          LOOPER_WORKER_ID: "worker-1",
          ...extraEnv,
        },
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      let stderr = "";
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });
      const messages: unknown[] = [];
      child.on("message", (message) => messages.push(message));
      const exit = await waitForExit(child, 2_000);
      return { exit, messages, stderr };
    };
    const plain = await run({});
    expect(plain.exit).toEqual({ code: 1, signal: null });
    expect(plain.messages).toEqual([]);
    expect(plain.stderr).toBe("");

    const fixture = makeFixture({ kind: "complete" });
    const rejected = await run({ LOOPER_WORKER_SCRIPT: fixture.workerEntry });
    expect(rejected.exit).toEqual({ code: 1, signal: null });
    expect(rejected.messages).toEqual([]);
    expect(rejected.stderr).toContain("override is not supported");
    expect(existsSync(fixture.pidFile)).toBe(false);
  });

  test("requires a validated worker manifest entry before fork even without the CLI", async () => {
    const legacy = makeFixture({ kind: "complete" }, "legacy");
    const legacyWorkers = await loadFixtureWorkers(legacy);
    const missingError = (() => {
      try {
        legacyWorkers.forkWorker({
          workerId: "worker-1",
          assignment: makeWorkerAssignment(legacy),
          environment: { home: legacy.home },
        });
        return undefined;
      } catch (error) {
        return error;
      }
    })();
    expect(missingError).toBeInstanceOf(legacyWorkers.WorkerError);
    expect(missingError).toMatchObject({ reason: "MISSING_WORKER" });
    expect(existsSync(legacy.pidFile)).toBe(false);

    const fixture = makeFixture({ kind: "complete" });
    const workers = await loadFixtureWorkers(fixture);
    const manifest = JSON.parse(readFileSync(fixture.manifestPath, "utf8")) as {
      manifestVersion: number;
      version: string;
      entries: Record<string, { name: string; version: string; path: string }>;
    };
    const writeManifest = (value: unknown): void => {
      fixture.writeManifest(value);
    };
    const validManifest = structuredClone(manifest);
    const cases: readonly { readonly label: string; readonly reason: string; readonly apply: () => void; readonly undo: () => void }[] = [
      {
        label: "worker version mismatch",
        reason: "MANIFEST_INVALID",
        apply: () => writeManifest({
          ...validManifest,
          entries: {
            ...validManifest.entries,
            worker: { ...validManifest.entries.worker!, version: "9.9.9" },
          },
        }),
        undo: () => writeManifest(validManifest),
      },
      {
        label: "worker path mismatch",
        reason: "MANIFEST_INVALID",
        apply: () => writeManifest({
          ...validManifest,
          entries: {
            ...validManifest.entries,
            worker: { ...validManifest.entries.worker!, path: "../../daemon/dist/main.js" },
          },
        }),
        undo: () => writeManifest(validManifest),
      },
      {
        label: "unknown entries key",
        reason: "MANIFEST_INVALID",
        apply: () => writeManifest({
          ...validManifest,
          entries: {
            ...validManifest.entries,
            extra: { ...validManifest.entries.worker! },
          },
        }),
        undo: () => writeManifest(validManifest),
      },
      {
        label: "worker package version mismatch",
        reason: "MANIFEST_INVALID",
        apply: () => writeFileSync(fixture.workerPackagePath, `${JSON.stringify({
          name: "@looper/worker", version: "0.0.1", private: true, type: "module",
        })}\n`, { mode: 0o644 }),
        undo: () => writeFileSync(fixture.workerPackagePath, `${JSON.stringify({
          name: "@looper/worker", version: "0.0.0", private: true, type: "module",
        })}\n`, { mode: 0o644 }),
      },
      {
        label: "redirected worker symlink",
        reason: "ENTRY_UNSAFE",
        apply: () => {
          const target = join(fixture.root, "other-worker.js");
          writeFileSync(target, "export {};\n", { mode: 0o644 });
          rmSync(fixture.workerEntry);
          symlinkSync(target, fixture.workerEntry);
        },
        undo: () => {
          rmSync(fixture.workerEntry, { force: true });
          writeFileSync(fixture.workerEntry, "export {};\n", { mode: 0o644 });
        },
      },
    ];
    for (const item of cases) {
      item.apply();
      try {
        let caught: unknown;
        try {
          workers.forkWorker({
            workerId: "worker-1",
            assignment: makeWorkerAssignment(fixture),
            environment: { home: fixture.home },
          });
        } catch (error) {
          caught = error;
        }
        expect(caught, item.label).toBeInstanceOf(workers.WorkerError);
        expect(caught, item.label).toMatchObject({ reason: item.reason });
        expect(existsSync(fixture.pidFile), item.label).toBe(false);
      } finally {
        item.undo();
      }
    }
  });

  test("validates worker messages, direction, sequence deduplication and safe payloads", async () => {
    const fixture = makeFixture({ kind: "complete" });
    const assignment = makeWorkerAssignment(fixture);
    const workerId = "worker-1";
    const ready = { v: 1, kind: "ready", sequence: 1, workerId, adapter: "scripted" } as const;
    validateWorkerMessage(ready, "worker");
    expect(() => validateWorkerMessage(ready, "daemon")).toThrow(ProtocolError);
    const assign = {
      v: 1, kind: "assign", sequence: 1, workerId, heartbeatIntervalMs: 1_000, assignment,
    } as const;
    const encodedAssign = encodeWorkerMessage(assign, "daemon");
    expect(decodeWorkerMessage(encodedAssign, "daemon")).toEqual(assign);
    expect(() => decodeWorkerMessage(encodedAssign, "worker")).toThrow(ProtocolError);

    expect(() => validateWorkerMessage({
      v: 1, kind: "ready", sequence: 1, workerId, adapter: "scripted", reasoning: "private",
    }, "worker")).toThrow(ProtocolError);
    expect(() => validateWorkerMessage({
      v: 1,
      kind: "observation",
      sequence: 1,
      workerId,
      assignmentId: assignment.assignmentId,
      attemptId: assignment.attemptId,
      epoch: assignment.epoch,
      observation: { type: "progress", summary: "token: canary-secret-value" },
    }, "worker")).toThrow(ProtocolError);
    expect(() => validateWorkerMessage({
      v: 1,
      kind: "observation",
      sequence: 1,
      workerId,
      assignmentId: assignment.assignmentId,
      attemptId: assignment.attemptId,
      epoch: assignment.epoch,
      observation: { type: "progress", summary: "sk-1234567890abcdefghijklmnop" },
    }, "worker")).toThrow(ProtocolError);
    expect(() => decodeWorkerMessage("x".repeat(MAX_WORKER_MESSAGE_BYTES + 1), "worker"))
      .toThrow(/too large/);
    expect(() => validateWorkerMessage({ ...ready, v: 2 }, "worker"))
      .toThrow(expect.objectContaining({ code: "INCOMPATIBLE" }));

    const workerGate = new WorkerMessageGate({ sender: "worker", workerId });
    expect(workerGate.push(ready)).toMatchObject({ duplicate: false });
    expect(workerGate.push(ready)).toMatchObject({ duplicate: true });
    expect(() => workerGate.push({ ...ready, adapter: "other" })).toThrow(ProtocolError);
    const heartbeat = {
      v: 1,
      kind: "heartbeat",
      sequence: 2,
      workerId,
      assignmentId: assignment.assignmentId,
      attemptId: assignment.attemptId,
      epoch: assignment.epoch,
    } as const;
    expect(() => workerGate.push(heartbeat)).toThrow(/before assignment/);
    workerGate.bindAssignment(assignment);
    expect(workerGate.push(heartbeat).message).toEqual(heartbeat);
    expect(() => workerGate.push({ ...heartbeat, sequence: 3, epoch: 2 })).toThrow(/Stale/);

    const daemonGate = new WorkerMessageGate({ sender: "daemon", workerId });
    expect(daemonGate.push(assign).message).toEqual(assign);
    const abort = {
      v: 1,
      kind: "abort",
      sequence: 2,
      workerId,
      assignmentId: assignment.assignmentId,
      attemptId: assignment.attemptId,
      epoch: assignment.epoch,
      reason: "user",
    } as const;
    expect(daemonGate.push(abort).message).toEqual(abort);
    expect(() => daemonGate.push({ ...abort, sequence: 3, assignmentId: "other" }))
      .toThrow(/Stale/);
  });

  test("terminates workers that send malformed, oversize, wrong-direction or stale-assignment messages", async () => {
    const modes = [
      "malformed", "oversize", "wrong-direction", "wrong-epoch", "wrong-assignment",
    ] as const;
    for (const mode of modes) {
      const fixture = makeFixture({ kind: "raw", mode });
      const { handle } = await forkFixture(fixture, {
        heartbeatIntervalMs: 20,
        heartbeatTimeoutMs: 300,
        deadlineMs: 3_000,
        abortGraceMs: 60,
        terminationTimeoutMs: 1_000,
      });
      const workerPid = await fixture.readPid();
      knownPids.add(workerPid);
      const settlement = await handle.settled;
      expect(settlement, mode).toMatchObject({
        reason: "protocol_violation",
        exitConfirmed: true,
        containment: "confirmed",
        safeForNextWriter: true,
      });
      expect(settlement.exit, mode).not.toBeNull();
      await waitForDead(workerPid);
    }
  });

  test("enforces the hard monotonic deadline despite heartbeats and kills owned descendants", async () => {
    const fixture = makeFixture({
      kind: "stuck",
      spawnDescendant: true,
      ignoreAbort: true,
    });
    const { handle, events } = await forkFixture(fixture, {
      heartbeatIntervalMs: 20,
      heartbeatTimeoutMs: 250,
      deadlineMs: 500,
      abortGraceMs: 80,
      terminationTimeoutMs: 1_500,
    });
    await fixture.waitBarrier("running", 3_000);
    const workerPid = await fixture.readPid();
    const descendantPid = await fixture.readDescendantPid();
    knownPids.add(workerPid);
    knownPids.add(descendantPid);
    expect(isProcessAlive(workerPid)).toBe(true);
    expect(isProcessAlive(descendantPid)).toBe(true);
    const settlement = await handle.settled;
    expect(settlement).toMatchObject({
      reason: "deadline_exceeded",
      abortReason: "deadline",
      exitConfirmed: true,
      containment: "confirmed",
      safeForNextWriter: true,
      exit: { code: null, signal: "SIGKILL" },
    });
    expect(settlement.heartbeatCount).toBeGreaterThanOrEqual(5);
    expect(events.some((event) =>
      event.type === "worker.abort" && event.cooperative && event.reason === "deadline"))
      .toBe(true);
    expect(events.some((event) => event.type === "worker.hard_kill")).toBe(true);
    await waitForDead(workerPid);
    await waitForDead(descendantPid);
  });

  test("detects missing heartbeat and terminates the stalled child", async () => {
    const fixture = makeFixture({ kind: "raw", mode: "silent" });
    const { handle, events } = await forkFixture(fixture, {
      heartbeatIntervalMs: 20,
      heartbeatTimeoutMs: 120,
      deadlineMs: 3_000,
      abortGraceMs: 60,
      terminationTimeoutMs: 1_000,
    });
    const workerPid = await fixture.readPid();
    knownPids.add(workerPid);
    const settlement = await handle.settled;
    expect(settlement).toMatchObject({
      reason: "heartbeat_timeout",
      abortReason: "heartbeat_timeout",
      heartbeatCount: 0,
      exitConfirmed: true,
      containment: "confirmed",
      safeForNextWriter: true,
    });
    expect(events.some((event) => event.type === "worker.abort")).toBe(true);
    await waitForDead(workerPid);
  });

  test("deduplicates repeated settlement and usage frames without double terminal outcomes", async () => {
    const fixture = makeFixture({ kind: "raw", mode: "duplicate" });
    const { handle, events } = await forkFixture(fixture, {
      heartbeatIntervalMs: 20,
      heartbeatTimeoutMs: 1_000,
      deadlineMs: 3_000,
      abortGraceMs: 100,
      terminationTimeoutMs: 1_000,
    });
    const workerPid = await fixture.readPid();
    knownPids.add(workerPid);
    const settlement = await handle.settled;
    expect(settlement).toMatchObject({
      reason: "worker_settled",
      claim: "completed",
      exitConfirmed: true,
      containment: "confirmed",
      safeForNextWriter: true,
      duplicatesIgnored: 2,
      duplicateSettlementsIgnored: 1,
    });
    expect(settlement.usage).toHaveLength(1);
    expect(settlement.usage[0]?.providerAttemptId).toBe("provider-attempt-1");
    expect(events.filter((event) => event.type === "worker.settled")).toHaveLength(1);
    await waitForDead(workerPid);
  });

  test("retains late usage and handoff for reconciliation while ignoring stale completion", async () => {
    const fixture = makeFixture({ kind: "raw", mode: "late-abort" });
    const { handle, events } = await forkFixture(fixture, {
      heartbeatIntervalMs: 20,
      heartbeatTimeoutMs: 1_000,
      deadlineMs: 5_000,
      abortGraceMs: 2_000,
      terminationTimeoutMs: 1_500,
    });
    const workerPid = await fixture.readPid();
    knownPids.add(workerPid);
    await fixture.waitBarrier("assigned", 3_000);
    handle.abort("user");
    await fixture.waitBarrier("aborting", 3_000);
    const lateEvents = (): WorkerLifecycleEvent[] =>
      events.filter((event) => event.type === "worker.late_message");
    await waitForCondition(() => {
      const late = lateEvents();
      return late.some((event) =>
        event.type === "worker.late_message" && event.kind === "usage" && event.retained) &&
        late.some((event) =>
          event.type === "worker.late_message" && event.kind === "handoff" && event.retained) &&
        late.some((event) =>
          event.type === "worker.late_message" && event.kind === "settled" && !event.retained) &&
        late.some((event) =>
          event.type === "worker.late_message" && event.kind === "invalid" && !event.retained) &&
        late.some((event) =>
          event.type === "worker.late_message" && event.kind === "usage" && !event.retained);
    }, 2_000, "late messages handled");
    fixture.releaseBarrier("allowExit");
    const settlement = await handle.settled;
    expect(settlement).toMatchObject({
      reason: "aborted",
      abortReason: "user",
      exitConfirmed: true,
      exit: { code: 0, signal: null },
      containment: "confirmed",
      safeForNextWriter: true,
      lateMessagesIgnored: 3,
      duplicatesIgnored: 1,
      duplicateSettlementsIgnored: 0,
      lateCompletionsIgnored: 1,
    });
    expect(settlement.claim).toBeUndefined();
    expect(settlement.handoff).toBeNull();
    expect(settlement.usage).toHaveLength(1);
    expect(settlement.lateUsage).toHaveLength(1);
    expect(settlement.lateUsage[0]).toEqual(settlement.usage[0]);
    expect(settlement.usage[0]).toMatchObject({
      providerAttemptId: "provider-attempt-late",
      usage: { iterations: 9, toolCalls: 9, durationMs: 9, costMicros: 9 },
      certainty: "exact",
      final: true,
    });
    expect("decision" in settlement.usage[0]!).toBe(false);
    expect(settlement.lateHandoffs).toHaveLength(1);
    expect(settlement.lateHandoffs[0]).toMatchObject({
      handoff: { summary: "late handoff" },
      pendingEffects: ["effect-late"],
    });
    await waitForDead(workerPid);
  });

  test("handles cooperative abort before the hard grace deadline", async () => {
    const fixture = makeFixture({ kind: "cooperative" });
    const { handle, events } = await forkFixture(fixture, {
      heartbeatIntervalMs: 20,
      heartbeatTimeoutMs: 500,
      deadlineMs: 5_000,
      abortGraceMs: 1_000,
      terminationTimeoutMs: 1_000,
    });
    const workerPid = await fixture.readPid();
    knownPids.add(workerPid);
    await fixture.waitBarrier("assigned", 3_000);
    handle.abort("user");
    await fixture.waitBarrier("abortReceived", 3_000);
    await fixture.waitBarrier("stopped", 3_000);
    const settlement = await handle.settled;
    expect(settlement).toMatchObject({
      reason: "aborted",
      abortReason: "user",
      exitConfirmed: true,
      exit: { code: 0, signal: null },
      containment: "confirmed",
      safeForNextWriter: true,
    });
    expect(events.some((event) => event.type === "worker.hard_kill")).toBe(false);
    await waitForDead(workerPid);
  });

  test("terminates a worker that drops IPC while still running", async () => {
    const fixture = makeFixture({ kind: "raw", mode: "disconnect" });
    const { handle } = await forkFixture(fixture, {
      heartbeatIntervalMs: 20,
      heartbeatTimeoutMs: 1_000,
      deadlineMs: 3_000,
      abortGraceMs: 100,
      terminationTimeoutMs: 1_500,
    });
    const workerPid = await fixture.readPid();
    knownPids.add(workerPid);
    const settlement = await handle.settled;
    expect(settlement).toMatchObject({
      reason: "ipc_lost",
      exitConfirmed: true,
      containment: "confirmed",
      safeForNextWriter: true,
    });
    await waitForDead(workerPid);
  });

  test("shuts down the worker and owned descendants when the daemon exits", async () => {
    for (const cleanup of ["hang", "throw"] as const) {
      const fixture = makeFixture({
        kind: "disconnect",
        spawnDescendant: true,
        cleanup,
      });
      const assignment = makeWorkerAssignment(fixture);
      const harness = fixture.createHarnessScript({
        assignment,
        workerId: "worker-1",
        heartbeatTimeoutMs: 5_000,
        deadlineMs: 10_000,
      });
      const harnessChild = spawnNode([harness.scriptPath], {
        cwd: fixture.root,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: fixture.home,
          TMPDIR: "/tmp",
          LANG: "C",
          LC_ALL: "C",
        },
        stdio: ["ignore", "ignore", "pipe"],
      });
      await waitForCondition(
        () => existsSync(harness.markerPath) || existsSync(harness.errorPath),
        4_000,
        "daemon harness start",
      );
      if (existsSync(harness.errorPath)) {
        throw new Error(`Harness failed: ${readFileSync(harness.errorPath, "utf8")}`);
      }
      await fixture.waitBarrier("running", 4_000);
      const workerPid = await fixture.readPid();
      const descendantPid = await fixture.readDescendantPid();
      knownPids.add(workerPid);
      knownPids.add(descendantPid);
      expect(isProcessAlive(workerPid), cleanup).toBe(true);
      expect(isProcessAlive(descendantPid), cleanup).toBe(true);
      harnessChild.kill("SIGKILL");
      await waitForExit(harnessChild, 2_000);
      await waitForDead(workerPid, 5_000);
      await waitForDead(descendantPid, 5_000);
    }
  });

  test("refuses nonleader, self and unverified group identities without signalling", async () => {
    const fixture = makeFixture({ kind: "complete" });
    const workers = await loadFixtureWorkers(fixture);
    expect(workers.captureOwnedProcessGroup(process.pid)).toBeNull();
    expect(workers.inspectOwnedProcessGroup({
      pid: process.pid,
      pgid: process.pid,
      startToken: "forged-self",
    })).toBe("uncertain");

    const childPidFile = join(fixture.root, "nonleader.pid");
    const leaderCode = [
      'const { spawn } = require("node:child_process");',
      'const { writeFileSync } = require("node:fs");',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });',
      `writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));`,
      'setInterval(() => {}, 1000);',
    ].join("");
    const leader = spawnNode(["-e", leaderCode], {
      stdio: "ignore",
      detached: true,
    });
    const leaderPid = leader.pid;
    if (leaderPid === undefined) throw new Error("Leader process has no pid");
    knownPids.add(leaderPid);
    await waitForCondition(() => existsSync(childPidFile), 2_000, "nonleader fixture pid");
    const childPid = Number(readFileSync(childPidFile, "utf8").trim());
    if (!Number.isSafeInteger(childPid) || childPid < 1) {
      throw new Error("Invalid nonleader fixture pid");
    }
    knownPids.add(childPid);
    await waitForCondition(
      () => workers.captureOwnedProcessGroup(leaderPid) !== null,
      2_000,
      "leader fixture identity",
    );
    const ownership = workers.captureOwnedProcessGroup(leaderPid);
    expect(ownership).not.toBeNull();
    expect(ownership!.pid).toBe(ownership!.pgid);
    expect(ownership!.pid).toBe(leaderPid);
    expect(workers.inspectOwnedProcessGroup(ownership!)).toBe("owned");

    expect(workers.captureOwnedProcessGroup(childPid)).toBeNull();
    const forgedNonLeader = {
      pid: childPid,
      pgid: leaderPid,
      startToken: ownership!.startToken,
    };
    expect(workers.inspectOwnedProcessGroup(forgedNonLeader)).toBe("uncertain");
    expect(workers.signalOwnedProcessGroup(forgedNonLeader, "SIGKILL")).toBe("uncertain");
    expect(await workers.terminateOwnedProcessGroup(forgedNonLeader, { timeoutMs: 80 }))
      .toBe("fenced_quarantine");
    expect(isProcessAlive(childPid)).toBe(true);
    expect(isProcessAlive(leaderPid)).toBe(true);

    const stale = { ...ownership!, startToken: `${ownership!.startToken}-reused` };
    expect(workers.inspectOwnedProcessGroup(stale)).toBe("uncertain");
    expect(workers.signalOwnedProcessGroup(stale, "SIGKILL")).toBe("uncertain");
    expect(await workers.terminateOwnedProcessGroup(stale, { timeoutMs: 80 }))
      .toBe("fenced_quarantine");
    expect(isProcessAlive(childPid)).toBe(true);
    expect(isProcessAlive(leaderPid)).toBe(true);

    expect(await workers.terminateOwnedProcessGroup(ownership!, { timeoutMs: 1_500 }))
      .toBe("confirmed");
    await waitForExit(leader, 2_000);
    await waitForDead(childPid, 3_000);
  });
});
