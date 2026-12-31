import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ConfigError, resolveConfig, type ResolvedConfig } from "./config.js";
import { DaemonError } from "./owner.js";
import { startDaemon, type DaemonHandle } from "./server.js";

const EXIT_OK = 0;
const EXIT_USAGE = 2;
const EXIT_OWNER = 3;
const EXIT_UNSAFE = 4;
const EXIT_STORAGE = 5;
const EXIT_STARTUP = 6;

class ArgumentError extends Error {
  constructor() {
    super("Invalid daemon arguments");
    this.name = "ArgumentError";
  }
}

interface ForegroundArguments {
  readonly instance: "stable" | "dev" | "test";
  readonly home: string | undefined;
}

function parseArguments(argv: readonly string[]): ForegroundArguments {
  let instance: string | undefined;
  let home: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--instance" || argument === "--home") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new ArgumentError();
      index += 1;
      if (argument === "--instance") {
        if (instance !== undefined) throw new ArgumentError();
        instance = value;
      } else {
        if (home !== undefined) throw new ArgumentError();
        home = value;
      }
    } else {
      throw new ArgumentError();
    }
  }
  if (instance !== "stable" && instance !== "dev" && instance !== "test") {
    throw new ArgumentError();
  }
  if (home !== undefined && (!home.startsWith("/") || home.includes("\0"))) {
    throw new ArgumentError();
  }
  return { instance, home };
}

function writeEvent(event: Record<string, unknown>): void {
  try {
    process.stderr.write(`${JSON.stringify(event)}\n`);
  } catch {
    // Diagnostics must not change the lifecycle outcome.
  }
}

function classifyFailure(error: unknown): {
  readonly exitCode: number;
  readonly code: string;
  readonly message: string;
} {
  if (error instanceof ArgumentError) {
    return { exitCode: EXIT_USAGE, code: "INVALID_ARGUMENT", message: error.message };
  }
  if (error instanceof ConfigError) {
    return { exitCode: EXIT_USAGE, code: "INVALID_CONFIG", message: "Invalid daemon configuration" };
  }
  if (error instanceof DaemonError) {
    if (error.code === "INVALID_CONFIG") {
      return { exitCode: EXIT_USAGE, code: error.code, message: error.message };
    }
    if (error.code === "OWNER_BUSY" || error.code === "OWNER_FAILED") {
      return { exitCode: EXIT_OWNER, code: error.code, message: error.message };
    }
    if (
      error.code === "UNSAFE_HOME" || error.code === "UNSAFE_PERMISSIONS" ||
      error.code === "SOCKET_PATH_TOO_LONG" || error.code === "UNSAFE_SOCKET_PATH" ||
      error.code === "LIVE_SOCKET" || error.code === "SOCKET_PREPARE_FAILED"
    ) {
      return { exitCode: EXIT_UNSAFE, code: error.code, message: error.message };
    }
    if (
      error.code === "STORE_SCHEMA_NEWER" || error.code === "STORE_MIGRATION_FAILED" ||
      error.code === "STORE_FAILED"
    ) {
      return { exitCode: EXIT_STORAGE, code: error.code, message: error.message };
    }
    return { exitCode: EXIT_STARTUP, code: error.code, message: error.message };
  }
  return { exitCode: EXIT_STARTUP, code: "INTERNAL", message: "Daemon failed" };
}

export async function runForeground(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  let args: ForegroundArguments;
  try {
    args = parseArguments(argv);
  } catch (error) {
    const failure = classifyFailure(error);
    writeEvent({ event: "daemon.error", code: failure.code, message: failure.message });
    return failure.exitCode;
  }

  let config: ResolvedConfig;
  try {
    const env = process.env.LOOPER_HOME === undefined
      ? {}
      : { LOOPER_HOME: process.env.LOOPER_HOME };
    config = resolveConfig({
      instance: args.instance,
      ...(args.home === undefined ? {} : { home: args.home }),
      env,
    });
  } catch (error) {
    const failure = classifyFailure(error);
    writeEvent({ event: "daemon.error", code: failure.code, message: failure.message });
    return failure.exitCode;
  }

  const controller = new AbortController();
  let stoppedResolve!: () => void;
  const stopped = new Promise<void>((resolveStop) => {
    stoppedResolve = resolveStop;
  });
  let signaled = false;
  const onSignal = (): void => {
    signaled = true;
    controller.abort();
    stoppedResolve();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  let handle: DaemonHandle | undefined;
  try {
    try {
      handle = await startDaemon(config, { signal: controller.signal });
    } catch (error) {
      if (signaled || (error instanceof DaemonError && error.code === "ABORTED")) {
        writeEvent({ event: "daemon.stopped", reason: "signal" });
        return EXIT_OK;
      }
      const failure = classifyFailure(error);
      writeEvent({ event: "daemon.error", code: failure.code, message: failure.message });
      return failure.exitCode;
    }

    const status = handle.status();
    writeEvent({
      event: "daemon.ready",
      version: status.version,
      home: status.home,
      socket: handle.socketPath,
      instance: status.installation.instance,
      installationId: status.installation.installationId,
      pid: process.pid,
    });
    if (!signaled) await stopped;
    await handle.close();
    writeEvent({ event: "daemon.stopped", reason: signaled ? "signal" : "stopped" });
    return EXIT_OK;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

const invokedPath = process.argv[1] === undefined
  ? undefined
  : pathToFileURL(resolve(process.argv[1])).href;
if (invokedPath === import.meta.url) {
  void runForeground()
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      writeEvent({ event: "daemon.error", code: "INTERNAL", message: "Daemon failed" });
      process.exitCode = EXIT_STARTUP;
    });
}
