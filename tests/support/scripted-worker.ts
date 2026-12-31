import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { WorkerAssignment } from "@looper/protocol";
import type {
  captureOwnedProcessGroup, forkWorker, inspectOwnedProcessGroup,
  signalOwnedProcessGroup, terminateOwnedProcessGroup, WorkerError,
} from "@looper/daemon";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const WORKER_VERSION = "0.0.0";

export type RawScriptedMode =
  | "silent"
  | "late-abort"
  | "duplicate"
  | "wrong-direction"
  | "malformed"
  | "oversize"
  | "wrong-epoch"
  | "wrong-assignment"
  | "disconnect";

export type ScriptedScenario =
  | {
    readonly kind: "complete";
    readonly observation?: string;
    readonly handoffSummary?: string;
  }
  | { readonly kind: "cooperative" }
  | {
    readonly kind: "stuck";
    readonly spawnDescendant?: boolean;
    readonly ignoreAbort?: boolean;
  }
  | {
    readonly kind: "disconnect";
    readonly spawnDescendant?: boolean;
    readonly cleanup?: "none" | "throw" | "hang" | "kill";
  }
  | { readonly kind: "raw"; readonly mode: RawScriptedMode };

export interface ScriptedWorkerFixtureOptions {
  readonly scenario: ScriptedScenario;
  readonly manifest?: "full" | "legacy";
}

export interface FixtureWorkers {
  readonly forkWorker: typeof forkWorker;
  readonly WorkerError: typeof WorkerError;
  readonly captureOwnedProcessGroup: typeof captureOwnedProcessGroup;
  readonly inspectOwnedProcessGroup: typeof inspectOwnedProcessGroup;
  readonly signalOwnedProcessGroup: typeof signalOwnedProcessGroup;
  readonly terminateOwnedProcessGroup: typeof terminateOwnedProcessGroup;
}

export interface DaemonHarnessScript {
  readonly scriptPath: string;
  readonly markerPath: string;
  readonly errorPath: string;
}

export interface ScriptedWorkerFixture {
  readonly root: string;
  readonly worktree: string;
  readonly home: string;
  readonly barrierDir: string;
  readonly packagesDir: string;
  readonly manifestPath: string;
  readonly workerEntry: string;
  readonly workerPackagePath: string;
  readonly daemonWorkersUrl: string;
  readonly pidFile: string;
  readonly descendantPidFile: string;
  readonly recordFile: string;
  readonly scenario: ScriptedScenario;
  writeManifest(value: unknown): void;
  waitBarrier(name: string, timeoutMs?: number): Promise<void>;
  releaseBarrier(name: string): void;
  readPid(timeoutMs?: number): Promise<number>;
  readDescendantPid(timeoutMs?: number): Promise<number>;
  readRecord(timeoutMs?: number): Promise<Record<string, unknown>>;
  createHarnessScript(options: {
    readonly assignment: WorkerAssignment;
    readonly workerId?: string;
    readonly heartbeatTimeoutMs?: number;
    readonly deadlineMs?: number;
  }): DaemonHarnessScript;
  dispose(): void;
}

export async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
  intervalMs = 5,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, intervalMs);
    });
  }
}

export function makeWorkerAssignment(
  fixture: ScriptedWorkerFixture,
  overrides: Partial<WorkerAssignment> = {},
): WorkerAssignment {
  return {
    assignmentId: "assignment-1",
    loopId: "loop-1",
    runId: "run-1",
    taskId: "task-1",
    attemptId: "attempt-1",
    leaseId: "lease-1",
    reservationId: "reservation-1",
    epoch: 1,
    role: "worker",
    cwd: fixture.worktree,
    model: { provider: "test", model: "scripted-model" },
    limits: {
      maxIterations: 10,
      maxToolCalls: 100,
      maxDurationMs: 30_000,
      maxCostMicros: 100_000,
    },
    context: {
      goal: "Exercise the fenced worker process boundary",
      instructions: ["Stay inside the assigned worktree"],
      acceptance: [{ id: "A1", statement: "Worker boundary behaves deterministically" }],
      handoff: null,
    },
    ...overrides,
  };
}

function writeFixtureFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { encoding: "utf8", mode: 0o644 });
}

function writeFixtureJson(path: string, value: unknown): void {
  writeFixtureFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

const BARRIER_HELPERS = [
  'function barrierPath(name, suffix) { return join(config.barrierDir, name + suffix); }',
  'function signalBarrier(name) { writeFileSync(barrierPath(name, ".entered"), "1"); }',
  'async function waitBarrierRelease(name, timeoutMs = 30000) {',
  '  const deadline = Date.now() + timeoutMs;',
  '  while (!existsSync(barrierPath(name, ".release"))) {',
  '    if (Date.now() > deadline) throw new Error("barrier timeout");',
  '    await new Promise((resolve) => setTimeout(resolve, 10));',
  '  }',
  '}',
].join("\n");

function runtimeScript(config: unknown): string {
  return [
    'import { spawn } from "node:child_process";',
    'import { existsSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { runWorker } from "./runtime.js";',
    `const config = ${JSON.stringify(config)};`,
    BARRIER_HELPERS,
    'const scenario = config.scenario;',
    'let descendant;',
    'function spawnDescendant() {',
    '  return new Promise((resolve, reject) => {',
    '    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
    '    child.once("spawn", () => {',
    '      if (child.pid !== undefined) writeFileSync(config.descendantPidFile, String(child.pid));',
    '      resolve(child);',
    '    });',
    '    child.once("error", reject);',
    '  });',
    '}',
    'writeFileSync(config.pidFile, String(process.pid));',
    'const adapter = {',
    '  name: "scripted",',
    '  async run(assignment, io) {',
    '    writeFileSync(config.recordFile, JSON.stringify({',
    '      cwd: process.cwd(),',
    '      env: Object.keys(process.env).sort(),',
    '      home: process.env.HOME,',
    '      workerId: process.env.LOOPER_WORKER_ID,',
    '      execArgv: process.execArgv,',
    '      argv: process.argv,',
    '      role: assignment.role,',
    '      loopId: assignment.loopId,',
    '      attemptId: assignment.attemptId,',
    '      epoch: assignment.epoch,',
    '      goal: assignment.context.goal,',
    '    }));',
    '    if (scenario.kind === "complete") {',
    '      io.sendObservation({ type: "progress", summary: scenario.observation ?? "scripted progress" });',
    '      io.sendUsage({',
    '        providerAttemptId: "provider-attempt-1",',
    '        usage: { iterations: 1, toolCalls: 2, durationMs: 25, costMicros: 42 },',
    '        certainty: "exact",',
    '        final: true,',
    '      });',
    '      io.sendHandoff({ summary: scenario.handoffSummary ?? "scripted handoff" });',
    '      return;',
    '    }',
    '    if (scenario.kind === "cooperative") {',
    '      signalBarrier("assigned");',
    '      await new Promise((resolve) => {',
    '        if (io.signal.aborted) resolve();',
    '        else io.signal.addEventListener("abort", () => resolve(), { once: true });',
    '      });',
    '      signalBarrier("stopped");',
    '      return;',
    '    }',
    '    if (scenario.kind === "stuck" || scenario.kind === "disconnect") {',
    '      if (scenario.spawnDescendant !== false) descendant = await spawnDescendant();',
    '      signalBarrier("running");',
    '      await new Promise(() => {});',
    '    }',
    '  },',
    '  abort() {',
    '    if (scenario.kind === "cooperative") signalBarrier("abortReceived");',
    '    if (scenario.kind === "stuck" && scenario.ignoreAbort !== false) return;',
    '    if (scenario.kind === "disconnect") {',
    '      const cleanup = scenario.cleanup ?? "none";',
    '      if (cleanup === "hang") return new Promise(() => {});',
    '      if (cleanup === "throw") throw new Error("cleanup failure");',
    '      if (cleanup === "kill" && descendant !== undefined) {',
    '        try { descendant.kill("SIGKILL"); } catch {}',
    '      }',
    '    }',
    '  },',
    '  dispose() {',
    '    if (scenario.kind === "disconnect") {',
    '      const cleanup = scenario.cleanup ?? "none";',
    '      if (cleanup === "hang") return new Promise(() => {});',
    '      if (cleanup === "throw") throw new Error("cleanup failure");',
    '      if (cleanup === "kill" && descendant !== undefined) {',
    '        try { descendant.kill("SIGKILL"); } catch {}',
    '      }',
    '    } else if (descendant !== undefined) {',
    '      try { descendant.kill("SIGKILL"); } catch {}',
    '    }',
    '  },',
    '};',
    'const code = await runWorker({ workerId: process.env.LOOPER_WORKER_ID, adapter });',
    'process.exitCode = code;',
  ].join("\n");
}

function rawScript(config: unknown): string {
  return [
    'import { existsSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'import {',
    '  MAX_WORKER_MESSAGE_BYTES, decodeWorkerMessage, encodeWorkerMessage,',
    '} from "@looper/protocol";',
    `const config = ${JSON.stringify(config)};`,
    BARRIER_HELPERS,
    'const workerId = process.env.LOOPER_WORKER_ID;',
    'const mode = config.scenario.mode;',
    'let sequence = 0;',
    'let assignment;',
    'let ready = false;',
    'function nextSequence() { sequence += 1; return sequence; }',
    'function sendEncoded(encoded) {',
    '  return new Promise((resolve) => {',
    '    if (typeof process.send !== "function") { resolve(false); return; }',
    '    try {',
    '      process.send(encoded, (error) => resolve(!error));',
    '    } catch { resolve(false); }',
    '  });',
    '}',
    'function sendFrame(frame) {',
    '  return sendEncoded(encodeWorkerMessage(frame, "worker"));',
    '}',
    'function binding() {',
    '  return {',
    '    workerId,',
    '    assignmentId: assignment.assignmentId,',
    '    attemptId: assignment.attemptId,',
    '    epoch: assignment.epoch,',
    '  };',
    '}',
    'function sendReady() {',
    '  return sendFrame({ v: 1, kind: "ready", sequence: nextSequence(), workerId, adapter: "scripted-raw" });',
    '}',
    'writeFileSync(config.pidFile, String(process.pid));',
    'const keepAlive = setInterval(() => {}, 1000);',
    'void keepAlive;',
    'process.on("message", (raw) => {',
    '  let message;',
    '  try { message = decodeWorkerMessage(raw, "daemon"); } catch { return; }',
    '  if (message.kind === "assign") {',
    '    assignment = message.assignment;',
    '    if (mode === "late-abort") signalBarrier("assigned");',
    '    void onAssign();',
    '    return;',
    '  }',
    '  if (message.kind === "abort") {',
    '    void onAbort();',
    '  }',
    '});',
    'async function onAssign() {',
    '  if (mode === "silent") return;',
    '  if (mode === "disconnect") {',
    '    try { process.disconnect(); } catch {}',
    '    return;',
    '  }',
    '  if (mode === "wrong-direction") {',
    '    const frame = { v: 1, kind: "abort", sequence: nextSequence(), ...binding(), reason: "user" };',
    '    await sendEncoded(encodeWorkerMessage(frame, "daemon"));',
    '    return;',
    '  }',
    '  if (mode === "wrong-epoch") {',
    '    await sendFrame({ v: 1, kind: "heartbeat", sequence: nextSequence(), ...binding(), epoch: assignment.epoch + 1 });',
    '    return;',
    '  }',
    '  if (mode === "wrong-assignment") {',
    '    await sendFrame({ v: 1, kind: "heartbeat", sequence: nextSequence(), ...binding(), assignmentId: "other-assignment" });',
    '    return;',
    '  }',
    '  if (mode === "duplicate") {',
    '    const settled = encodeWorkerMessage({',
    '      v: 1, kind: "settled", sequence: nextSequence(), ...binding(), claim: "completed",',
    '    }, "worker");',
    '    const usage = encodeWorkerMessage({',
    '      v: 1, kind: "usage", sequence: nextSequence(), ...binding(),',
    '      providerAttemptId: "provider-attempt-1",',
    '      usage: { iterations: 1, toolCalls: 1, durationMs: 5, costMicros: 10 },',
    '      certainty: "exact", final: true,',
    '    }, "worker");',
    '    await sendEncoded(settled);',
    '    await sendEncoded(settled);',
    '    await sendEncoded(usage);',
    '    await sendEncoded(usage);',
    '    await sendFrame({',
    '      v: 1, kind: "settled", sequence: nextSequence(), ...binding(), claim: "failed",',
    '    });',
    '    process.exit(0);',
    '  }',
    '}',
    'async function onAbort() {',
    '  if (mode !== "late-abort") return;',
    '  signalBarrier("aborting");',
    '  const lateUsage = encodeWorkerMessage({',
    '    v: 1, kind: "usage", sequence: nextSequence(), ...binding(),',
    '    providerAttemptId: "provider-attempt-late",',
    '    usage: { iterations: 9, toolCalls: 9, durationMs: 9, costMicros: 9 },',
    '    certainty: "exact", final: true, decision: "release",',
    '  }, "worker");',
    '  await sendEncoded(lateUsage);',
    '  await sendEncoded(lateUsage);',
    '  await sendFrame({',
    '    v: 1, kind: "heartbeat", sequence: nextSequence(), workerId,',
    '    assignmentId: assignment.assignmentId, attemptId: assignment.attemptId,',
    '    epoch: assignment.epoch + 1,',
    '  });',
    '  await sendFrame({',
    '    v: 1, kind: "handoff", sequence: nextSequence(), ...binding(),',
    '    handoff: { summary: "late handoff" }, pendingEffects: ["effect-late"],',
    '  });',
    '  await sendFrame({ v: 1, kind: "settled", sequence: nextSequence(), ...binding(), claim: "completed" });',
    '  signalBarrier("lateSent");',
    '  await waitBarrierRelease("allowExit");',
    '  process.exit(0);',
    '}',
    'if (mode === "malformed") {',
    '  await sendReady();',
    '  if (typeof process.send === "function") process.send("{not-json");',
    '} else if (mode === "oversize") {',
    '  await sendReady();',
    '  const huge = JSON.stringify({',
    '    v: 1, kind: "ready", sequence: 2, workerId, adapter: "x",',
    '    pad: "a".repeat(MAX_WORKER_MESSAGE_BYTES + 64),',
    '  });',
    '  if (typeof process.send === "function") process.send(huge);',
    '} else {',
    '  await sendReady();',
    '}',
    'if (mode === "late-abort") signalBarrier("ready");',
  ].join("\n");
}

export function createScriptedWorkerFixture(
  options: ScriptedWorkerFixtureOptions,
): ScriptedWorkerFixture {
  const root = realpathSync.native(mkdtempSync(join("/tmp", "looper-worker-")));
  const packagesDir = join(root, "packages");
  const cliDir = join(packagesDir, "cli");
  const daemonDir = join(packagesDir, "daemon");
  const workerDir = join(packagesDir, "worker");
  const worktree = join(root, "worktree");
  const home = join(root, "home");
  const barrierDir = join(root, "barriers");
  const pidFile = join(root, "worker.pid");
  const descendantPidFile = join(root, "descendant.pid");
  const recordFile = join(root, "record.json");
  const manifestPath = join(cliDir, "dist", "build-manifest.json");
  const workerEntry = join(workerDir, "dist", "main.js");
  const workerPackagePath = join(workerDir, "package.json");
  try {
    for (const dir of [
      join(cliDir, "dist"), join(daemonDir, "dist"), join(workerDir, "dist"),
      worktree, home, barrierDir,
    ]) {
      mkdirSync(dir, { recursive: true, mode: 0o755 });
    }
    writeFixtureJson(join(cliDir, "package.json"), {
      name: "@looper/cli", version: WORKER_VERSION, private: true, type: "module",
    });
    writeFixtureJson(join(daemonDir, "package.json"), {
      name: "@looper/daemon", version: WORKER_VERSION, private: true, type: "module",
    });
    writeFixtureJson(join(workerDir, "package.json"), {
      name: "@looper/worker", version: WORKER_VERSION, private: true, type: "module",
    });
    writeFixtureFile(join(cliDir, "dist", "main.js"), "export {};\n");
    writeFixtureFile(join(daemonDir, "dist", "main.js"), "export {};\n");
    copyFileSync(
      join(ROOT, "packages", "daemon", "dist", "workers.js"),
      join(daemonDir, "dist", "workers.js"),
    );
    copyFileSync(
      join(ROOT, "packages", "daemon", "dist", "deadlines.js"),
      join(daemonDir, "dist", "deadlines.js"),
    );
    copyFileSync(
      join(ROOT, "packages", "worker", "dist", "runtime.js"),
      join(workerDir, "dist", "runtime.js"),
    );
    symlinkSync(
      join(ROOT, "packages", "daemon", "node_modules"),
      join(daemonDir, "node_modules"),
      "dir",
    );
    symlinkSync(
      join(ROOT, "packages", "worker", "node_modules"),
      join(workerDir, "node_modules"),
      "dir",
    );
    const config = {
      scenario: options.scenario,
      barrierDir,
      pidFile,
      descendantPidFile,
      recordFile,
    };
    const script = options.scenario.kind === "raw"
      ? rawScript(config)
      : runtimeScript(config);
    writeFixtureFile(workerEntry, script);
    const entries = {
      cli: { name: "@looper/cli", version: WORKER_VERSION, path: "main.js" },
      daemon: {
        name: "@looper/daemon", version: WORKER_VERSION,
        path: "../../daemon/dist/main.js",
      },
      ...(options.manifest === "legacy"
        ? {}
        : {
          worker: {
            name: "@looper/worker", version: WORKER_VERSION,
            path: "../../worker/dist/main.js",
          },
        }),
    };
    writeFixtureJson(manifestPath, {
      manifestVersion: 1, version: WORKER_VERSION, entries,
    });
    const fixture: ScriptedWorkerFixture = {
      root,
      worktree,
      home,
      barrierDir,
      packagesDir,
      manifestPath,
      workerEntry,
      workerPackagePath,
      daemonWorkersUrl: pathToFileURL(join(daemonDir, "dist", "workers.js")).href,
      pidFile,
      descendantPidFile,
      recordFile,
      scenario: options.scenario,
      writeManifest(value: unknown): void {
        writeFixtureJson(manifestPath, value);
      },
      async waitBarrier(name: string, timeoutMs = 5_000): Promise<void> {
        await waitForCondition(
          () => existsSync(join(barrierDir, `${name}.entered`)),
          timeoutMs,
          `barrier ${name}`,
        );
      },
      releaseBarrier(name: string): void {
        writeFileSync(join(barrierDir, `${name}.release`), "1");
      },
      async readPid(timeoutMs = 5_000): Promise<number> {
        return await waitForPid(pidFile, timeoutMs);
      },
      async readDescendantPid(timeoutMs = 5_000): Promise<number> {
        return await waitForPid(descendantPidFile, timeoutMs);
      },
      async readRecord(timeoutMs = 5_000): Promise<Record<string, unknown>> {
        let parsed: Record<string, unknown> | undefined;
        await waitForCondition(() => {
          if (!existsSync(recordFile)) return false;
          try {
            const value = JSON.parse(readFileSync(recordFile, "utf8")) as unknown;
            if (typeof value === "object" && value !== null && !Array.isArray(value)) {
              parsed = value as Record<string, unknown>;
              return true;
            }
          } catch {
            // The worker may still be writing the record.
          }
          return false;
        }, timeoutMs, "worker record");
        return parsed!;
      },
      createHarnessScript(harnessOptions): DaemonHarnessScript {
        const scriptPath = join(root, "daemon-harness.mjs");
        const markerPath = join(root, "harness.marker.json");
        const errorPath = join(root, "harness.error.txt");
        const harnessConfig = {
          daemonWorkersUrl: fixture.daemonWorkersUrl,
          workerId: harnessOptions.workerId ?? "worker-1",
          assignment: harnessOptions.assignment,
          home,
          heartbeatTimeoutMs: harnessOptions.heartbeatTimeoutMs ?? 5_000,
          deadlineMs: harnessOptions.deadlineMs ?? 30_000,
          markerPath,
          errorPath,
        };
        const source = [
          `import { forkWorker } from ${JSON.stringify(harnessConfig.daemonWorkersUrl)};`,
          'import { writeFileSync } from "node:fs";',
          `const config = ${JSON.stringify(harnessConfig)};`,
          'try {',
          '  const handle = forkWorker({',
          '    workerId: config.workerId,',
          '    assignment: config.assignment,',
          '    environment: { home: config.home, tmpdir: "/tmp", path: "/usr/bin:/bin", lang: "C" },',
          '    handshakeTimeoutMs: 5000,',
          '    heartbeatIntervalMs: 20,',
          '    heartbeatTimeoutMs: config.heartbeatTimeoutMs,',
          '    deadlineMs: config.deadlineMs,',
          '    abortGraceMs: 1000,',
          '    terminationTimeoutMs: 1500,',
          '  });',
          '  writeFileSync(config.markerPath, JSON.stringify({ pid: handle.pid }));',
          '} catch (error) {',
          '  writeFileSync(config.errorPath, error instanceof Error ? error.message : "error");',
          '  process.exitCode = 1;',
          '}',
          'setInterval(() => {}, 1000);',
        ].join("\n");
        writeFixtureFile(scriptPath, source);
        return { scriptPath, markerPath, errorPath };
      },
      dispose(): void {
        rmSync(root, { recursive: true, force: true });
      },
    };
    return fixture;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

async function waitForPid(file: string, timeoutMs: number): Promise<number> {
  let pid: number | undefined;
  await waitForCondition(() => {
    if (!existsSync(file)) return false;
    const text = readFileSync(file, "utf8").trim();
    if (!/^\d+$/.test(text)) return false;
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value < 1) return false;
    pid = value;
    return true;
  }, timeoutMs, `pid file ${file}`);
  return pid!;
}

export async function loadFixtureWorkers(
  fixture: ScriptedWorkerFixture,
): Promise<FixtureWorkers> {
  return await import(fixture.daemonWorkersUrl) as unknown as FixtureWorkers;
}
