import { spawnSync } from "node:child_process";
import {
  WorkerMessageGate,
  encodeWorkerMessage,
  identifierSchema,
  type WorkerAbortReason,
  type WorkerAdapter,
  type WorkerAdapterIO,
  type WorkerAssignment,
  type WorkerHandoffInput,
  type WorkerObservation,
  type WorkerToParentMessage,
  type WorkerUsageReport,
} from "@looper/protocol";

export const DEFAULT_DISCONNECT_GRACE_MS = 500;
const MAX_DISCONNECT_GRACE_MS = 60_000;
const ADAPTER_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export interface RunWorkerOptions {
  readonly workerId: string;
  readonly adapter: WorkerAdapter;
  readonly disconnectGraceMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateOptions(options: unknown): {
  readonly workerId: string;
  readonly adapter: WorkerAdapter;
  readonly disconnectGraceMs: number;
} {
  if (
    !isRecord(options) ||
    Object.keys(options).some((key) =>
      key !== "workerId" && key !== "adapter" && key !== "disconnectGraceMs")
  ) {
    throw new TypeError("Invalid worker runtime options");
  }
  if (!identifierSchema.safeParse(options.workerId).success) {
    throw new TypeError("Invalid worker id");
  }
  if (
    !isRecord(options.adapter) ||
    typeof options.adapter.name !== "string" ||
    !ADAPTER_NAME.test(options.adapter.name) ||
    typeof options.adapter.run !== "function"
  ) {
    throw new TypeError("Invalid worker adapter");
  }
  if (
    (options.adapter.abort !== undefined && typeof options.adapter.abort !== "function") ||
    (options.adapter.dispose !== undefined && typeof options.adapter.dispose !== "function")
  ) {
    throw new TypeError("Invalid worker adapter");
  }
  const grace = options.disconnectGraceMs ?? DEFAULT_DISCONNECT_GRACE_MS;
  if (
    typeof grace !== "number" || !Number.isSafeInteger(grace) ||
    grace < 1 || grace > MAX_DISCONNECT_GRACE_MS
  ) {
    throw new TypeError("Invalid worker disconnect grace");
  }
  return {
    workerId: options.workerId as string,
    adapter: options.adapter as unknown as WorkerAdapter,
    disconnectGraceMs: grace,
  };
}


function isOwnDedicatedProcessGroupLeader(): boolean {
  for (const binary of ["/bin/ps", "/usr/bin/ps"]) {
    let result;
    try {
      result = spawnSync(binary, [
        "-p", String(process.pid), "-o", "pid=,pgid=",
      ], {
        encoding: "utf8",
        env: { LC_ALL: "C", PATH: "/usr/bin:/bin" },
        maxBuffer: 4096,
        timeout: 1_500,
      });
    } catch {
      continue;
    }
    if (result.error !== undefined || result.status !== 0 || typeof result.stdout !== "string") {
      continue;
    }
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(result.stdout.trim());
    if (match === null) continue;
    const pid = Number(match[1]);
    const pgid = Number(match[2]);
    return Number.isSafeInteger(pid) && Number.isSafeInteger(pgid) &&
      pid === process.pid && pgid === pid && pid > 1;
  }
  return false;
}

/**
 * Disconnect containment: only a verified dedicated group leader may signal
 * its own group. Shared or unverified groups fall back to plain process exit.
 */
function exitWithOwnGroupContainment(exitCode: number): never {
  try {
    if (isOwnDedicatedProcessGroupLeader()) {
      try {
        process.kill(-process.pid, "SIGKILL");
      } catch {
        // Fall through to process exit if the group is already gone.
      }
    }
  } catch {
    // Never signal an unverified process group.
  }
  process.exit(exitCode);
}

function errorFrom(error: unknown, fallback: string): Error {
  return error instanceof Error ? error : new Error(fallback);
}

/**
 * Runs one assignment against a child adapter over the parent IPC channel.
 * Returns the process exit code after the final settlement frame is flushed.
 */
export async function runWorker(options: RunWorkerOptions): Promise<number> {
  const { workerId, adapter, disconnectGraceMs } = validateOptions(options);
  if (typeof process.send !== "function" || !process.connected) {
    throw new Error("Worker IPC channel unavailable");
  }
  const gate = new WorkerMessageGate({ sender: "daemon", workerId });
  const abortController = new AbortController();
  let sequence = 0;
  let assignment: WorkerAssignment | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let runStarted = false;
  let finished = false;
  let disconnectHandled = false;
  let abortReason: WorkerAbortReason | undefined;
  let resolveExit!: (code: number) => void;
  const exitPromise = new Promise<number>((resolvePromise) => {
    resolveExit = resolvePromise;
  });

  const clearHeartbeat = (): void => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const encodeNext = (build: (sequence: number) => WorkerToParentMessage): string => {
    const next = sequence + 1;
    const frame = build(next);
    const encoded = encodeWorkerMessage(frame, "worker");
    sequence = next;
    return encoded;
  };

  const sendRaw = (
    encoded: string,
    callback?: (error: Error | null) => void,
  ): void => {
    if (!process.connected || typeof process.send !== "function") {
      throw new Error("Worker IPC channel unavailable");
    }
    try {
      process.send(encoded, (error: Error | null) => {
        if (callback !== undefined) callback(error);
        else if (error && !finished) void disconnectShutdown();
      });
    } catch (error) {
      throw errorFrom(error, "Worker IPC send failed");
    }
  };

  const send = (build: (sequence: number) => WorkerToParentMessage): void => {
    const encoded = encodeNext(build);
    sendRaw(encoded);
  };

  const sendAndWait = (
    build: (sequence: number) => WorkerToParentMessage,
  ): Promise<void> => {
    return new Promise<void>((resolvePromise, rejectPromise) => {
      let encoded: string;
      try {
        encoded = encodeNext(build);
      } catch (error) {
        rejectPromise(errorFrom(error, "Worker settlement encoding failed"));
        return;
      }
      try {
        sendRaw(encoded, (error) => {
          if (error) rejectPromise(error);
          else resolvePromise();
        });
      } catch (error) {
        rejectPromise(errorFrom(error, "Worker settlement send failed"));
      }
    });
  };

  const disconnectShutdown = async (): Promise<void> => {
    if (disconnectHandled || finished) return;
    disconnectHandled = true;
    finished = true;
    clearHeartbeat();
    abortReason ??= "daemon_shutdown";
    abortController.abort("daemon_shutdown");
    const forceExit = setTimeout(() => exitWithOwnGroupContainment(1), disconnectGraceMs);
    try {
      try {
        await Promise.resolve().then(() => adapter.abort?.("daemon_shutdown"));
      } catch {
        // Cleanup must continue on adapter failure.
      }
      try {
        await Promise.resolve().then(() => adapter.dispose?.());
      } catch {
        // Disconnect still terminates the process.
      }
    } finally {
      clearTimeout(forceExit);
      exitWithOwnGroupContainment(1);
    }
  };

  const finish = async (claim: "completed" | "failed" | "aborted", code: number): Promise<void> => {
    if (finished) return;
    finished = true;
    clearHeartbeat();
    const current = assignment;
    if (current !== undefined && process.connected && typeof process.send === "function") {
      try {
        await sendAndWait((next) => ({
          v: 1,
          kind: "settled",
          sequence: next,
          workerId,
          assignmentId: current.assignmentId,
          attemptId: current.attemptId,
          epoch: current.epoch,
          claim,
        }));
      } catch {
        // The daemon may already have terminated the worker.
      }
      try {
        if (process.connected && typeof process.disconnect === "function") {
          process.disconnect();
        }
      } catch {
        // Channel closure is best effort after the final frame.
      }
    }
    resolveExit(code);
  };

  const failClosed = (): void => {
    if (disconnectHandled || finished) return;
    disconnectHandled = true;
    finished = true;
    clearHeartbeat();
    abortReason ??= "protocol_error";
    abortController.abort("protocol_error");
    const forceExit = setTimeout(() => exitWithOwnGroupContainment(1), disconnectGraceMs);
    void (async () => {
      try {
        try {
          await Promise.resolve().then(() => adapter.abort?.("protocol_error"));
        } catch {
          // Ignore adapter cleanup failure on protocol rejection.
        }
        try {
          await Promise.resolve().then(() => adapter.dispose?.());
        } catch {
          // Ignore dispose failure on protocol rejection.
        }
      } finally {
        clearTimeout(forceExit);
        try {
          process.disconnect?.();
        } catch {
          // Channel may already be closed.
        }
        exitWithOwnGroupContainment(1);
      }
    })();
    resolveExit(1);
  };

  const handleAbort = (reason: WorkerAbortReason): void => {
    if (finished) return;
    abortReason = reason;
    clearHeartbeat();
    abortController.abort(reason);
    try {
      const result = adapter.abort?.(reason);
      if (result !== undefined && typeof (result as Promise<void>).then === "function") {
        void Promise.resolve(result).catch(() => undefined);
      }
    } catch {
      // Adapter abort failures remain bounded by the daemon deadline.
    }
  };

  const runAssignment = (message: {
    readonly assignment: WorkerAssignment;
    readonly heartbeatIntervalMs: number;
  }): void => {
    const current = message.assignment;
    assignment = current;
    const io: WorkerAdapterIO = {
      workerId,
      assignment: current,
      signal: abortController.signal,
      sendObservation(observation: WorkerObservation): void {
        if (finished || disconnectHandled) throw new Error("Worker is not accepting observations");
        send((next) => ({
          v: 1,
          kind: "observation",
          sequence: next,
          workerId,
          assignmentId: current.assignmentId,
          attemptId: current.attemptId,
          epoch: current.epoch,
          observation,
        }));
      },
      sendUsage(report: WorkerUsageReport): void {
        if (finished || disconnectHandled) throw new Error("Worker is not accepting usage");
        send((next) => ({
          v: 1,
          kind: "usage",
          sequence: next,
          workerId,
          assignmentId: current.assignmentId,
          attemptId: current.attemptId,
          epoch: current.epoch,
          ...report,
        }));
      },
      sendHandoff(handoff: WorkerHandoffInput, pendingEffects?: readonly string[]): void {
        if (finished || disconnectHandled) throw new Error("Worker is not accepting handoffs");
        send((next) => ({
          v: 1,
          kind: "handoff",
          sequence: next,
          workerId,
          assignmentId: current.assignmentId,
          attemptId: current.attemptId,
          epoch: current.epoch,
          handoff,
          ...(pendingEffects === undefined ? {} : { pendingEffects: [...pendingEffects] }),
        }));
      },
    };
    const heartbeat = (): void => {
      if (finished || disconnectHandled || abortReason !== undefined) return;
      try {
        send((next) => ({
          v: 1,
          kind: "heartbeat",
          sequence: next,
          workerId,
          assignmentId: current.assignmentId,
          attemptId: current.attemptId,
          epoch: current.epoch,
        }));
      } catch {
        void disconnectShutdown();
      }
    };
    heartbeat();
    heartbeatTimer = setInterval(heartbeat, message.heartbeatIntervalMs);
    void Promise.resolve()
      .then(() => adapter.run(current, io))
      .then(
        () => {
          if (abortReason !== undefined) return finish("aborted", 0);
          return finish("completed", 0);
        },
        () => {
          if (abortReason !== undefined) return finish("aborted", 0);
          return finish("failed", 1);
        },
      );
  };

  process.on("message", (raw: unknown) => {
    if (finished || disconnectHandled) return;
    let accepted;
    try {
      accepted = gate.push(raw);
    } catch {
      failClosed();
      return;
    }
    if (accepted.duplicate) return;
    if (accepted.message.kind === "assign") {
      if (runStarted) {
        failClosed();
        return;
      }
      runStarted = true;
      runAssignment(accepted.message);
      return;
    }
    if (accepted.message.kind === "abort") {
      handleAbort(accepted.message.reason);
    }
  });
  process.on("disconnect", () => {
    void disconnectShutdown();
  });

  try {
    const ready = encodeNext((next) => ({
      v: 1,
      kind: "ready",
      sequence: next,
      workerId,
      adapter: adapter.name,
    }));
    sendRaw(ready);
  } catch {
    return 1;
  }
  return await exitPromise;
}
