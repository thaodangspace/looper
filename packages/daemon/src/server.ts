import { chmodSync, linkSync, lstatSync, unlinkSync } from "node:fs";
import net, { type Socket } from "node:net";
import {
  ActiveFrameReader, encodeActiveFrame, HELLO_CAPABILITIES, LOOP_HELLO_OPT_IN, MAX_FRAME_BYTES,
  negotiateHello, ProtocolError,
  type ActiveClientFrame, type ActiveServerFrame, type DaemonStatus, type ErrorCode,
  type EventFrame, type Installation, type LoopCommand, type WireError,
} from "@looper/protocol";
import type { ResolvedConfig } from "./config.js";
import { DAEMON_VERSION, HealthMonitor } from "./health.js";
import {
  acquireHomeOwnership, assertPrivateHome, assertSocketPathLength, DaemonError,
  socketPathFor, stagingSocketPathFor,
} from "./owner.js";
import {
  DEFAULT_READ_LIMIT, openStore, StoreError, type Store,
} from "./storage/database.js";
import type { EventPage } from "./storage/events.js";
import {
  assertLoopResumeBinding, controlLoopCommandWithOutcome, inspectLoopCommand, listLoopCommand,
  LoopControlError, previewLoopCommand, readLoopLogsCommand, startLoopCommand,
} from "./controls.js";
import { createLoopRunner, redactWithWorkerSecrets, type LoopRunner } from "./runner.js";

const MAX_QUEUE_BYTES = 8 * MAX_FRAME_BYTES;
const MIN_FRAME_BYTES = 1024;
const SHUTDOWN_GRACE_MS = 500;
const SOCKET_PROBE_TIMEOUT_MS = 500;

export interface StartDaemonOptions {
  readonly clock?: () => Date;
  readonly recoveryBarrier?: () => void | Promise<void>;
  readonly signal?: AbortSignal;
}

export interface DaemonHandle {
  readonly home: string;
  readonly socketPath: string;
  readonly version: string;
  readonly installation: Installation;
  status(): DaemonStatus;
  close(): Promise<void>;
}

interface NormalizedOptions {
  readonly clock: () => Date;
  readonly recoveryBarrier: () => void | Promise<void>;
  readonly signal: AbortSignal | undefined;
}

function validateConfig(config: unknown): ResolvedConfig {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new DaemonError("INVALID_CONFIG", "Invalid daemon configuration");
  }
  const record = config as Partial<ResolvedConfig>;
  if (
    typeof record.home !== "string" || !record.home.startsWith("/") ||
    record.home.includes("\0")
  ) {
    throw new DaemonError("INVALID_CONFIG", "Invalid daemon configuration");
  }
  const installation = record.installation;
  if (
    typeof installation !== "object" || installation === null ||
    !["stable", "dev", "test"].includes(installation.instance) ||
    typeof installation.installationId !== "string" ||
    !/^[a-zA-Z0-9._:-]{1,128}$/.test(installation.installationId)
  ) {
    throw new DaemonError("INVALID_CONFIG", "Invalid daemon configuration");
  }
  const transport = record.transport;
  if (
    typeof transport !== "object" || transport === null ||
    !Number.isSafeInteger(transport.maxFrameBytes) ||
    transport.maxFrameBytes < MIN_FRAME_BYTES || transport.maxFrameBytes > MAX_FRAME_BYTES ||
    !Number.isSafeInteger(transport.maxQueueBytes) ||
    transport.maxQueueBytes < transport.maxFrameBytes + 1 ||
    transport.maxQueueBytes > MAX_QUEUE_BYTES
  ) {
    throw new DaemonError("INVALID_CONFIG", "Invalid daemon configuration");
  }
  if (record.schemaVersion !== 1) {
    throw new DaemonError("INVALID_CONFIG", "Invalid daemon configuration");
  }
  return config as ResolvedConfig;
}

function validateOptions(options: unknown): NormalizedOptions {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new DaemonError("INVALID_CONFIG", "Invalid daemon options");
  }
  const record = options as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!["clock", "recoveryBarrier", "signal"].includes(key)) {
      throw new DaemonError("INVALID_CONFIG", "Invalid daemon options");
    }
  }
  if (record.clock !== undefined && typeof record.clock !== "function") {
    throw new DaemonError("INVALID_CONFIG", "Invalid daemon options");
  }
  if (record.recoveryBarrier !== undefined && typeof record.recoveryBarrier !== "function") {
    throw new DaemonError("INVALID_CONFIG", "Invalid daemon options");
  }
  if (record.signal !== undefined && !(record.signal instanceof AbortSignal)) {
    throw new DaemonError("INVALID_CONFIG", "Invalid daemon options");
  }
  return {
    clock: (record.clock as (() => Date) | undefined) ?? (() => new Date()),
    recoveryBarrier:
      (record.recoveryBarrier as (() => void | Promise<void>) | undefined) ??
      (() => undefined),
    signal: record.signal as AbortSignal | undefined,
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DaemonError("ABORTED", "Daemon start aborted");
}

async function waitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return await promise;
  throwIfAborted(signal);
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup();
      reject(new DaemonError("ABORTED", "Daemon start aborted"));
    };
    const cleanup = (): void => {
      signal.removeEventListener("abort", onAbort);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function mapStoreOpenError(error: unknown): DaemonError {
  if (error instanceof StoreError) {
    if (error.code === "SCHEMA_NEWER") {
      return new DaemonError("STORE_SCHEMA_NEWER", "Store schema is newer than supported");
    }
    if (error.code === "MIGRATION_FAILED") {
      return new DaemonError("STORE_MIGRATION_FAILED", "Store migration failed");
    }
  }
  return new DaemonError("STORE_FAILED", "Store failed to open");
}

function inspectSocketPathType(socketPath: string): ReturnType<typeof lstatSync> | undefined {
  let stat;
  try {
    stat = lstatSync(socketPath, { throwIfNoEntry: false });
  } catch {
    throw new DaemonError("UNSAFE_SOCKET_PATH", "Unable to inspect socket path");
  }
  if (stat === undefined) return undefined;
  if (!stat.isSocket() || stat.isSymbolicLink()) {
    throw new DaemonError("UNSAFE_SOCKET_PATH", "Socket path is not a Unix socket");
  }
  return stat;
}

function probeEndpoint(socketPath: string): Promise<"live" | "stale"> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ path: socketPath });
    let settled = false;
    const finish = (result: "live" | "stale"): void => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.setTimeout(0);
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(SOCKET_PROBE_TIMEOUT_MS);
    socket.once("connect", () => finish("live"));
    socket.once("timeout", () => finish("live"));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "ECONNREFUSED" || error.code === "ENOENT" ? "stale" : "live");
    });
  });
}

async function inspectSocketPath(socketPath: string): Promise<"absent" | "stale"> {
  const initial = inspectSocketPathType(socketPath);
  if (initial === undefined) return "absent";
  const probe = await probeEndpoint(socketPath);
  if (probe === "live") {
    throw new DaemonError("LIVE_SOCKET", "Socket path is in use");
  }
  let current;
  try {
    current = lstatSync(socketPath, { throwIfNoEntry: false });
  } catch {
    throw new DaemonError("UNSAFE_SOCKET_PATH", "Unable to inspect socket path");
  }
  if (current === undefined) return "absent";
  if (
    !current.isSocket() || current.isSymbolicLink() ||
    current.dev !== initial.dev || current.ino !== initial.ino
  ) {
    throw new DaemonError("UNSAFE_SOCKET_PATH", "Socket path changed during inspection");
  }
  return "stale";
}

async function prepareSocketPath(socketPath: string): Promise<void> {
  const state = await inspectSocketPath(socketPath);
  if (state !== "stale") return;
  try {
    unlinkSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new DaemonError("SOCKET_PREPARE_FAILED", "Unable to remove stale socket");
    }
  }
}

function listenOnSocket(server: net.Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      server.off("error", onError);
      server.off("listening", onListening);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onListening = (): void => {
      cleanup();
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    try {
      server.listen({ path: socketPath, exclusive: true });
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

function secureSocket(socketPath: string): { readonly dev: number; readonly ino: number } {
  try {
    chmodSync(socketPath, 0o600);
  } catch {
    throw new DaemonError("UNSAFE_PERMISSIONS", "Unable to secure socket permissions");
  }
  let stat;
  try {
    stat = lstatSync(socketPath);
  } catch {
    throw new DaemonError("UNSAFE_PERMISSIONS", "Unable to verify socket permissions");
  }
  if (!stat.isSocket() || stat.isSymbolicLink()) {
    throw new DaemonError("UNSAFE_SOCKET_PATH", "Socket path is not a Unix socket");
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if ((uid !== undefined && stat.uid !== uid) || (stat.mode & 0o077) !== 0) {
    throw new DaemonError("UNSAFE_PERMISSIONS", "Socket must be owner-only");
  }
  return { dev: stat.dev, ino: stat.ino };
}

function verifyPublishedSocket(
  socketPath: string,
  owned: { readonly dev: number; readonly ino: number },
): void {
  let stat;
  try {
    stat = lstatSync(socketPath);
  } catch {
    throw new DaemonError("SOCKET_PREPARE_FAILED", "Unable to publish daemon socket");
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (
    !stat.isSocket() || stat.isSymbolicLink() ||
    stat.dev !== owned.dev || stat.ino !== owned.ino ||
    (uid !== undefined && stat.uid !== uid) || (stat.mode & 0o077) !== 0
  ) {
    throw new DaemonError("SOCKET_PREPARE_FAILED", "Unable to publish daemon socket");
  }
}

// Bind happens on a private staging pathname so Node/libuv only auto-unlinks
// that pathname. Publishing with link() is atomic and refuses to overwrite an
// existing live endpoint or unrelated file at the public pathname.
async function publishSocket(
  stagingPath: string,
  socketPath: string,
  owned: { readonly dev: number; readonly ino: number },
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      linkSync(stagingPath, socketPath);
      verifyPublishedSocket(socketPath, owned);
      return;
    } catch (error) {
      if (error instanceof DaemonError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new DaemonError("SOCKET_PREPARE_FAILED", "Unable to publish daemon socket");
      }
      const state = await inspectSocketPath(socketPath);
      if (state === "stale") await prepareSocketPath(socketPath);
    }
  }
  throw new DaemonError("SOCKET_PREPARE_FAILED", "Unable to publish daemon socket");
}

function removeOwnedSocket(
  socketPath: string,
  owned: { readonly dev: number; readonly ino: number } | undefined,
): void {
  if (!owned) return;
  let stat;
  try {
    stat = lstatSync(socketPath, { throwIfNoEntry: false });
  } catch {
    return;
  }
  if (
    stat === undefined || !stat.isSocket() || stat.isSymbolicLink() ||
    stat.dev !== owned.dev || stat.ino !== owned.ino
  ) {
    return;
  }
  try {
    unlinkSync(socketPath);
  } catch {
    // A concurrent auto-unlink during server close is harmless.
  }
}

function closeServer(server: net.Server | undefined): Promise<void> {
  if (!server || !server.listening) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function waitForConnections(
  connections: ReadonlySet<Connection>,
  timeoutMs: number,
): Promise<void> {
  if (connections.size === 0) return Promise.resolve();
  const closed = Promise.all([...connections].map((connection) => connection.whenClosed));
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  return Promise.race([closed.then(() => undefined), timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

interface ConnectionContext {
  readonly config: ResolvedConfig;
  readonly store: Store;
  readonly health: HealthMonitor;
  readonly runner: LoopRunner;
  readonly onClose: (connection: Connection) => void;
}

class Connection {
  private readonly reader: ActiveFrameReader<"client">;
  private readonly maxFrameBytes: number;
  private readonly maxQueueBytes: number;
  private readonly closedPromise: Promise<void>;
  private resolveClosed!: () => void;
  private helloDone = false;
  private loopCapabilitiesNegotiated = false;
  private closed = false;
  private closing = false;
  private endCalled = false;
  private queue: Buffer[] = [];
  private queuedBytes = 0;
  private inFlightBytes = 0;
  private blocked = false;
  private pumping = false;
  private streamToken = 0;

  constructor(
    private readonly socket: Socket,
    private readonly context: ConnectionContext,
  ) {
    this.maxFrameBytes = context.config.transport.maxFrameBytes;
    this.maxQueueBytes = context.config.transport.maxQueueBytes;
    this.reader = new ActiveFrameReader<"client">("client", this.maxFrameBytes);
    this.closedPromise = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("end", () => this.onEnd());
    socket.on("drain", () => this.onDrain());
    socket.on("error", () => this.destroy());
    socket.on("close", () => this.markClosed());
  }

  get whenClosed(): Promise<void> {
    return this.closedPromise;
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelSubscription();
    this.queue = [];
    this.queuedBytes = 0;
    this.inFlightBytes = 0;
    this.context.onClose(this);
    this.resolveClosed();
  }

  destroy(): void {
    if (this.closed) return;
    this.markClosed();
    try {
      this.socket.destroy();
    } catch {
      // The connection is already accounted for as closed.
    }
  }

  drainAndClose(): void {
    if (this.closed) return;
    this.closing = true;
    this.cancelSubscription();
    this.maybeFinish();
  }

  private cancelSubscription(): void {
    this.streamToken += 1;
  }

  private onData(chunk: Buffer): void {
    if (this.closed || this.closing) return;
    let frames: ActiveClientFrame[];
    try {
      frames = this.reader.push(chunk);
    } catch (error) {
      this.handleProtocolError(error);
      return;
    }
    for (const frame of frames) {
      if (this.closed || this.closing) break;
      void this.handleFrame(frame).catch(() => this.destroy());
    }
  }

  private onEnd(): void {
    if (this.closed) return;
    try {
      this.reader.finish();
    } catch (error) {
      this.handleProtocolError(error);
      return;
    }
    this.closing = true;
    this.cancelSubscription();
    this.maybeFinish();
  }

  private onDrain(): void {
    if (this.closed) return;
    this.blocked = false;
    this.maybeFinish();
    this.pump();
  }

  private handleProtocolError(error: unknown): void {
    if (error instanceof ProtocolError) {
      if (error.requestId !== undefined) {
        this.sendErrorAndClose(
          error.requestId,
          error.code,
          error.code === "INCOMPATIBLE"
            ? "Incompatible protocol or installation"
            : "Invalid request frame",
          false,
        );
      } else {
        this.destroy();
      }
      return;
    }
    this.destroy();
  }

  private async handleFrame(frame: ActiveClientFrame): Promise<void> {
    if (!this.helloDone) {
      if (frame.method !== "hello") {
        this.sendErrorAndClose(frame.id, "INVALID_INPUT", "hello must be the first request", false);
        return;
      }
      this.handleHello(frame.id, frame.params);
      return;
    }
    if (frame.method === "hello") {
      this.sendErrorAndClose(frame.id, "INVALID_INPUT", "hello was already completed", false);
      return;
    }
    if (frame.method === "daemon.status") {
      this.handleStatus(frame.id);
      return;
    }
    if (frame.method === "events.subscribe") {
      this.handleSubscribe(frame.id, frame.params.cursor);
      return;
    }
    if (!frame.method.startsWith("loop.")) {
      this.sendErrorAndClose(frame.id, "INVALID_INPUT", "Unsupported method", false);
      return;
    }
    if (!this.loopCapabilitiesNegotiated) {
      this.sendErrorAndClose(
        frame.id,
        "INCOMPATIBLE",
        "Loop capabilities were not negotiated",
        false,
      );
      return;
    }
    if (this.context.health.snapshot().recoveryStage !== "ready") {
      this.sendError(frame.id, "UNAVAILABLE", "Daemon is not ready", true);
      return;
    }
    await this.handleLoopCommand(frame as LoopCommand);
  }

  private async handleLoopCommand(frame: LoopCommand): Promise<void> {
    try {
      switch (frame.method) {
        case "loop.preview": {
          const result = await previewLoopCommand(
            frame.params,
            this.context.config.home,
            this.context.config.digest,
          );
          this.sendFrame({ v: 1, id: frame.id, kind: "result", method: "loop.preview", result });
          return;
        }
        case "loop.start": {
          const outcome = await startLoopCommand(
            this.context.store,
            this.context.config.home,
            frame.params,
            frame.key,
            this.context.config.digest,
          );
          if (outcome.created) this.context.runner.kick(outcome.result.loopId);
          this.sendFrame({
            v: 1, id: frame.id, kind: "result", method: "loop.start", result: outcome.result,
          });
          return;
        }
        case "loop.list": {
          const result = listLoopCommand(
            this.context.store,
            frame.params,
            this.context.config.home,
          );
          this.sendFrame({ v: 1, id: frame.id, kind: "result", method: "loop.list", result });
          return;
        }
        case "loop.inspect": {
          const result = inspectLoopCommand(
            this.context.store,
            frame.params,
            this.context.config.home,
          );
          this.sendFrame({ v: 1, id: frame.id, kind: "result", method: "loop.inspect", result });
          return;
        }
        case "loop.logs": {
          const result = readLoopLogsCommand(
            this.context.store,
            frame.params,
            this.context.config.home,
          );
          this.sendFrame({ v: 1, id: frame.id, kind: "result", method: "loop.logs", result });
          return;
        }
        case "loop.pause": {
          const outcome = controlLoopCommandWithOutcome(
            this.context.store,
            {
              method: "pause",
              loopId: frame.params.loopId,
              expectedRevision: frame.params.expectedRevision,
            },
            frame.key,
          );
          if (outcome.created) this.context.runner.notifyControl(frame.params.loopId);
          this.sendFrame({
            v: 1, id: frame.id, kind: "result", method: "loop.pause", result: outcome.result,
          });
          return;
        }
        case "loop.resume": {
          const outcome = controlLoopCommandWithOutcome(
            this.context.store,
            {
              method: "resume",
              loopId: frame.params.loopId,
              expectedRevision: frame.params.expectedRevision,
            },
            frame.key,
            {
              beforeNew: () => assertLoopResumeBinding(
                this.context.store,
                this.context.config.home,
                frame.params.loopId,
                this.context.config.digest,
              ),
            },
          );
          if (outcome.created) this.context.runner.notifyControl(frame.params.loopId);
          this.sendFrame({
            v: 1, id: frame.id, kind: "result", method: "loop.resume", result: outcome.result,
          });
          return;
        }
        case "loop.stop": {
          const outcome = controlLoopCommandWithOutcome(
            this.context.store,
            {
              method: "stop",
              loopId: frame.params.loopId,
              expectedRevision: frame.params.expectedRevision,
              emergency: frame.params.emergency,
            },
            frame.key,
          );
          if (outcome.created) this.context.runner.notifyControl(frame.params.loopId);
          this.sendFrame({
            v: 1, id: frame.id, kind: "result", method: "loop.stop", result: outcome.result,
          });
          return;
        }
      }
    } catch (error) {
      this.sendLoopControlError(frame.id, error);
    }
  }

  private safeWireMessage(message: string): string {
    const redacted = redactWithWorkerSecrets(this.context.config.home, message, {
      maxBytes: 1024,
    });
    const cleaned = redacted.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
    return cleaned.length === 0 ? "Loop command failed" : cleaned;
  }

  private safeSubscriptionId(value: string): string {
    // Event correlations are delivered verbatim to subscribers, so any
    // secret-bearing (configured or recognizable) correlation is replaced
    // rather than streamed. Sequence and type remain intact for cursors.
    if (redactWithWorkerSecrets(this.context.config.home, value) !== value) {
      return "redacted";
    }
    return /^[a-zA-Z0-9._:-]{1,128}$/.test(value) ? value : "redacted";
  }

  private sendLoopControlError(id: string, error: unknown): void {
    if (error instanceof LoopControlError) {
      this.sendError(id, error.code, this.safeWireMessage(error.message), error.options.retryable === true);
      return;
    }
    if (error instanceof StoreError) {
      if (error.code === "GAP") {
        const details: WireError["details"] = {};
        const first = error.details.firstSequence;
        const last = error.details.lastSequence;
        if (typeof first === "number" && Number.isSafeInteger(first) && first >= 1) {
          details.firstSequence = first;
        }
        if (typeof last === "number" && Number.isSafeInteger(last) && last >= 0) {
          details.lastSequence = last;
        }
        this.sendError(id, "GAP", "Event cursor is no longer available", false, details);
        return;
      }
      if (error.code === "STORE_CLOSED") {
        this.sendError(id, "UNAVAILABLE", "Daemon is stopping", true);
        return;
      }
      if (error.code === "INVALID_INPUT") {
        this.sendError(id, "INVALID_INPUT", "Invalid loop input", false);
        return;
      }
    }
    this.sendError(id, "INTERNAL", "Loop command failed", false);
  }

  private handleHello(id: string, params: Extract<ActiveClientFrame, { method: "hello" }>["params"]): void {
    let result;
    try {
      result = negotiateHello(params, this.context.config.installation, {
        capabilities: HELLO_CAPABILITIES,
      });
    } catch (error) {
      if (error instanceof ProtocolError) {
        this.sendErrorAndClose(id, error.code, "Incompatible protocol or installation", false);
      } else {
        this.sendErrorAndClose(id, "INTERNAL", "Unable to negotiate hello", false);
      }
      return;
    }
    if (this.sendFrame({ v: 1, id, kind: "result", method: "hello", result })) {
      this.helloDone = true;
      this.loopCapabilitiesNegotiated =
        params.capabilities?.includes(LOOP_HELLO_OPT_IN) === true &&
        result.capabilities.some((capability) => capability.startsWith("loop."));
    }
  }

  private handleStatus(id: string): void {
    try {
      const health = this.context.store.health();
      this.context.health.observe(health);
      this.sendFrame({
        v: 1,
        id,
        kind: "result",
        method: "daemon.status",
        result: this.context.health.snapshot(),
      });
    } catch (error) {
      if (error instanceof StoreError && error.code === "STORE_CLOSED") {
        this.sendError(id, "UNAVAILABLE", "Daemon is stopping", true);
      } else {
        this.sendError(id, "INTERNAL", "Unable to read daemon health", false);
      }
    }
  }

  private handleSubscribe(id: string, cursor: number): void {
    if (this.context.health.snapshot().recoveryStage !== "ready") {
      this.sendError(id, "UNAVAILABLE", "Daemon is not ready", true);
      return;
    }
    let page: EventPage;
    try {
      page = this.context.store.readEvents(cursor, DEFAULT_READ_LIMIT);
    } catch (error) {
      this.sendStoreError(id, error);
      return;
    }
    this.cancelSubscription();
    const token = this.streamToken;
    if (!this.sendFrame({
      v: 1,
      id,
      kind: "result",
      method: "events.subscribe",
      result: { cursor },
    })) {
      return;
    }
    void this.streamEvents(token, page).catch(() => {
      this.destroy();
    });
  }

  private sendStoreError(id: string, error: unknown): void {
    if (error instanceof StoreError) {
      if (error.code === "GAP") {
        const details: WireError["details"] = {};
        const first = error.details.firstSequence;
        const last = error.details.lastSequence;
        if (typeof first === "number" && Number.isSafeInteger(first) && first >= 1) {
          details.firstSequence = first;
        }
        if (typeof last === "number" && Number.isSafeInteger(last) && last >= 0) {
          details.lastSequence = last;
        }
        this.sendError(id, "GAP", "Event cursor is no longer available", false, details);
        return;
      }
      if (error.code === "INVALID_INPUT") {
        this.sendError(id, "INVALID_INPUT", "Invalid event cursor", false);
        return;
      }
      if (error.code === "STORE_CLOSED") {
        this.sendError(id, "UNAVAILABLE", "Daemon is stopping", true);
        return;
      }
    }
    this.sendError(id, "INTERNAL", "Unable to read events", false);
  }

  private async streamEvents(token: number, initialPage: EventPage): Promise<void> {
    let page = initialPage;
    while (!this.closed && !this.closing && token === this.streamToken) {
      for (const event of page.events) {
        if (this.closed || this.closing || token !== this.streamToken) return;
        const frame: EventFrame = {
          v: 1,
          kind: "event",
          sequence: event.sequence,
          type: event.type,
          timestamp: event.timestamp,
          correlationId: this.safeSubscriptionId(event.correlationId),
          ...(event.causationId === undefined
            ? {}
            : { causationId: this.safeSubscriptionId(event.causationId) }),
        };
        if (!this.sendFrame(frame)) return;
        await yieldToEventLoop();
      }
      if (!page.hasMore) return;
      try {
        page = this.context.store.readEvents(page.nextCursor, DEFAULT_READ_LIMIT);
      } catch {
        this.destroy();
        return;
      }
    }
  }

  private sendErrorAndClose(
    id: string,
    code: ErrorCode,
    message: string,
    retryable: boolean,
    details: WireError["details"] = {},
  ): void {
    if (this.closed) return;
    this.sendError(id, code, message, retryable, details);
    if (this.closed) return;
    this.closing = true;
    this.cancelSubscription();
    this.maybeFinish();
  }

  private sendError(
    id: string,
    code: ErrorCode,
    message: string,
    retryable: boolean,
    details: WireError["details"] = {},
  ): void {
    this.sendFrame({
      v: 1,
      id,
      kind: "error",
      error: { code, message, retryable, details },
    });
  }

  private sendFrame(frame: ActiveServerFrame): boolean {
    if (this.closed || this.endCalled) return false;
    let bytes: Buffer;
    try {
      bytes = encodeActiveFrame(frame, "server", this.maxFrameBytes);
    } catch {
      this.destroy();
      return false;
    }
    if (
      bytes.length > this.maxQueueBytes ||
      this.queuedBytes + this.inFlightBytes + bytes.length > this.maxQueueBytes
    ) {
      this.destroy();
      return false;
    }
    this.queue.push(bytes);
    this.queuedBytes += bytes.length;
    this.pump();
    return true;
  }

  private pump(): void {
    if (this.pumping || this.closed || this.endCalled) return;
    this.pumping = true;
    try {
      while (!this.closed && !this.endCalled && !this.blocked && this.queue.length > 0) {
        const bytes = this.queue.shift()!;
        const size = bytes.length;
        this.queuedBytes -= size;
        this.inFlightBytes += size;
        let settledWrite = false;
        const onWritten = (error?: Error | null): void => {
          if (settledWrite) return;
          settledWrite = true;
          if (this.closed) return;
          this.inFlightBytes -= size;
          if (error) {
            this.destroy();
            return;
          }
          this.maybeFinish();
          this.pump();
        };
        const ok = this.socket.write(bytes, onWritten);
        if (!ok) {
          this.blocked = true;
          break;
        }
      }
    } finally {
      this.pumping = false;
    }
    if (!this.closed && !this.endCalled && !this.blocked && this.queue.length > 0) {
      this.pump();
    }
    this.maybeFinish();
  }

  private maybeFinish(): void {
    if (this.closed || !this.closing || this.endCalled) return;
    if (this.queuedBytes !== 0 || this.inFlightBytes !== 0 || this.queue.length !== 0) return;
    this.endCalled = true;
    try {
      this.socket.end();
    } catch {
      this.destroy();
    }
  }
}

export async function startDaemon(
  inputConfig: ResolvedConfig,
  inputOptions: StartDaemonOptions = {},
): Promise<DaemonHandle> {
  const config = validateConfig(inputConfig);
  const options = validateOptions(inputOptions);
  assertPrivateHome(config.home);
  const socketPath = socketPathFor(config.home);
  const stagingPath = stagingSocketPathFor(config.home);
  assertSocketPathLength(socketPath);
  assertSocketPathLength(stagingPath);
  throwIfAborted(options.signal);

  const owner = acquireHomeOwnership(config.home);
  let store: Store | undefined;
  let runner: LoopRunner | undefined;
  let server: net.Server | undefined;
  let ownedSocket: { readonly dev: number; readonly ino: number } | undefined;
  let stopping = false;
  let closePromise: Promise<void> | undefined;
  const connections = new Set<Connection>();
  const health = new HealthMonitor({
    version: DAEMON_VERSION,
    installation: config.installation,
    home: config.home,
  });

  const cleanup = async (drainConnections: boolean): Promise<void> => {
    try {
      try {
        try {
          if (drainConnections) {
            for (const connection of [...connections]) connection.drainAndClose();
            await waitForConnections(connections, SHUTDOWN_GRACE_MS);
          }
        } finally {
          for (const connection of [...connections]) connection.destroy();
        }
      } finally {
        await closeServer(server);
        removeOwnedSocket(stagingPath, ownedSocket);
        removeOwnedSocket(socketPath, ownedSocket);
      }
    } finally {
      try {
        if (runner !== undefined) await runner.close();
      } catch {
        // Finish releasing ownership even when active workers are already gone.
      }
      try {
        store?.close();
      } catch {
        // Finish releasing ownership even when the database is already closed.
      }
      owner.release();
    }
  };

  try {
    // Reject non-socket and live endpoints before touching the store.
    await inspectSocketPath(socketPath);
    await inspectSocketPath(stagingPath);
    throwIfAborted(options.signal);

    let opened: Store;
    try {
      opened = openStore(config.home, { clock: options.clock });
    } catch (error) {
      throw mapStoreOpenError(error);
    }
    store = opened;
    runner = createLoopRunner({
      store: opened,
      home: config.home,
      configDigest: config.digest,
    });
    health.observe(store.health());
    throwIfAborted(options.signal);

    for (const path of [socketPath, stagingPath]) {
      await prepareSocketPath(path).catch((error: unknown) => {
        if (error instanceof DaemonError) throw error;
        throw new DaemonError("SOCKET_PREPARE_FAILED", "Unable to prepare socket path");
      });
    }
    throwIfAborted(options.signal);

    const context: ConnectionContext = {
      config,
      store,
      health,
      runner,
      onClose: (connection) => {
        connections.delete(connection);
      },
    };
    server = net.createServer({ allowHalfOpen: true }, (socket) => {
      if (stopping) {
        socket.destroy();
        return;
      }
      const connection = new Connection(socket, context);
      connections.add(connection);
    });
    server.on("error", () => undefined);
    try {
      await listenOnSocket(server, stagingPath);
    } catch {
      throw new DaemonError("LISTEN_FAILED", "Unable to listen on daemon socket");
    }
    ownedSocket = secureSocket(stagingPath);
    await publishSocket(stagingPath, socketPath, ownedSocket);
    throwIfAborted(options.signal);

    health.setStage("starting");
    try {
      await waitWithAbort(
        Promise.resolve()
          .then(() => options.recoveryBarrier())
          .then(() => runner!.recover()),
        options.signal,
      );
    } catch (error) {
      if (error instanceof DaemonError) throw error;
      throw new DaemonError("RECOVERY_FAILED", "Daemon recovery failed");
    }
    throwIfAborted(options.signal);
    health.observe(store.health());
    health.setStage("ready");

    const handle: DaemonHandle = {
      home: config.home,
      socketPath,
      version: health.snapshot().version,
      installation: { ...config.installation },
      status: (): DaemonStatus => {
        try {
          if (store !== undefined) health.observe(store.health());
        } catch {
          // Keep the last observed health while stopping.
        }
        return health.snapshot();
      },
      close: (): Promise<void> => {
        if (closePromise !== undefined) return closePromise;
        stopping = true;
        health.setStage("stopping");
        closePromise = cleanup(true);
        return closePromise;
      },
    };
    return handle;
  } catch (error) {
    health.setStage("blocked");
    await cleanup(false);
    if (error instanceof DaemonError) throw error;
    throw new DaemonError("INTERNAL", "Daemon failed to start");
  }
}
