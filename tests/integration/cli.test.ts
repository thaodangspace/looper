import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import net, { type Socket } from "node:net";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ClientError, createClient, type EventSubscription, type LooperClient,
} from "@looper/client";
import {
  DAEMON_VERSION, openStore, startDaemon, STORE_SCHEMA_VERSION, type DaemonHandle,
} from "@looper/daemon";
import {
  FrameReader, defaultInstallationId, encodeFrame,
  type ClientFrame, type DaemonStatus, type EventFrame, type Installation,
  type ServerFrame,
} from "@looper/protocol";
import {
  afterAll, afterEach, beforeAll, describe, expect, test,
} from "vitest";
import {
  DAEMON_ENTRY, createDaemonHarness, type DaemonHarness, type DaemonHome,
} from "../support/daemon.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_ENTRY = join(ROOT, "packages", "cli", "dist", "main.js");
const MANIFEST_PATH = join(ROOT, "packages", "cli", "dist", "build-manifest.json");
const ROOT_PACKAGE = join(ROOT, "package.json");

const harnesses: DaemonHarness[] = [];
const handles: DaemonHandle[] = [];
const clients: LooperClient[] = [];
const cliProcesses: SpawnedCli[] = [];
const fakeServers: FakeServer[] = [];
const tempDirs: string[] = [];
let binRoot: string;
let cliBin: string;

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeHarness(): DaemonHarness {
  const harness = createDaemonHarness();
  harnesses.push(harness);
  return harness;
}

function trackClient(client: LooperClient): LooperClient {
  clients.push(client);
  return client;
}

function trackHandle(handle: DaemonHandle): DaemonHandle {
  handles.push(handle);
  return handle;
}

function trackServer(server: FakeServer): FakeServer {
  fakeServers.push(server);
  return server;
}

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join("/tmp", prefix)));
  tempDirs.push(dir);
  return dir;
}

function seedEvents(home: DaemonHome, count: number, prefix: string): void {
  const store = openStore(home.home, { clock: () => new Date(0) });
  try {
    store.applyOnce("test", `seed-${prefix}`, { count, prefix }, (context) => {
      for (let index = 0; index < count; index += 1) {
        context.emit({
          type: "test.event",
          correlationId: `event-${prefix}-${index + 1}`,
        });
      }
      return { ok: true };
    });
  } finally {
    store.close();
  }
}

interface CliExitResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

function cliEnvironment(
  home: DaemonHome,
  extra: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  return {
    PATH: `${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: home.userHome,
    TMPDIR: "/tmp",
    LANG: "C",
    ...extra,
  };
}

interface SpawnedCli {
  readonly child: ChildProcess;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutLines: readonly string[];
  readonly stderrLines: readonly string[];
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  onStderrLine(listener: (line: string) => void): () => void;
  stop(signal?: NodeJS.Signals): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  dispose(): Promise<void>;
}

function spawnCliProcess(
  args: readonly string[],
  home: DaemonHome,
  extraEnv: Readonly<Record<string, string>> = {},
): SpawnedCli {
  const child = spawn(cliBin, args, {
    cwd: home.root,
    env: cliEnvironment(home, extraEnv),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let stdout = "";
  let stderr = "";
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const stderrListeners = new Set<(line: string) => void>();
  const consume = (
    stream: NodeJS.ReadableStream,
    append: (chunk: string) => void,
    lines: string[],
    listeners?: Set<(line: string) => void>,
  ): void => {
    stream.setEncoding("utf8");
    let pending = "";
    stream.on("data", (chunk: string) => {
      append(chunk);
      pending += chunk;
      let index = pending.indexOf("\n");
      while (index !== -1) {
        const line = pending.slice(0, index);
        pending = pending.slice(index + 1);
        lines.push(line);
        if (listeners !== undefined) {
          for (const listener of [...listeners]) listener(line);
        }
        index = pending.indexOf("\n");
      }
    });
  };
  consume(child.stdout as NodeJS.ReadableStream, (chunk) => {
    stdout += chunk;
  }, stdoutLines);
  consume(child.stderr as NodeJS.ReadableStream, (chunk) => {
    stderr += chunk;
  }, stderrLines, stderrListeners);
  let exitSettled = false;
  let resolveExit!: (value: { readonly code: number | null; readonly signal: NodeJS.Signals | null }) => void;
  const exited = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((done) => {
    resolveExit = done;
  });
  const finishExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (exitSettled) return;
    exitSettled = true;
    resolveExit({ code, signal });
  };
  child.once("close", (code, signal) => finishExit(code, signal));
  child.once("error", () => finishExit(null, null));
  const proc: SpawnedCli = {
    child,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    stdoutLines,
    stderrLines,
    exited,
    onStderrLine(listener) {
      stderrListeners.add(listener);
      return () => stderrListeners.delete(listener);
    },
    async stop(signal: NodeJS.Signals = "SIGTERM") {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill(signal);
        } catch {
          // The process may have exited between the check and the signal.
        }
      }
      return await exited;
    },
    async dispose() {
      if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // The process group has already exited.
          }
        }
      }
      await exited;
    },
  };
  cliProcesses.push(proc);
  return proc;
}

async function runCliCommand(
  args: readonly string[],
  home: DaemonHome,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<CliExitResult> {
  const proc = spawnCliProcess(args, home, extraEnv);
  const exit = await proc.exited;
  return { code: exit.code, signal: exit.signal, stdout: proc.stdout, stderr: proc.stderr };
}

function runNodeScript(
  scriptPath: string,
  args: readonly string[],
  home: DaemonHome,
): Promise<CliExitResult> {
  return new Promise<CliExitResult>((resolveExit, rejectExit) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: home.root,
      env: cliEnvironment(home),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", rejectExit);
    child.once("close", (code, signal) => {
      resolveExit({ code, signal, stdout, stderr });
    });
  });
}

function parseEventLine(line: string, eventName: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) &&
      (parsed as { event?: unknown }).event === eventName
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON diagnostics are ignored by the barrier.
  }
  return undefined;
}

function findStderrEvent(text: string, eventName: string): Record<string, unknown> | undefined {
  for (const line of text.split("\n")) {
    const found = parseEventLine(line, eventName);
    if (found !== undefined) return found;
  }
  return undefined;
}

function waitForStderrEvent(proc: SpawnedCli, eventName: string): Promise<Record<string, unknown>> {
  return new Promise((done, fail) => {
    let settled = false;
    const scan = (line: string): void => {
      if (settled) return;
      const found = parseEventLine(line, eventName);
      if (found !== undefined) {
        settled = true;
        off();
        done(found);
      }
    };
    const off = proc.onStderrLine(scan);
    for (const line of proc.stderrLines) scan(line);
    if (settled) return;
    void proc.exited.then(({ code, signal }) => {
      if (settled) return;
      settled = true;
      off();
      fail(new Error(`CLI exited before ${eventName} (code=${code ?? "null"}, signal=${signal ?? "null"})`));
    });
  });
}

const SERVER_CAPABILITIES: readonly ("daemon.status" | "events.subscribe")[] = [
  "daemon.status", "events.subscribe",
];

function helloResult(
  hello: Extract<ClientFrame, { method: "hello" }>,
  installation: Installation,
): ServerFrame {
  return {
    v: 1,
    id: hello.id,
    kind: "result",
    method: "hello",
    result: {
      major: 1,
      installation: { ...installation },
      capabilities: [...SERVER_CAPABILITIES],
    },
  };
}

function subscribeResult(id: string, cursor: number): ServerFrame {
  return {
    v: 1,
    id,
    kind: "result",
    method: "events.subscribe",
    result: { cursor },
  };
}

function statusFrame(id: string, status: DaemonStatus): ServerFrame {
  return { v: 1, id, kind: "result", method: "daemon.status", result: status };
}

function errorFrame(
  id: string,
  code: "INCOMPATIBLE" | "INVALID_INPUT" | "UNAVAILABLE",
  message: string,
  retryable = false,
): ServerFrame {
  return {
    v: 1,
    id,
    kind: "error",
    error: { code, message, retryable, details: {} },
  };
}

function eventFrame(sequence: number): EventFrame {
  return {
    v: 1,
    kind: "event",
    sequence,
    type: "test.event",
    timestamp: "2026-01-01T00:00:00.000Z",
    correlationId: `event-${sequence}`,
  };
}

function fakeStatus(home: DaemonHome): DaemonStatus {
  const config = home.config;
  return {
    version: DAEMON_VERSION,
    installation: config.installation,
    home: config.home,
    schemaVersion: STORE_SCHEMA_VERSION,
    recoveryStage: "ready",
    ready: true,
    revision: 1,
    lastSequence: 0,
  };
}

class FakePeer {
  private readonly reader = new FrameReader<"client">("client");
  private readonly queue: ClientFrame[] = [];
  private readonly frameWaiters: {
    readonly resolve: (frame: ClientFrame) => void;
    readonly reject: (error: Error) => void;
  }[] = [];
  private readonly closeWaiters: (() => void)[] = [];
  private closedFlag = false;

  constructor(readonly socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      let frames: ClientFrame[];
      try {
        frames = this.reader.push(chunk);
      } catch {
        this.destroy();
        return;
      }
      for (const frame of frames) {
        const waiter = this.frameWaiters.shift();
        if (waiter !== undefined) waiter.resolve(frame);
        else this.queue.push(frame);
      }
    });
    socket.on("end", () => {
      try {
        this.reader.finish();
      } catch {
        this.destroy();
      }
    });
    socket.on("error", () => this.markClosed());
    socket.on("close", () => this.markClosed());
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  send(frame: ServerFrame): void {
    if (this.closedFlag) return;
    try {
      this.socket.write(encodeFrame(frame, "server"));
    } catch {
      this.destroy();
    }
  }

  readFrame(): Promise<ClientFrame> {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift()!);
    if (this.closedFlag) return Promise.reject(new Error("Peer closed"));
    return new Promise<ClientFrame>((resolveFrame, rejectFrame) => {
      this.frameWaiters.push({ resolve: resolveFrame, reject: rejectFrame });
    });
  }

  waitClosed(): Promise<void> {
    if (this.closedFlag) return Promise.resolve();
    return new Promise<void>((resolveClosed) => {
      this.closeWaiters.push(resolveClosed);
    });
  }

  destroy(): void {
    try {
      this.socket.destroy();
    } catch {
      // The socket is already closed.
    }
    this.markClosed();
  }

  private markClosed(): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    for (const waiter of this.frameWaiters.splice(0)) waiter.reject(new Error("Peer closed"));
    for (const waiter of this.closeWaiters.splice(0)) waiter();
  }
}

interface FakeServer {
  close(): Promise<void>;
}

async function startFakeServer(
  socketPath: string,
  handler: (peer: FakePeer) => Promise<void> | void,
): Promise<FakeServer> {
  const peers = new Set<FakePeer>();
  const server = net.createServer((socket) => {
    socket.on("error", () => undefined);
    const peer = new FakePeer(socket);
    peers.add(peer);
    socket.on("close", () => peers.delete(peer));
    Promise.resolve()
      .then(() => handler(peer))
      .catch(() => peer.destroy());
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      rejectListen(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(socketPath);
  });
  return {
    async close(): Promise<void> {
      for (const peer of [...peers]) peer.destroy();
      await new Promise<void>((resolveClose) => {
        try {
          server.close(() => resolveClose());
        } catch {
          resolveClose();
        }
      });
    },
  };
}

async function captureClientError(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(() => undefined, (error: unknown) => error);
}

beforeAll(() => {
  binRoot = realpathSync.native(mkdtempSync(join("/tmp", "lb-")));
  cliBin = join(binRoot, "looper");
  symlinkSync(CLI_ENTRY, cliBin);
});

afterAll(() => {
  rmSync(binRoot, { recursive: true, force: true });
});

afterEach(async () => {
  for (const proc of cliProcesses.splice(0).reverse()) await proc.dispose().catch(() => undefined);
  for (const client of clients.splice(0).reverse()) await client.close().catch(() => undefined);
  for (const server of fakeServers.splice(0).reverse()) await server.close().catch(() => undefined);
  for (const handle of handles.splice(0).reverse()) await handle.close().catch(() => undefined);
  for (const harness of harnesses.splice(0).reverse()) await harness.cleanup().catch(() => undefined);
  for (const dir of tempDirs.splice(0).reverse()) rmSync(dir, { recursive: true, force: true });
});

describe("build manifest and launcher", () => {
  test("emits a versioned manifest, executable bin and working symlink entry", async () => {
    const root = JSON.parse(readFileSync(ROOT_PACKAGE, "utf8")) as { version: string };
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as unknown;
    expect(manifest).toEqual({
      manifestVersion: 1,
      version: root.version,
      entries: {
        cli: { name: "@looper/cli", version: root.version, path: "main.js" },
        daemon: { name: "@looper/daemon", version: root.version, path: "../../daemon/dist/main.js" },
        worker: { name: "@looper/worker", version: root.version, path: "../../worker/dist/main.js" },
      },
    });
    const cliPackage = JSON.parse(
      readFileSync(join(ROOT, "packages", "cli", "package.json"), "utf8"),
    ) as { bin?: Record<string, string> };
    expect(cliPackage.bin).toEqual({ looper: "./dist/main.js" });
    expect(lstatSync(CLI_ENTRY).mode & 0o111).not.toBe(0);
    expect(lstatSync(cliBin).isSymbolicLink()).toBe(true);
    const entry = manifest as {
      entries: { daemon: { path: string }; worker: { path: string } };
    };
    expect(realpathSync.native(resolve(dirname(MANIFEST_PATH), entry.entries.daemon.path)))
      .toBe(realpathSync.native(DAEMON_ENTRY));
    const workerEntry = relative(
      dirname(MANIFEST_PATH),
      join(ROOT, "packages", "worker", "dist", "main.js"),
    ).split("\\").join("/");
    expect(entry.entries.worker.path).toBe(workerEntry);
    expect(lstatSync(join(ROOT, "packages", "worker", "dist", "main.js")).isFile()).toBe(true);

    const home = makeHarness().createHome();
    const help = await runCliCommand(["--help"], home);
    expect(help).toMatchObject({ code: 0, signal: null });
    expect(help.stderr).toBe("");
    expect(help.stdout).toContain("Exit codes for `daemon status`");
    expect(help.stdout).toContain("10  daemon unavailable or disconnected");
    expect(help.stdout).toContain("11  incompatible protocol major or installation identity");
    expect(help.stdout).toContain("Exit codes for `daemon run --foreground`");
    expect(help.stdout).toContain("3   home is owned by another daemon");
    expect(help.stdout).toContain("invalid LOOPER_HOME is ignored");
    expect(help.stdout).toContain("installation_id");
    const statusHelp = await runCliCommand(["daemon", "status", "--help"], home);
    expect(statusHelp).toMatchObject({ code: 0, signal: null });
    expect(statusHelp.stdout).toContain("12  request deadline exceeded or unknown outcome");
  });

  test("rejects manifests that escape or substitute the trusted installation", async () => {
    const fixture = makeTempDir("lo-fixture-");
    const packages = join(fixture, "packages");
    const cliDir = join(packages, "cli");
    const cliDist = join(cliDir, "dist");
    const daemonDist = join(packages, "daemon", "dist");
    const otherDist = join(packages, "other", "dist");
    for (const dir of [cliDist, daemonDist, otherDist]) mkdirSync(dir, { recursive: true });
    for (const file of ["main.js", "daemon.js", "output.js"]) {
      copyFileSync(join(ROOT, "packages", "cli", "dist", file), join(cliDist, file));
    }
    chmodSync(join(cliDist, "main.js"), 0o755);
    symlinkSync(
      join(ROOT, "packages", "cli", "node_modules"),
      join(cliDir, "node_modules"),
      "dir",
    );
    const writeJson = (file: string, value: unknown): void => {
      writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
    };
    writeJson(join(cliDir, "package.json"), {
      name: "@looper/cli", version: "0.0.0", private: true, type: "module",
    });
    writeJson(join(packages, "daemon", "package.json"), {
      name: "@looper/daemon", version: "0.0.0", private: true, type: "module",
    });
    const validMarker = join(fixture, "valid-daemon-ran");
    writeFileSync(
      join(daemonDist, "main.js"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(validMarker)}, "valid");\n`,
      { mode: 0o644 },
    );
    const otherMarker = join(fixture, "other-daemon-ran");
    writeJson(join(packages, "other", "package.json"), {
      name: "@looper/other", version: "0.0.0", private: true, type: "module",
    });
    writeFileSync(
      join(otherDist, "main.js"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(otherMarker)}, "other");\n`,
      { mode: 0o644 },
    );
    const manifestPath = join(cliDist, "build-manifest.json");
    writeJson(manifestPath, {
      manifestVersion: 1,
      version: "0.0.0",
      entries: {
        cli: { name: "@looper/cli", version: "0.0.0", path: "main.js" },
        daemon: { name: "@looper/daemon", version: "0.0.0", path: "../../daemon/dist/main.js" },
      },
    });
    const home = makeHarness().createHome();
    const fixtureMain = join(cliDist, "main.js");
    const valid = await runNodeScript(
      fixtureMain,
      ["daemon", "run", "--foreground", "--instance", "test", "--home", home.home],
      home,
    );
    expect(valid).toMatchObject({ code: 0, signal: null });
    expect(existsSync(validMarker)).toBe(true);

    writeJson(manifestPath, {
      manifestVersion: 1,
      version: "0.0.0",
      entries: {
        cli: { name: "@looper/cli", version: "0.0.0", path: "main.js" },
        daemon: { name: "@looper/other", version: "0.0.0", path: "../../other/dist/main.js" },
      },
    });
    const tampered = await runNodeScript(
      fixtureMain,
      ["daemon", "run", "--foreground", "--instance", "test", "--home", home.home],
      home,
    );
    expect(tampered).toMatchObject({ code: 14, signal: null });
    expect(tampered.stdout).toBe("");
    expect(JSON.parse(tampered.stderr.trim())).toMatchObject({
      event: "cli.error",
      code: "INVALID_MANIFEST",
      message: "Unable to resolve daemon executable",
    });
    expect(existsSync(otherMarker)).toBe(false);
  });

  test("accepts the additive worker entry and rejects mismatched, redirected or unsafe entries", async () => {
    const fixture = makeTempDir("lo-fixture-w-");
    const packages = join(fixture, "packages");
    const cliDir = join(packages, "cli");
    const cliDist = join(cliDir, "dist");
    const daemonDir = join(packages, "daemon");
    const daemonDist = join(daemonDir, "dist");
    const workerDir = join(packages, "worker");
    const workerDist = join(workerDir, "dist");
    for (const dir of [cliDist, daemonDist, workerDist]) mkdirSync(dir, { recursive: true });
    for (const file of ["main.js", "daemon.js", "output.js"]) {
      copyFileSync(join(ROOT, "packages", "cli", "dist", file), join(cliDist, file));
    }
    chmodSync(join(cliDist, "main.js"), 0o755);
    symlinkSync(
      join(ROOT, "packages", "cli", "node_modules"),
      join(cliDir, "node_modules"),
      "dir",
    );
    const writeJson = (file: string, value: unknown): void => {
      writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
    };
    writeJson(join(cliDir, "package.json"), {
      name: "@looper/cli", version: "0.0.0", private: true, type: "module",
    });
    writeJson(join(daemonDir, "package.json"), {
      name: "@looper/daemon", version: "0.0.0", private: true, type: "module",
    });
    writeJson(join(workerDir, "package.json"), {
      name: "@looper/worker", version: "0.0.0", private: true, type: "module",
    });
    const marker = join(fixture, "daemon-ran");
    writeFileSync(
      join(daemonDist, "main.js"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`,
      { mode: 0o644 },
    );
    const workerEntry = join(workerDist, "main.js");
    writeFileSync(workerEntry, "export {};\n", { mode: 0o644 });
    const manifestPath = join(cliDist, "build-manifest.json");
    const legacyManifest = {
      manifestVersion: 1,
      version: "0.0.0",
      entries: {
        cli: { name: "@looper/cli", version: "0.0.0", path: "main.js" },
        daemon: { name: "@looper/daemon", version: "0.0.0", path: "../../daemon/dist/main.js" },
      },
    };
    const fullManifest = {
      manifestVersion: 1,
      version: "0.0.0",
      entries: {
        ...legacyManifest.entries,
        worker: { name: "@looper/worker", version: "0.0.0", path: "../../worker/dist/main.js" },
      },
    };
    const fixtureMain = join(cliDist, "main.js");
    const home = makeHarness().createHome();

    writeJson(manifestPath, legacyManifest);
    const legacy = await runNodeScript(
      fixtureMain,
      ["daemon", "run", "--foreground", "--instance", "test", "--home", home.home],
      home,
    );
    expect(legacy).toMatchObject({ code: 0, signal: null });
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    writeJson(manifestPath, fullManifest);
    const valid = await runNodeScript(
      fixtureMain,
      ["daemon", "run", "--foreground", "--instance", "test", "--home", home.home],
      home,
    );
    expect(valid).toMatchObject({ code: 0, signal: null });
    expect(existsSync(marker)).toBe(true);

    const writeWorkerPackage = (version: string, name = "@looper/worker"): void => {
      writeJson(join(workerDir, "package.json"), {
        name, version, private: true, type: "module",
      });
    };
    const cases: readonly { readonly label: string; readonly apply: () => void; readonly undo: () => void }[] = [
      {
        label: "unknown top-level key",
        apply: () => writeJson(manifestPath, { ...fullManifest, extra: true }),
        undo: () => writeJson(manifestPath, fullManifest),
      },
      {
        label: "unknown entries key",
        apply: () => writeJson(manifestPath, {
          ...fullManifest,
          entries: { ...fullManifest.entries, extra: { ...fullManifest.entries.worker } },
        }),
        undo: () => writeJson(manifestPath, fullManifest),
      },
      {
        label: "worker name mismatch",
        apply: () => writeJson(manifestPath, {
          ...fullManifest,
          entries: {
            ...fullManifest.entries,
            worker: { ...fullManifest.entries.worker, name: "@looper/other" },
          },
        }),
        undo: () => writeJson(manifestPath, fullManifest),
      },
      {
        label: "worker version mismatch",
        apply: () => writeJson(manifestPath, {
          ...fullManifest,
          entries: {
            ...fullManifest.entries,
            worker: { ...fullManifest.entries.worker, version: "9.9.9" },
          },
        }),
        undo: () => writeJson(manifestPath, fullManifest),
      },
      {
        label: "worker path mismatch",
        apply: () => writeJson(manifestPath, {
          ...fullManifest,
          entries: {
            ...fullManifest.entries,
            worker: { ...fullManifest.entries.worker, path: "../../daemon/dist/main.js" },
          },
        }),
        undo: () => writeJson(manifestPath, fullManifest),
      },
      {
        label: "worker package version mismatch",
        apply: () => writeWorkerPackage("0.0.1"),
        undo: () => writeWorkerPackage("0.0.0"),
      },
      {
        label: "worker package name mismatch",
        apply: () => writeWorkerPackage("0.0.0", "@looper/other"),
        undo: () => writeWorkerPackage("0.0.0"),
      },
      {
        label: "redirected worker symlink",
        apply: () => {
          const target = join(workerDist, "other.js");
          writeFileSync(target, "export {};\n", { mode: 0o644 });
          rmSync(workerEntry);
          symlinkSync(target, workerEntry);
        },
        undo: () => {
          rmSync(workerEntry, { force: true });
          writeFileSync(workerEntry, "export {};\n", { mode: 0o644 });
        },
      },
      {
        label: "group-writable worker entry",
        apply: () => chmodSync(workerEntry, 0o664),
        undo: () => chmodSync(workerEntry, 0o644),
      },
    ];
    for (const item of cases) {
      rmSync(marker, { force: true });
      item.apply();
      try {
        const result = await runNodeScript(
          fixtureMain,
          ["daemon", "run", "--foreground", "--instance", "test", "--home", home.home],
          home,
        );
        expect(result, item.label).toMatchObject({ code: 14, signal: null });
        expect(result.stdout).toBe("");
        expect(JSON.parse(result.stderr.trim())).toMatchObject({
          event: "cli.error",
          code: "INVALID_MANIFEST",
          message: "Unable to resolve daemon executable",
        });
        expect(existsSync(marker), item.label).toBe(false);
      } finally {
        item.undo();
      }
    }
  });
});

describe("CLI daemon status and foreground launch", () => {
  test("status emits one JSON result, keeps stderr clean and never stops the daemon", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    seedEvents(home, 2, "status");
    const daemon = harness.spawn(home);
    await daemon.ready;

    const first = await runCliCommand(
      ["daemon", "status", "--json", "--instance", "test", "--home", home.home],
      home,
    );
    expect(first).toMatchObject({ code: 0, signal: null });
    expect(first.stderr).toBe("");
    const lines = first.stdout.split("\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      version: DAEMON_VERSION,
      installation: home.config.installation,
      home: home.home,
      schemaVersion: STORE_SCHEMA_VERSION,
      recoveryStage: "ready",
      ready: true,
      revision: 1,
      lastSequence: 2,
    });
    expect(daemon.child.exitCode).toBeNull();

    const human = await runCliCommand(
      ["daemon", "status", "--instance", "test", "--home", home.home],
      home,
    );
    expect(human).toMatchObject({ code: 0, signal: null });
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain("ready: true");

    const second = await runCliCommand(
      ["daemon", "status", "--json", "--instance", "test", "--home", home.home],
      home,
    );
    expect(second.code).toBe(0);
    expect(JSON.parse(second.stdout.trim())).toMatchObject({ ready: true, lastSequence: 2 });
    expect(daemon.child.exitCode).toBeNull();

    const stopped = await daemon.stop("SIGTERM");
    expect(stopped).toEqual({ code: 0, signal: null });
    const unavailable = await runCliCommand(
      ["daemon", "status", "--json", "--instance", "test", "--home", home.home],
      home,
    );
    expect(unavailable).toMatchObject({ code: 10, signal: null });
    expect(unavailable.stdout).toBe("");
    const diagnostics = unavailable.stderr.trim().split("\n");
    expect(diagnostics).toHaveLength(1);
    expect(JSON.parse(diagnostics[0]!)).toEqual({
      event: "cli.error",
      code: "UNAVAILABLE",
      message: "Daemon is unavailable",
    });
    expect(unavailable.stderr).not.toContain(home.home);
  });

  test("reports unavailable, incompatible handshakes and usage failures with distinct exits", async () => {
    const harness = makeHarness();
    const incompatibleHome = harness.createHome();
    const closed = deferred();
    let observedHello: Extract<ClientFrame, { method: "hello" }> | undefined;
    trackServer(await startFakeServer(incompatibleHome.socketPath, async (peer) => {
      const hello = await peer.readFrame();
      if (hello.method === "hello") observedHello = hello;
      peer.send(errorFrame(
        hello.id,
        "INCOMPATIBLE",
        "Incompatible protocol or installation",
      ));
      await peer.waitClosed();
      closed.resolve();
    }));
    const incompatible = await runCliCommand(
      ["daemon", "status", "--json", "--instance", "test", "--home", incompatibleHome.home],
      incompatibleHome,
    );
    expect(incompatible).toMatchObject({ code: 11, signal: null });
    expect(incompatible.stdout).toBe("");
    expect(JSON.parse(incompatible.stderr.trim())).toMatchObject({
      event: "cli.error",
      code: "INCOMPATIBLE",
    });
    await closed.promise;
    expect(observedHello).toBeDefined();
    expect(observedHello!.params).toMatchObject({
      majors: [1],
      client: "cli",
      installation: incompatibleHome.config.installation,
    });

    const missingHome = harness.createHome();
    const unavailable = await runCliCommand(
      ["daemon", "status", "--json", "--instance", "test", "--home", missingHome.home],
      missingHome,
    );
    expect(unavailable).toMatchObject({ code: 10, signal: null });
    expect(unavailable.stdout).toBe("");
    expect(JSON.parse(unavailable.stderr.trim())).toMatchObject({
      event: "cli.error",
      code: "UNAVAILABLE",
    });

    for (const args of [
      ["unknown"],
      ["daemon", "status", "--json", "--json", "--instance", "test", "--home", missingHome.home],
      ["daemon", "status", "--instance", "test"],
      ["daemon", "run", "--instance", "test", "--home", missingHome.home],
      ["daemon", "run", "--foreground", "--instance", "invalid", "--home", missingHome.home],
    ]) {
      const failed = await runCliCommand(args, missingHome);
      expect(failed, args.join(" ")).toMatchObject({ code: 2, signal: null });
      expect(failed.stdout).toBe("");
      expect(JSON.parse(failed.stderr.trim())).toMatchObject({ event: "cli.error" });
    }
  });

  test("foreground launch resolves the manifest, forwards signals and allows independent status", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    const foreground = spawnCliProcess(
      ["daemon", "run", "--foreground", "--instance", "test", "--home", home.home],
      home,
    );
    const ready = await waitForStderrEvent(foreground, "daemon.ready");
    expect(ready).toMatchObject({
      event: "daemon.ready",
      version: DAEMON_VERSION,
      home: home.home,
      socket: home.socketPath,
      instance: "test",
      installationId: home.config.installation.installationId,
      pid: expect.any(Number),
    });
    expect(existsSync(home.socketPath)).toBe(true);

    const status = await runCliCommand(
      ["daemon", "status", "--json", "--instance", "test", "--home", home.home],
      home,
    );
    expect(status).toMatchObject({ code: 0, signal: null });
    expect(JSON.parse(status.stdout.trim())).toMatchObject({
      ready: true,
      home: home.home,
      installation: home.config.installation,
    });
    expect(foreground.child.exitCode).toBeNull();

    const contender = await runCliCommand(
      ["daemon", "run", "--foreground", "--instance", "test", "--home", home.home],
      home,
    );
    expect(contender).toMatchObject({ code: 3, signal: null });
    expect(contender.stdout).toBe("");
    expect(findStderrEvent(contender.stderr, "daemon.error")).toMatchObject({
      code: "OWNER_BUSY",
    });
    expect(foreground.child.exitCode).toBeNull();
    expect(existsSync(home.socketPath)).toBe(true);

    const exit = await foreground.stop("SIGTERM");
    expect(exit).toEqual({ code: 0, signal: null });
    expect(findStderrEvent(foreground.stderr, "daemon.stopped")).toMatchObject({
      reason: "signal",
    });
    expect(existsSync(home.socketPath)).toBe(false);
    expect(existsSync(home.dbPath)).toBe(true);

    const after = await runCliCommand(
      ["daemon", "status", "--json", "--instance", "test", "--home", home.home],
      home,
    );
    expect(after.code).toBe(10);
  });
});

describe("configuration identity", () => {
  test("uses config.yaml installation pin and ignores invalid LOOPER_HOME with explicit --home", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    const configPath = join(home.home, "config.yaml");
    writeFileSync(configPath, "installation_id: isolated-pin\n", { mode: 0o600 });
    const daemon = harness.spawn(home);
    await daemon.ready;

    const envCases: readonly Readonly<Record<string, string>>[] = [
      {}, { LOOPER_HOME: "relative" },
    ];
    for (const extraEnv of envCases) {
      const result = await runCliCommand(
        ["daemon", "status", "--json", "--instance", "test", "--home", home.home],
        home,
        extraEnv,
      );
      expect(result).toMatchObject({ code: 0, signal: null });
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout.trim()).installation).toEqual({
        instance: "test",
        installationId: "isolated-pin",
      });
    }

    rmSync(configPath);
    const rejected = await runCliCommand(
      ["daemon", "status", "--json", "--instance", "test", "--home", home.home],
      home,
    );
    expect(rejected).toMatchObject({ code: 11, signal: null });
    expect(rejected.stdout).toBe("");
    expect(JSON.parse(rejected.stderr.trim())).toMatchObject({
      event: "cli.error",
      code: "INCOMPATIBLE",
    });

    writeFileSync(configPath, "installation_id: isolated-pin\n", { mode: 0o600 });
    const restored = await runCliCommand(
      ["daemon", "status", "--json", "--instance", "test", "--home", home.home],
      home,
    );
    expect(restored.code).toBe(0);

    const invalidEnv = await runCliCommand(
      ["daemon", "status", "--json", "--instance", "dev"],
      home,
      { LOOPER_HOME: "relative" },
    );
    expect(invalidEnv).toMatchObject({ code: 2, signal: null });
    expect(invalidEnv.stdout).toBe("");
    expect(JSON.parse(invalidEnv.stderr.trim())).toMatchObject({
      event: "cli.error",
      code: "INVALID_TARGET",
    });
  });

  test("rejects unsafe or invalid config.yaml without echoing secrets", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    const configPath = join(home.home, "config.yaml");
    const cases = [
      "installation_id: !!str canary-secret\n",
      "installation_id: &a canary-secret\nhome: *a\n",
      "installation_id: canary-one\ninstallation_id: canary-two\n",
      "unknown: canary-secret\n",
      "installation_id: [canary-secret\n",
      "home: relative-canary-secret\n",
      "transport: { max_frame_bytes: 1024, max_queue_bytes: 1024 }\n",
      "installation_id: canary-secret\n---\ninstallation_id: canary-other\n",
      "__proto__: {}\n",
      "storage: { max_bytes: -1 }\n",
      "installation_id: 12345\n",
    ];
    for (const contents of cases) {
      writeFileSync(configPath, contents, { mode: 0o600 });
      const result = await runCliCommand(
        ["daemon", "status", "--json", "--instance", "test", "--home", home.home],
        home,
      );
      expect(result, contents).toMatchObject({ code: 2, signal: null });
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toContain("canary");
      expect(JSON.parse(result.stderr.trim())).toMatchObject({
        event: "cli.error",
        code: "INVALID_TARGET",
      });
    }
    rmSync(configPath);
    const secretFile = join(home.root, "secret-config.yaml");
    writeFileSync(secretFile, "installation_id: canary-secret\n", { mode: 0o600 });
    symlinkSync(secretFile, configPath);
    const symlinkResult = await runCliCommand(
      ["daemon", "status", "--json", "--instance", "test", "--home", home.home],
      home,
    );
    expect(symlinkResult).toMatchObject({ code: 2, signal: null });
    expect(symlinkResult.stderr).not.toContain("canary");
    expect(JSON.parse(symlinkResult.stderr.trim())).toMatchObject({
      event: "cli.error",
      code: "INVALID_TARGET",
    });
  });
});

describe("typed client behavior", () => {
  test("handshake deadline and request deadline clean up the connection", async () => {
    const harness = makeHarness();

    const stuckHome = harness.createHome();
    const handshakeClosed = deferred();
    trackServer(await startFakeServer(stuckHome.socketPath, async (peer) => {
      await peer.waitClosed();
      handshakeClosed.resolve();
    }));
    const handshakeError = await captureClientError(createClient({
      socketPath: stuckHome.socketPath,
      installation: stuckHome.config.installation,
      client: "test",
      deadlineMs: 100,
    }));
    expect(handshakeError).toBeInstanceOf(ClientError);
    expect(handshakeError).toMatchObject({ code: "DEADLINE", retryable: false });
    await handshakeClosed.promise;

    const statusHome = harness.createHome();
    const statusReceived = deferred();
    const statusClosed = deferred();
    trackServer(await startFakeServer(statusHome.socketPath, async (peer) => {
      const hello = await peer.readFrame();
      expect(hello.method).toBe("hello");
      peer.send(helloResult(
        hello as Extract<ClientFrame, { method: "hello" }>,
        statusHome.config.installation,
      ));
      const statusRequest = await peer.readFrame();
      expect(statusRequest.method).toBe("daemon.status");
      statusReceived.resolve();
      await peer.waitClosed();
      statusClosed.resolve();
    }));
    const client = trackClient(await createClient({
      socketPath: statusHome.socketPath,
      installation: statusHome.config.installation,
      client: "test",
      deadlineMs: 2_000,
    }));
    const pending = client.status({ deadlineMs: 100 });
    await statusReceived.promise;
    const statusError = await captureClientError(pending);
    expect(statusError).toBeInstanceOf(ClientError);
    expect(statusError).toMatchObject({ code: "DEADLINE", method: "daemon.status" });
    await statusClosed.promise;
    expect(client.connected).toBe(false);
    const afterTimeout = await captureClientError(client.status());
    expect(afterTimeout).toMatchObject({ code: "DISCONNECTED" });
  });

  test("rejects wrong correlation ids, wrong methods and installation mismatches", async () => {
    const harness = makeHarness();

    const idHome = harness.createHome();
    const idClosed = deferred();
    trackServer(await startFakeServer(idHome.socketPath, async (peer) => {
      const hello = await peer.readFrame();
      peer.send(helloResult(
        hello as Extract<ClientFrame, { method: "hello" }>,
        idHome.config.installation,
      ));
      const request = await peer.readFrame();
      expect(request.method).toBe("daemon.status");
      peer.send(statusFrame("wrong-id", fakeStatus(idHome)));
      await peer.waitClosed();
      idClosed.resolve();
    }));
    const idClient = trackClient(await createClient({
      socketPath: idHome.socketPath,
      installation: idHome.config.installation,
      client: "test",
    }));
    const idError = await captureClientError(idClient.status());
    expect(idError).toBeInstanceOf(ClientError);
    expect(idError).toMatchObject({ code: "INVALID_RESPONSE", method: "daemon.status" });
    await idClosed.promise;
    expect(idClient.connected).toBe(false);

    const methodHome = harness.createHome();
    const methodClosed = deferred();
    trackServer(await startFakeServer(methodHome.socketPath, async (peer) => {
      const hello = await peer.readFrame();
      peer.send(helloResult(
        hello as Extract<ClientFrame, { method: "hello" }>,
        methodHome.config.installation,
      ));
      const request = await peer.readFrame();
      expect(request.method).toBe("daemon.status");
      peer.send(subscribeResult(request.id, 0));
      await peer.waitClosed();
      methodClosed.resolve();
    }));
    const methodClient = trackClient(await createClient({
      socketPath: methodHome.socketPath,
      installation: methodHome.config.installation,
      client: "test",
    }));
    const methodError = await captureClientError(methodClient.status());
    expect(methodError).toBeInstanceOf(ClientError);
    expect(methodError).toMatchObject({ code: "INVALID_RESPONSE", method: "daemon.status" });
    await methodClosed.promise;

    const helloHome = harness.createHome();
    const helloClosed = deferred();
    trackServer(await startFakeServer(helloHome.socketPath, async (peer) => {
      const hello = await peer.readFrame();
      peer.send(helloResult(
        hello as Extract<ClientFrame, { method: "hello" }>,
        { ...helloHome.config.installation, instance: "stable" },
      ));
      await peer.waitClosed();
      helloClosed.resolve();
    }));
    const helloError = await captureClientError(createClient({
      socketPath: helloHome.socketPath,
      installation: helloHome.config.installation,
      client: "test",
    }));
    expect(helloError).toBeInstanceOf(ClientError);
    expect(helloError).toMatchObject({ code: "INCOMPATIBLE", method: "hello" });
    await helloClosed.promise;

    const statusInstallHome = harness.createHome();
    const statusInstallClosed = deferred();
    trackServer(await startFakeServer(statusInstallHome.socketPath, async (peer) => {
      const hello = await peer.readFrame();
      peer.send(helloResult(
        hello as Extract<ClientFrame, { method: "hello" }>,
        statusInstallHome.config.installation,
      ));
      const request = await peer.readFrame();
      expect(request.method).toBe("daemon.status");
      peer.send(statusFrame(request.id, {
        ...fakeStatus(statusInstallHome),
        installation: {
          ...statusInstallHome.config.installation,
          installationId: "other-installation",
        },
      }));
      await peer.waitClosed();
      statusInstallClosed.resolve();
    }));
    const statusInstallClient = trackClient(await createClient({
      socketPath: statusInstallHome.socketPath,
      installation: statusInstallHome.config.installation,
      client: "test",
    }));
    const statusInstallError = await captureClientError(statusInstallClient.status());
    expect(statusInstallError).toMatchObject({ code: "INCOMPATIBLE" });
    await statusInstallClosed.promise;
    expect(statusInstallClient.connected).toBe(false);
  });

  test("disconnect surfaces unknown outcomes without retrying", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    let connections = 0;
    let statusRequests = 0;
    let requestId: string | undefined;
    const closed = deferred();
    trackServer(await startFakeServer(home.socketPath, async (peer) => {
      connections += 1;
      const hello = await peer.readFrame();
      peer.send(helloResult(
        hello as Extract<ClientFrame, { method: "hello" }>,
        home.config.installation,
      ));
      const request = await peer.readFrame();
      expect(request.method).toBe("daemon.status");
      statusRequests += 1;
      requestId = request.id;
      peer.destroy();
      await peer.waitClosed();
      closed.resolve();
    }));
    const client = trackClient(await createClient({
      socketPath: home.socketPath,
      installation: home.config.installation,
      client: "test",
    }));
    const error = await captureClientError(client.status());
    expect(error).toBeInstanceOf(ClientError);
    expect(error).toMatchObject({
      code: "UNKNOWN_OUTCOME",
      retryable: false,
      requestId,
      method: "daemon.status",
    });
    await closed.promise;
    expect(connections).toBe(1);
    expect(statusRequests).toBe(1);
    expect(client.connected).toBe(false);
    const after = await captureClientError(client.status());
    expect(after).toMatchObject({ code: "DISCONNECTED" });
    expect(connections).toBe(1);
  });

  test("reconnects by cursor, deduplicates events and resumes across a real daemon restart", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    seedEvents(home, 3, "first");
    const first = harness.spawn(home);
    await first.ready;
    const client = trackClient(await createClient({
      socketPath: home.socketPath,
      installation: home.config.installation,
      client: "test",
      deadlineMs: 2_000,
    }));
    expect(await client.status()).toMatchObject({ ready: true, lastSequence: 3 });
    const subscription: EventSubscription = await client.subscribe(0);
    const initial = [
      await subscription.next(),
      await subscription.next(),
      await subscription.next(),
    ];
    expect(initial.map((event) => event.sequence)).toEqual([1, 2, 3]);
    expect(subscription.cursor).toBe(3);

    expect(await first.stop("SIGTERM")).toEqual({ code: 0, signal: null });
    seedEvents(home, 1, "second");
    const restarted = harness.spawn(home);
    await restarted.ready;
    await client.reconnect();
    const resumed = await subscription.next();
    expect(resumed.sequence).toBe(4);
    expect(subscription.cursor).toBe(4);
    expect(await client.status()).toMatchObject({ ready: true, lastSequence: 4 });
    const waiting = await captureClientError(subscription.next({ deadlineMs: 100 }));
    expect(waiting).toBeInstanceOf(ClientError);
    expect(waiting).toMatchObject({ code: "DEADLINE" });
  });

  test("resubscribes from the deduplication watermark and drops duplicate sequences", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    let connections = 0;
    const subscribeCursors: number[] = [];
    const secondSubscribe = deferred();
    const firstClosed = deferred();
    const secondClosed = deferred();
    trackServer(await startFakeServer(home.socketPath, async (peer) => {
      connections += 1;
      const connection = connections;
      const hello = await peer.readFrame();
      peer.send(helloResult(
        hello as Extract<ClientFrame, { method: "hello" }>,
        home.config.installation,
      ));
      const request = await peer.readFrame();
      expect(request.method).toBe("events.subscribe");
      if (request.method !== "events.subscribe") return;
      subscribeCursors.push(request.params.cursor);
      peer.send(subscribeResult(request.id, request.params.cursor));
      if (connection === 1) {
        expect(request.params.cursor).toBe(0);
        peer.send(eventFrame(1));
        peer.send(eventFrame(1));
        peer.send(eventFrame(2));
        await peer.waitClosed();
        firstClosed.resolve();
      } else {
        expect(request.params.cursor).toBe(2);
        peer.send(eventFrame(2));
        peer.send(eventFrame(3));
        secondSubscribe.resolve();
        await peer.waitClosed();
        secondClosed.resolve();
      }
    }));
    const client = trackClient(await createClient({
      socketPath: home.socketPath,
      installation: home.config.installation,
      client: "test",
      deadlineMs: 2_000,
    }));
    const subscription = await client.subscribe(0);
    expect((await subscription.next()).sequence).toBe(1);
    expect((await subscription.next()).sequence).toBe(2);
    expect(subscription.cursor).toBe(2);
    const timeout = await captureClientError(subscription.next({ deadlineMs: 100 }));
    expect(timeout).toMatchObject({ code: "DEADLINE" });
    await client.reconnect();
    await secondSubscribe.promise;
    expect(subscribeCursors).toEqual([0, 2]);
    expect((await subscription.next()).sequence).toBe(3);
    expect(subscription.cursor).toBe(3);
    await firstClosed.promise;
    await client.close();
    await secondClosed.promise;
  });

  test("close during reconnect aborts handshake and rejects the pending reconnect", async () => {
    const harness = makeHarness();

    const earlyHome = harness.createHome();
    let earlyConnections = 0;
    trackServer(await startFakeServer(earlyHome.socketPath, async (peer) => {
      earlyConnections += 1;
      const hello = await peer.readFrame();
      peer.send(helloResult(
        hello as Extract<ClientFrame, { method: "hello" }>,
        earlyHome.config.installation,
      ));
      await peer.waitClosed();
    }));
    const earlyClient = trackClient(await createClient({
      socketPath: earlyHome.socketPath,
      installation: earlyHome.config.installation,
      client: "test",
    }));
    const earlyPending = earlyClient.reconnect();
    const earlyError = captureClientError(earlyPending);
    const earlyClosing = earlyClient.close();
    expect(await earlyError).toMatchObject({ code: "CLOSED" });
    await earlyClosing;
    expect(earlyConnections).toBe(1);
    expect(earlyClient.closed).toBe(true);

    const home = harness.createHome();
    let connections = 0;
    const secondHelloSeen = deferred();
    const secondClosed = deferred();
    trackServer(await startFakeServer(home.socketPath, async (peer) => {
      connections += 1;
      const connection = connections;
      const hello = await peer.readFrame();
      if (connection === 1) {
        peer.send(helloResult(
          hello as Extract<ClientFrame, { method: "hello" }>,
          home.config.installation,
        ));
        await peer.waitClosed();
      } else {
        secondHelloSeen.resolve();
        await peer.waitClosed();
        secondClosed.resolve();
      }
    }));
    const client = trackClient(await createClient({
      socketPath: home.socketPath,
      installation: home.config.installation,
      client: "test",
    }));
    const pending = client.reconnect();
    const pendingError = captureClientError(pending);
    await secondHelloSeen.promise;
    const closing = client.close();
    expect(await pendingError).toMatchObject({ code: "CLOSED" });
    await closing;
    await secondClosed.promise;
    expect(connections).toBe(2);
    expect(client.closed).toBe(true);
    expect(client.connected).toBe(false);
    expect(await captureClientError(client.status())).toMatchObject({ code: "CLOSED" });
    expect(await captureClientError(client.reconnect())).toMatchObject({ code: "CLOSED" });
  });

  test("coalesces concurrent reconnect attempts onto one connection", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    let connections = 0;
    const secondHelloSeen = deferred();
    const releaseHello = deferred();
    trackServer(await startFakeServer(home.socketPath, async (peer) => {
      connections += 1;
      const connection = connections;
      const hello = await peer.readFrame();
      if (connection === 1) {
        peer.send(helloResult(
          hello as Extract<ClientFrame, { method: "hello" }>,
          home.config.installation,
        ));
        await peer.waitClosed();
      } else {
        secondHelloSeen.resolve();
        await releaseHello.promise;
        peer.send(helloResult(
          hello as Extract<ClientFrame, { method: "hello" }>,
          home.config.installation,
        ));
        await peer.waitClosed();
      }
    }));
    const client = trackClient(await createClient({
      socketPath: home.socketPath,
      installation: home.config.installation,
      client: "test",
    }));
    const first = client.reconnect();
    const second = client.reconnect();
    expect(second).toBe(first);
    try {
      await secondHelloSeen.promise;
      releaseHello.resolve();
      await Promise.all([first, second]);
    } finally {
      releaseHello.resolve();
    }
    expect(connections).toBe(2);
    expect(client.connected).toBe(true);
    await client.close();
  });

  test("bounds subscription queue and surfaces overflow without advancing cursor past lost events", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    const subscribeCursors: number[] = [];
    const secondSubscribeSeen = deferred();
    trackServer(await startFakeServer(home.socketPath, async (peer) => {
      const hello = await peer.readFrame();
      peer.send(helloResult(
        hello as Extract<ClientFrame, { method: "hello" }>,
        home.config.installation,
      ));
      const firstSubscribe = await peer.readFrame();
      expect(firstSubscribe.method).toBe("events.subscribe");
      if (firstSubscribe.method !== "events.subscribe") return;
      subscribeCursors.push(firstSubscribe.params.cursor);
      peer.send(subscribeResult(firstSubscribe.id, firstSubscribe.params.cursor));
      for (let sequence = 1; sequence <= 6; sequence += 1) peer.send(eventFrame(sequence));
      const statusRequest = await peer.readFrame();
      expect(statusRequest.method).toBe("daemon.status");
      peer.send(statusFrame(statusRequest.id, fakeStatus(home)));
      const secondSubscribe = await peer.readFrame();
      expect(secondSubscribe.method).toBe("events.subscribe");
      if (secondSubscribe.method !== "events.subscribe") return;
      subscribeCursors.push(secondSubscribe.params.cursor);
      secondSubscribeSeen.resolve();
      peer.send(subscribeResult(secondSubscribe.id, secondSubscribe.params.cursor));
      peer.send(eventFrame(secondSubscribe.params.cursor + 1));
      await peer.waitClosed();
    }));
    const client = trackClient(await createClient({
      socketPath: home.socketPath,
      installation: home.config.installation,
      client: "test",
      maxQueuedEvents: 3,
      deadlineMs: 1_000,
    }));
    const subscription = await client.subscribe(0);
    expect(await client.status()).toMatchObject({ ready: true });
    expect(subscription.cursor).toBe(3);
    expect((await subscription.next()).sequence).toBe(1);
    expect((await subscription.next()).sequence).toBe(2);
    expect((await subscription.next()).sequence).toBe(3);
    const overflow = await captureClientError(subscription.next());
    expect(overflow).toBeInstanceOf(ClientError);
    expect(overflow).toMatchObject({ code: "OVERFLOW", retryable: false });
    expect(subscription.cursor).toBe(3);
    expect(subscription.closed).toBe(true);
    const resumed = await client.subscribe(subscription.cursor);
    await secondSubscribeSeen.promise;
    expect(subscribeCursors).toEqual([0, 3]);
    expect((await resumed.next()).sequence).toBe(4);
  });

  test("admits subscribe only after readiness and reports starting status through the CLI", async () => {
    const harness = makeHarness();
    const home = harness.createHome();
    seedEvents(home, 1, "admit");
    const entered = deferred();
    const release = deferred();
    const starting = startDaemon(home.config, {
      recoveryBarrier: async () => {
        entered.resolve();
        await release.promise;
      },
    });
    let handle: DaemonHandle | undefined;
    try {
      await entered.promise;
      const cliStarting = await runCliCommand(
        ["daemon", "status", "--json", "--instance", "test", "--home", home.home],
        home,
      );
      expect(cliStarting).toMatchObject({ code: 0, signal: null });
      expect(cliStarting.stderr).toBe("");
      expect(JSON.parse(cliStarting.stdout.trim())).toEqual({
        version: DAEMON_VERSION,
        installation: home.config.installation,
        home: home.home,
        schemaVersion: STORE_SCHEMA_VERSION,
        recoveryStage: "starting",
        ready: false,
        revision: 1,
        lastSequence: 1,
      });

      const client = trackClient(await createClient({
        socketPath: home.socketPath,
        installation: home.config.installation,
        client: "test",
      }));
      expect(await client.status()).toMatchObject({ recoveryStage: "starting", ready: false });
      const admission = await captureClientError(client.subscribe(0));
      expect(admission).toBeInstanceOf(ClientError);
      expect(admission).toMatchObject({
        code: "UNAVAILABLE",
        retryable: true,
        method: "events.subscribe",
      });
      expect((await client.status()).ready).toBe(false);

      release.resolve();
      handle = trackHandle(await starting);
      expect(await client.status()).toMatchObject({ recoveryStage: "ready", ready: true });
      const subscription = await client.subscribe(0);
      expect((await subscription.next()).sequence).toBe(1);

      const cliReady = await runCliCommand(
        ["daemon", "status", "--json", "--instance", "test", "--home", home.home],
        home,
      );
      expect(cliReady.code).toBe(0);
      expect(JSON.parse(cliReady.stdout.trim())).toMatchObject({
        recoveryStage: "ready",
        ready: true,
        lastSequence: 1,
      });
    } finally {
      release.resolve();
      if (handle === undefined) {
        try {
          const late = await starting;
          await late.close();
        } catch {
          // Startup may already have been released during cleanup.
        }
      }
    }
  });
});

describe("CLI loop source authorization (R2)", () => {
  test("rejects --contract mixed with inline sources before reading the file or contacting a daemon", async () => {
    const home = makeHarness().createHome();
    const missingContract = join(home.root, "missing-contract.yaml");
    const modelCanary = "sk-cliMixedCanary1234567890";
    const target = ["--instance", "test", "--home", home.home];
    const mixedCases: readonly (readonly string[])[] = [
      ["start", "inline goal", "--contract", missingContract, "--yes", "--json", ...target],
      ["start", "--contract", missingContract, "--model", modelCanary, "--yes", "--json", ...target],
      ["start", "--model", "fixture/model", "--contract", missingContract, "--yes", ...target],
      ["start", "--provider", "fixture", "--contract", missingContract, "--yes", ...target],
      ["start", "--check", 'unit=["true"]', "--contract", missingContract, "--yes", ...target],
      ["start", "--acceptance", "A1=nope", "--contract", missingContract, "--yes", ...target],
      ["start", "--review", "independent", "--contract", missingContract, "--yes", ...target],
      ["start", "--policy", "local", "--contract", missingContract, "--yes", ...target],
      ["start", "--limits", "{}", "--contract", missingContract, "--yes", ...target],
      ["start", "--max-attempts", "2", "--contract", missingContract, "--yes", ...target],
      ["start", "--max-cost-micros", "10", "--contract", missingContract, ...target],
    ];
    for (const args of mixedCases) {
      const result = await runCliCommand(args, home);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("INVALID_ARGUMENT");
      expect(result.stderr).toContain("Use either --contract or inline goal options");
      // Rejection precedes contract-file reading and any daemon contact.
      expect(result.stderr).not.toContain("Contract file is unavailable");
      expect(result.stderr.includes(modelCanary)).toBe(false);
    }

    // Legitimate combinations pass the mixed-source gate and fail later
    // (no daemon is running in this home), never as a usage rejection.
    const plain = await runCliCommand(
      ["start", "Fix the fixture", "--json", ...target],
      home,
    );
    expect(plain.code).toBe(10);
    expect(plain.stderr).not.toContain("Use either");
    const contractOnly = await runCliCommand(
      ["start", "--contract", missingContract, "--project", home.root, "--yes", "--json", ...target],
      home,
    );
    expect(contractOnly.stderr).not.toContain("Use either");
    expect(contractOnly.code).not.toBe(0);
    const help = await runCliCommand(["start", "--contract", missingContract, "--help"], home);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Loop commands");
  });
});
