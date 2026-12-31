import { spawn, type ChildProcess } from "node:child_process";
import {
  mkdirSync, mkdtempSync, realpathSync, rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig, type ResolvedConfig } from "@looper/daemon";

export const DAEMON_ENTRY = fileURLToPath(
  new URL("../../packages/daemon/dist/main.js", import.meta.url),
);

export interface DaemonHome {
  readonly root: string;
  readonly userHome: string;
  readonly home: string;
  readonly dbPath: string;
  readonly socketPath: string;
  readonly ownerLockPath: string;
  readonly config: ResolvedConfig;
  dispose(): void;
}

/** Creates a private temporary home with short Unix paths for macOS sockets. */
export function createDaemonHome(prefix = "ld-"): DaemonHome {
  const base = process.platform === "win32" ? tmpdir() : "/tmp";
  const created = mkdtempSync(join(base, prefix));
  const root = realpathSync.native(created);
  const userHome = join(root, "user");
  const home = join(root, "home");
  let disposed = false;
  try {
    mkdirSync(userHome, { mode: 0o700 });
    mkdirSync(home, { mode: 0o700 });
    const config = resolveConfig({ instance: "test", home, userHome, env: {} });
    return {
      root,
      userHome,
      home: config.home,
      dbPath: join(config.home, "looper.db"),
      socketPath: join(config.home, "looper.sock"),
      ownerLockPath: join(config.home, "looper.lock"),
      config,
      dispose() {
        if (disposed) return;
        disposed = true;
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

export interface DaemonExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface SpawnDaemonOptions {
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface SpawnedDaemon {
  readonly child: ChildProcess;
  readonly home: DaemonHome;
  readonly ready: Promise<void>;
  readonly exited: Promise<DaemonExit>;
  readonly stderrLines: readonly string[];
  readonly stdoutLines: readonly string[];
  stop(signal?: NodeJS.Signals): Promise<DaemonExit>;
  kill(): Promise<DaemonExit>;
  dispose(): Promise<void>;
}

function consumeLines(
  stream: NodeJS.ReadableStream | null,
  lines: string[],
  onLine?: (line: string) => void,
): void {
  if (!stream) return;
  let pending = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    pending += chunk;
    let index = pending.indexOf("\n");
    while (index !== -1) {
      const line = pending.slice(0, index);
      pending = pending.slice(index + 1);
      lines.push(line);
      onLine?.(line);
      index = pending.indexOf("\n");
    }
  });
}

/** Spawns the separately built foreground daemon with a sanitized environment. */
export function spawnDaemon(home: DaemonHome, options: SpawnDaemonOptions = {}): SpawnedDaemon {
  const args = options.args ?? ["--instance", "test", "--home", home.home];
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home.userHome,
    TMPDIR: "/tmp",
    LANG: "C",
    ...options.env,
  };
  const child = spawn(process.execPath, [DAEMON_ENTRY, ...args], {
    cwd: home.root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stderrLines: string[] = [];
  const stdoutLines: string[] = [];
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  let readySettled = false;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => undefined);

  const exited = new Promise<DaemonExit>((resolve) => {
    let done = false;
    const finish = (result: DaemonExit): void => {
      if (done) return;
      done = true;
      if (!readySettled) {
        readySettled = true;
        rejectReady(new Error(
          `Daemon exited before ready (code=${result.code ?? "null"}, signal=${result.signal ?? "null"})`,
        ));
      }
      resolve(result);
    };
    child.once("exit", (code, signal) => finish({ code, signal }));
    child.once("error", () => finish({ code: null, signal: null }));
  });
  exited.catch(() => undefined);

  consumeLines(child.stdout, stdoutLines);
  consumeLines(child.stderr, stderrLines, (line) => {
    if (readySettled) return;
    try {
      const parsed: unknown = JSON.parse(line);
      if (
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) &&
        (parsed as { event?: unknown }).event === "daemon.ready"
      ) {
        readySettled = true;
        resolveReady();
      }
    } catch {
      // Non-JSON diagnostics are retained for inspection.
    }
  });

  const daemon: SpawnedDaemon = {
    child,
    home,
    ready,
    exited,
    stderrLines,
    stdoutLines,
    stop(signal: NodeJS.Signals = "SIGTERM"): Promise<DaemonExit> {
      if (child.exitCode !== null || child.signalCode !== null) return exited;
      try {
        child.kill(signal);
      } catch {
        return exited;
      }
      return exited;
    },
    kill(): Promise<DaemonExit> {
      return daemon.stop("SIGKILL");
    },
    async dispose(): Promise<void> {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // The process may have exited between the check and the signal.
        }
      }
      await exited;
    },
  };
  return daemon;
}

export interface DaemonHarness {
  createHome(prefix?: string): DaemonHome;
  spawn(home: DaemonHome, options?: SpawnDaemonOptions): SpawnedDaemon;
  cleanup(): Promise<void>;
}

/** Tracks spawned processes and homes so teardown runs on every failure path. */
export function createDaemonHarness(): DaemonHarness {
  const homes = new Set<DaemonHome>();
  const daemons = new Set<SpawnedDaemon>();
  return {
    createHome(prefix = "ld-"): DaemonHome {
      const home = createDaemonHome(prefix);
      homes.add(home);
      return home;
    },
    spawn(home: DaemonHome, options?: SpawnDaemonOptions): SpawnedDaemon {
      const daemon = spawnDaemon(home, options);
      daemons.add(daemon);
      return daemon;
    },
    async cleanup(): Promise<void> {
      for (const daemon of [...daemons].reverse()) {
        try {
          await daemon.dispose();
        } catch {
          // Keep tearing down the remaining processes and homes.
        }
      }
      daemons.clear();
      for (const home of [...homes].reverse()) {
        try {
          home.dispose();
        } catch {
          // Disposal is best effort and must not mask the test result.
        }
      }
      homes.clear();
    },
  };
}
