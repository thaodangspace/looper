import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createGoalContract,
  type AttemptLimits, type GoalContract,
} from "@looper/core";
import {
  STORE_SCHEMA_VERSION, ensureWorkspace, openStore, readActiveCheckpoint, readCheckpoint,
  readCheckpointContent, readWorkspaceFacts, runGit, writeCheckpoint,
  type ReserveAttemptInput, type Store,
} from "@looper/daemon";
import { afterEach, describe, expect, test } from "vitest";
import { createTestHome, type TestHome } from "../support/home.js";
import { createGitRepoFixture, type GitRepoFixture } from "../support/repo.js";

const LIMITS: AttemptLimits = {
  maxAttempts: 3,
  maxIterations: 10,
  maxToolCalls: 100,
  maxDurationMs: 10_000,
  maxCostMicros: 10_000,
};

const DAEMON_DIST_URL = new URL("../../packages/daemon/dist/index.js", import.meta.url).href;
const fixtures: GitRepoFixture[] = [];
const homes: TestHome[] = [];
const stores: Store[] = [];
const children: CrashFixture[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    try {
      await child.dispose();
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
  for (const fixture of fixtures.splice(0)) fixture.dispose();
});

function makeFixture(): GitRepoFixture {
  const fixture = createGitRepoFixture({
    initialFiles: { "tracked.txt": "base tracked\n", "other.txt": "base other\n" },
  });
  fixtures.push(fixture);
  return fixture;
}

function makeHome(): TestHome {
  const home = createTestHome("looper-checkpoint-chaos-");
  homes.push(home);
  return home;
}

function open(home: TestHome): Store {
  const store = openStore(home.home, { clock: () => new Date(Date.UTC(2026, 4, 1)) });
  stores.push(store);
  return store;
}

function makeContract(
  root: string,
  projectId: string,
  baseSha: string,
  excludedDirtyPaths: readonly string[] = [],
): GoalContract {
  return createGoalContract({
    goal: "Fix the failing fixture",
    acceptance: [{ id: "A1", statement: "Fixture passes" }],
    checks: [{ id: "unit", argv: ["true"], timeoutMs: 5_000 }],
    review: { path: "independent" },
    policy: { mode: "goal", delivery: "local" },
    limits: LIMITS,
    model: { provider: "test", model: "model-1" },
    project: { projectId, root },
    baseSha,
    excludedDirtyPaths,
  });
}

interface Setup {
  readonly loopId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly leaseId: string;
  readonly epoch: number;
}

function startAndReserve(
  store: Store,
  fixture: GitRepoFixture,
  facts: Awaited<ReturnType<typeof readWorkspaceFacts>>,
): Setup {
  const loopId = "loop-1";
  const runId = "run-1";
  const taskId = "task-1";
  const attemptId = "attempt-1";
  const leaseId = "lease-1";
  const contract = makeContract(
    fixture.projectRoot,
    facts.project.projectId,
    facts.baseSha,
    facts.excludedDirtyPaths,
  );
  store.applyOnce("loop", "start:loop-1", { loopId, runId, taskId }, (ctx) => ctx.startGoal({
    loopId,
    runId,
    taskId,
    actor: "user",
    contract,
    confirmedDigest: contract.contentDigest,
  }));
  const reserveInput: ReserveAttemptInput = {
    loopId,
    expectedRevision: 1,
    expectedEpoch: 0,
    role: "worker",
    attemptId,
    leaseId,
    reservationId: "res-1",
    requested: { iterations: 1, toolCalls: 2, durationMs: 1_000, costMicros: 100 },
    pricing: { kind: "priced" },
  };
  const reserved = store.applyOnce("admission", "reserve:attempt-1", { attemptId }, (ctx) =>
    ctx.reserveAttempt(reserveInput)).result;
  expect(reserved.accepted).toBe(true);
  if (!reserved.accepted) throw new Error("Reservation was rejected");
  return {
    loopId,
    runId,
    taskId,
    attemptId,
    leaseId,
    epoch: reserved.lease.epoch,
  };
}

function blobPath(home: string, loopId: string, digest: string): string {
  return join(home, "runs", loopId, "checkpoints", "blobs", digest);
}

function manifestPath(home: string, loopId: string, checkpointId: string): string {
  return join(home, "runs", loopId, "checkpoints", "manifests", `${checkpointId}.json`);
}

interface CrashConfig {
  readonly mode: "checkpoint" | "workspace";
  readonly daemonUrl: string;
  readonly home: string;
  readonly clockMs: number;
  readonly workspaceId: string;
  readonly loopId?: string;
  readonly runId?: string;
  readonly attemptId?: string;
  readonly leaseId?: string;
  readonly epoch?: number;
  readonly expectedRevision?: number;
  readonly checkpointId?: string;
}

interface BarrierMessage {
  readonly e: "barrier";
  readonly stage: "checkpoint.beforeCommit" | "workspace.beforeCommit";
  readonly scope: string;
  readonly key: string;
}

interface FixtureExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface CrashFixture {
  readonly barrier: Promise<BarrierMessage>;
  readonly exited: Promise<FixtureExit>;
  readonly child: ChildProcess;
  stderr(): string;
  kill(): Promise<FixtureExit>;
  dispose(): Promise<void>;
}

const CRASH_SCRIPT = `
import { readSync, writeSync } from "node:fs";
const input = Buffer.alloc(8193);
let length = 0;
while (length < input.length) {
  const count = readSync(0, input, length, input.length - length, null);
  if (count === 0) break;
  length += count;
}
if (length === 0 || length > 8192) throw new Error("Invalid fixture input");
const config = JSON.parse(input.subarray(0, length).toString("utf8"));
const keys = Object.keys(config).sort().join(",");
const base = "clockMs,daemonUrl,home,mode,workspaceId";
const allowed = new Set([...base.split(","), "loopId", "runId", "attemptId", "leaseId", "epoch", "expectedRevision", "checkpointId"]);
if (!Object.keys(config).every((key) => allowed.has(key))) throw new Error("Invalid fixture config");
if (typeof config.daemonUrl !== "string" || !config.daemonUrl.startsWith("file:")) throw new Error("Invalid daemon url");
if (typeof config.home !== "string" || !config.home.startsWith("/") || config.home.includes("\\0")) throw new Error("Invalid home");
if (typeof config.workspaceId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(config.workspaceId)) throw new Error("Invalid workspace id");
if (typeof config.clockMs !== "number" || !Number.isSafeInteger(config.clockMs)) throw new Error("Invalid clock");
const barrier = (stage, scope, key) => {
  writeSync(1, JSON.stringify({ e: "barrier", stage, scope, key }) + "\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
const daemon = await import(config.daemonUrl);
let store;
try {
  if (config.mode === "checkpoint") {
    if (typeof config.checkpointId !== "string" || typeof config.attemptId !== "string" ||
        typeof config.leaseId !== "string" || typeof config.epoch !== "number" ||
        typeof config.expectedRevision !== "number") throw new Error("Invalid checkpoint fixture");
    store = daemon.openStore(config.home, {
      clock: () => new Date(config.clockMs),
      faults: {
        beforeCommit: (info) => {
          if (info.scope === "checkpoint" && info.key === config.checkpointId) {
            barrier("checkpoint.beforeCommit", info.scope, info.key);
          }
        },
      },
    });
    await daemon.writeCheckpoint(store, config.home, {
      checkpointId: config.checkpointId,
      workspaceId: config.workspaceId,
      attemptId: config.attemptId,
      leaseId: config.leaseId,
      epoch: config.epoch,
      expectedRevision: config.expectedRevision,
      kind: "checkpoint",
      handoff: { summary: "crash staged" },
      pendingEffects: ["effect-crash"],
    });
  } else if (config.mode === "workspace") {
    if (typeof config.loopId !== "string" || typeof config.runId !== "string") throw new Error("Invalid workspace fixture");
    store = daemon.openStore(config.home, {
      clock: () => new Date(config.clockMs),
      faults: {
        beforeCommit: (info) => {
          if (info.scope === "workspace" && info.key === "ready:" + config.workspaceId) {
            barrier("workspace.beforeCommit", info.scope, info.key);
          }
        },
      },
    });
    await daemon.ensureWorkspace(store, config.home, {
      workspaceId: config.workspaceId,
      loopId: config.loopId,
      runId: config.runId,
    });
  } else {
    throw new Error("Invalid fixture mode");
  }
  writeSync(1, JSON.stringify({ e: "done" }) + "\\n");
} finally {
  if (store !== undefined) store.close();
}
`;

function spawnCrashFixture(config: CrashConfig): CrashFixture {
  const child = spawn(process.execPath, ["--input-type=module", "-e", CRASH_SCRIPT], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: "/nonexistent",
      LC_ALL: "C",
    },
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });
  let stderrText = "";
  let stdoutBuffer = "";
  let resolveBarrier!: (message: BarrierMessage) => void;
  let rejectBarrier!: (error: Error) => void;
  let barrierSettled = false;
  const barrier = new Promise<BarrierMessage>((resolve, reject) => {
    resolveBarrier = resolve;
    rejectBarrier = reject;
  });
  barrier.catch(() => undefined);
  let exitSettled = false;
  let resolveExit!: (exit: FixtureExit) => void;
  const exited = new Promise<FixtureExit>((resolve) => {
    resolveExit = resolve;
  });
  const failBarrier = (error: Error): void => {
    if (barrierSettled) return;
    barrierSettled = true;
    rejectBarrier(error);
  };
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderrText.length < 8192) stderrText += chunk.toString("utf8").slice(0, 8192);
  });
  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBuffer += chunk.toString("utf8");
    if (stdoutBuffer.length > 8192) {
      failBarrier(new Error("Fixture output overflow"));
      return;
    }
    let newline = stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = stdoutBuffer.slice(0, newline);
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (line.length > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          failBarrier(new Error("Invalid fixture message"));
          break;
        }
        if (
          typeof parsed === "object" && parsed !== null &&
          (parsed as { e?: unknown }).e === "barrier"
        ) {
          if (barrierSettled) {
            failBarrier(new Error("Duplicate fixture barrier"));
          } else {
            barrierSettled = true;
            resolveBarrier(parsed as BarrierMessage);
          }
        } else if (
          typeof parsed === "object" && parsed !== null &&
          (parsed as { e?: unknown }).e === "done"
        ) {
          failBarrier(new Error("Fixture completed before reaching the barrier"));
        } else {
          failBarrier(new Error("Unexpected fixture message"));
        }
      }
      newline = stdoutBuffer.indexOf("\n");
    }
  });
  child.on("error", (error) => {
    failBarrier(error instanceof Error ? error : new Error(String(error)));
  });
  child.on("exit", (code, signal) => {
    if (!exitSettled) {
      exitSettled = true;
      resolveExit({ code, signal });
    }
    if (!barrierSettled) {
      failBarrier(new Error(`Fixture exited before barrier (code ${code}, signal ${signal})`));
    }
  });
  child.stdin.end(JSON.stringify(config));
  let disposed = false;
  const fixture: CrashFixture = {
    child,
    barrier,
    exited,
    stderr: () => stderrText,
    async kill(): Promise<FixtureExit> {
      if (!exitSettled) child.kill("SIGKILL");
      return exited;
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      if (!exitSettled) {
        child.kill("SIGKILL");
        await exited;
      }
    },
  };
  children.push(fixture);
  return fixture;
}

describe("F06 checkpoint interruption and recovery", () => {
  test("kill after manifest rename and before DB commit keeps previous checkpoint usable and preserves work", async () => {
    const fixture = makeFixture();
    const facts = await readWorkspaceFacts(fixture.projectRoot);
    const home = makeHome();
    const store = open(home);
    const setup = startAndReserve(store, fixture, facts);
    const workspace = await ensureWorkspace(store, home.home, {
      workspaceId: "ws-1",
      loopId: setup.loopId,
      runId: setup.runId,
    });
    const loopRevision = store.getLoop(setup.loopId)!.revision;
    await writeCheckpoint(store, home.home, {
      checkpointId: "cp-base",
      workspaceId: "ws-1",
      attemptId: setup.attemptId,
      leaseId: setup.leaseId,
      epoch: setup.epoch,
      expectedRevision: loopRevision,
      kind: "baseline",
    });
    writeFileSync(join(workspace.worktreePath, "tracked.txt"), "partial work\n");
    await writeCheckpoint(store, home.home, {
      checkpointId: "cp-1",
      workspaceId: "ws-1",
      attemptId: setup.attemptId,
      leaseId: setup.leaseId,
      epoch: setup.epoch,
      expectedRevision: loopRevision,
      kind: "checkpoint",
      handoff: { summary: "previous checkpoint" },
    });
    writeFileSync(join(workspace.worktreePath, "crash-only.txt"), "only crash\n");
    const beforeSource = fixture.snapshotSource();
    const pointerBefore = store.getCheckpointPointer("ws-1");
    expect(pointerBefore?.checkpointId).toBe("cp-1");
    const eventsBefore = store.readEvents(0, 200).events.length;
    store.close();

    const crash = spawnCrashFixture({
      mode: "checkpoint",
      daemonUrl: DAEMON_DIST_URL,
      home: home.home,
      clockMs: Date.UTC(2026, 4, 2),
      workspaceId: "ws-1",
      attemptId: setup.attemptId,
      leaseId: setup.leaseId,
      epoch: setup.epoch,
      expectedRevision: loopRevision,
      checkpointId: "cp-crash",
    });
    const barrier = await crash.barrier;
    expect(barrier).toEqual({
      e: "barrier",
      stage: "checkpoint.beforeCommit",
      scope: "checkpoint",
      key: "cp-crash",
    });
    const crashManifest = manifestPath(home.home, setup.loopId, "cp-crash");
    expect(readFileSync(crashManifest).subarray(0, 1).toString("utf8")).toBe("{");
    const exit = await crash.kill();
    expect(exit).toEqual({ code: null, signal: "SIGKILL" });
    expect(crash.stderr()).toBe("");

    const reopened = open(home);
    expect(reopened.health().schemaVersion).toBe(STORE_SCHEMA_VERSION);
    expect(reopened.getCheckpoint("cp-crash")).toBeUndefined();
    expect(reopened.getCheckpointPointer("ws-1")).toEqual(pointerBefore);
    expect(reopened.readReceipt("checkpoint", "cp-crash")).toBeUndefined();
    expect(reopened.readEvents(0, 200).events).toHaveLength(eventsBefore);
    const active = readActiveCheckpoint(reopened, home.home, "ws-1");
    expect(active.checkpoint.checkpointId).toBe("cp-1");
    const cp1 = readCheckpoint(reopened, home.home, "cp-1");
    const tracked = cp1.manifest.files.find((entry) => entry.path === "tracked.txt");
    expect(tracked).toMatchObject({ state: "captured", unstaged: true });
    expect(readCheckpointContent(reopened, home.home, "cp-1", tracked!.ref!))
      .toEqual(Buffer.from("partial work\n"));
    expect(readCheckpoint(reopened, home.home, "cp-base").restorable).toBe(true);
    expect(readFileSync(join(workspace.worktreePath, "tracked.txt"), "utf8")).toBe("partial work\n");
    expect(fixture.snapshotSource()).toEqual(beforeSource);
    expect(readFileSync(crashManifest).length).toBeGreaterThan(0);

    const retried = await writeCheckpoint(reopened, home.home, {
      checkpointId: "cp-crash",
      workspaceId: "ws-1",
      attemptId: setup.attemptId,
      leaseId: setup.leaseId,
      epoch: setup.epoch,
      expectedRevision: loopRevision,
      kind: "checkpoint",
      handoff: { summary: "crash staged" },
      pendingEffects: ["effect-crash"],
    });
    expect(retried.replayed).toBe(false);
    expect(retried.checkpoint.ordinal).toBe(3);
    expect(retried.checkpoint.pendingEffects).toEqual(["effect-crash"]);
    expect(retried.pointer.checkpointId).toBe("cp-crash");
    expect(readCheckpoint(reopened, home.home, "cp-1").checkpoint.checkpointId).toBe("cp-1");
    const retriedUnique = retried.manifest.files.find((entry) => entry.path === "crash-only.txt");
    expect(retriedUnique).toMatchObject({ state: "captured", untracked: true });
    const blobPathValue = blobPath(home.home, setup.loopId, retriedUnique!.digest!);
    const savedBlob = readFileSync(blobPathValue);
    unlinkSync(blobPathValue);
    expect(() => readActiveCheckpoint(reopened, home.home, "ws-1")).toThrowError(
      expect.objectContaining({ name: "CheckpointError", reason: "MISSING_CONTENT" }),
    );
    expect(() => readCheckpoint(reopened, home.home, "cp-crash")).toThrowError(
      expect.objectContaining({ name: "CheckpointError", reason: "MISSING_CONTENT" }),
    );
    expect(readCheckpoint(reopened, home.home, "cp-1").checkpoint.checkpointId).toBe("cp-1");
    expect(readCheckpoint(reopened, home.home, "cp-base").checkpoint.checkpointId).toBe("cp-base");
    writeFileSync(blobPathValue, savedBlob);
    expect(readCheckpoint(reopened, home.home, "cp-crash").checkpoint.checkpointId).toBe("cp-crash");
    expect(fixture.snapshotSource()).toEqual(beforeSource);
  });

  test("interrupted workspace creation reconciles the owned worktree without duplicate effects", async () => {
    const fixture = makeFixture();
    const facts = await readWorkspaceFacts(fixture.projectRoot);
    const home = makeHome();
    const store = open(home);
    const setup = startAndReserve(store, fixture, facts);
    const beforeSource = fixture.snapshotSource();
    store.close();

    const crash = spawnCrashFixture({
      mode: "workspace",
      daemonUrl: DAEMON_DIST_URL,
      home: home.home,
      clockMs: Date.UTC(2026, 4, 3),
      workspaceId: "ws-crash",
      loopId: setup.loopId,
      runId: setup.runId,
    });
    const barrier = await crash.barrier;
    expect(barrier).toEqual({
      e: "barrier",
      stage: "workspace.beforeCommit",
      scope: "workspace",
      key: "ready:ws-crash",
    });
    const worktreePath = join(home.home, "runs", setup.loopId, "worktrees", "ws-crash");
    expect(readFileSync(join(worktreePath, "tracked.txt"), "utf8")).toBe("base tracked\n");
    const exit = await crash.kill();
    expect(exit).toEqual({ code: null, signal: "SIGKILL" });
    expect(crash.stderr()).toBe("");

    const reopened = open(home);
    const pending = reopened.getWorkspace("ws-crash");
    expect(pending).toMatchObject({
      status: "pending",
      branchRef: "refs/heads/looper/ws-crash",
      worktreePath,
      baseSha: facts.baseSha,
    });
    const pendingEvents = reopened.readEvents(0, 100).events.filter(
      (event) => event.type === "workspace.setupPending",
    );
    expect(pendingEvents).toHaveLength(1);
    expect(reopened.readEvents(0, 100).events.some((event) => event.type === "workspace.ready"))
      .toBe(false);

    const ready = await ensureWorkspace(reopened, home.home, {
      workspaceId: "ws-crash",
      loopId: setup.loopId,
      runId: setup.runId,
    });
    expect(ready.status).toBe("ready");
    expect(reopened.getWorkspace("ws-crash")?.status).toBe("ready");
    const listing = await runGit({
      cwd: fixture.projectRoot,
      args: ["worktree", "list", "--porcelain"],
    });
    expect(listing.stdout.split("\n").filter((line) => line.startsWith("worktree "))).toHaveLength(2);
    const head = await runGit({ cwd: worktreePath, args: ["rev-parse", "HEAD"] });
    expect(head.stdout.trim()).toBe(facts.baseSha);
    const branch = await runGit({ cwd: worktreePath, args: ["symbolic-ref", "--short", "HEAD"] });
    expect(branch.stdout.trim()).toBe("looper/ws-crash");
    const readyEvents = reopened.readEvents(0, 100).events.filter(
      (event) => event.type === "workspace.ready",
    );
    expect(readyEvents).toHaveLength(1);
    expect(reopened.readEvents(0, 100).events.filter(
      (event) => event.type === "workspace.setupPending",
    )).toHaveLength(1);
    expect(fixture.snapshotSource()).toEqual(beforeSource);
  });
});
