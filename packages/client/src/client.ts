import { createHash } from "node:crypto";
import net, { type Socket } from "node:net";
import { isAbsolute } from "node:path";
import {
  ActiveFrameReader, assertInstallation, encodeActiveFrame, installationSchema, LOOP_HELLO_OPT_IN,
  ProtocolError,
  type ActiveClientFrame, type ActiveServerFrame, type ClientFrame, type DaemonStatus,
  type EventFrame, type Hello, type Installation, type LoopInspectResult, type LoopListResult,
  type LoopLogsResult, type LoopMethod, type LoopPauseResult, type LoopPreviewParams,
  type LoopPreviewResult, type LoopResumeResult, type LoopStartParams, type LoopStartResult,
  type LoopStopResult,
} from "@looper/protocol";
import {
  ClientError, Connection, DEFAULT_REQUEST_DEADLINE_MS, resolveDeadline,
  validateMaxFrameBytes, type RequestOptions,
} from "./connection.js";

export const DEFAULT_MAX_QUEUED_EVENTS = 256;
export const MAX_QUEUED_EVENTS = 4_096;

const CLIENT_TYPES: readonly Hello["client"][] = ["cli", "tui", "pi-extension", "test"];
const CLIENT_OPTION_KEYS = [
  "socketPath", "installation", "client", "deadlineMs", "maxFrameBytes", "maxQueuedEvents",
] as const;

export interface ClientOptions {
  readonly socketPath: string;
  readonly installation: Installation;
  readonly client?: Hello["client"];
  readonly deadlineMs?: number;
  readonly maxFrameBytes?: number;
  readonly maxQueuedEvents?: number;
}

export type SubscriptionOptions = RequestOptions;

export interface EventSubscription extends AsyncIterable<EventFrame> {
  /** Highest accepted event sequence, or the initial cursor before any event. */
  readonly cursor: number;
  readonly closed: boolean;
  next(options?: RequestOptions): Promise<EventFrame>;
  close(): void;
  [Symbol.asyncIterator](): AsyncIterator<EventFrame>;
}

export interface LoopMutationOptions extends RequestOptions {
  /** Explicit mutation key for receipt-first replay or conflict tests. */
  readonly key?: string;
}

export interface LoopListParamsInput {
  readonly projectId?: string;
  readonly limit?: number;
}

export interface LoopLogsParamsInput {
  readonly loopId: string;
  readonly cursor?: number;
  readonly limit?: number;
}

export interface LoopStopParamsInput {
  readonly loopId: string;
  readonly expectedRevision: number;
  readonly emergency?: boolean;
}

export interface LooperClient {
  readonly socketPath: string;
  readonly installation: Installation;
  readonly connected: boolean;
  readonly closed: boolean;
  status(options?: RequestOptions): Promise<DaemonStatus>;
  subscribe(cursor: number, options?: SubscriptionOptions): Promise<EventSubscription>;
  reconnect(options?: RequestOptions): Promise<void>;
  close(): Promise<void>;
  previewLoop(params: LoopPreviewParams, options?: RequestOptions): Promise<LoopPreviewResult>;
  startLoop(params: LoopStartParams, options?: LoopMutationOptions): Promise<LoopStartResult>;
  listLoops(params?: LoopListParamsInput, options?: RequestOptions): Promise<LoopListResult>;
  inspectLoop(
    params: { readonly loopId: string },
    options?: RequestOptions,
  ): Promise<LoopInspectResult>;
  readLoopLogs(
    params: LoopLogsParamsInput,
    options?: RequestOptions,
  ): Promise<LoopLogsResult>;
  pauseLoop(
    params: { readonly loopId: string; readonly expectedRevision: number },
    options?: LoopMutationOptions,
  ): Promise<LoopPauseResult>;
  resumeLoop(
    params: { readonly loopId: string; readonly expectedRevision: number },
    options?: LoopMutationOptions,
  ): Promise<LoopResumeResult>;
  stopLoop(
    params: LoopStopParamsInput,
    options?: LoopMutationOptions,
  ): Promise<LoopStopResult>;
}

interface LoopResultMap {
  readonly "loop.preview": LoopPreviewResult;
  readonly "loop.start": LoopStartResult;
  readonly "loop.list": LoopListResult;
  readonly "loop.inspect": LoopInspectResult;
  readonly "loop.logs": LoopLogsResult;
  readonly "loop.pause": LoopPauseResult;
  readonly "loop.resume": LoopResumeResult;
  readonly "loop.stop": LoopStopResult;
}
const MUTATION_METHODS: ReadonlySet<LoopMethod> = new Set([
  "loop.start", "loop.pause", "loop.resume", "loop.stop",
]);

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

function defaultMutationKey(method: LoopMethod, params: unknown): string {
  const digest = createHash("sha256").update(stableStringify(params), "utf8").digest("hex");
  return `${method.replaceAll(".", "-")}-${digest.slice(0, 32)}`;
}

interface NormalizedClientOptions {
  readonly socketPath: string;
  readonly installation: Installation;
  readonly client: Hello["client"];
  readonly deadlineMs: number;
  readonly maxFrameBytes: number;
  readonly maxQueuedEvents: number;
}

function parseOptions(input: unknown): NormalizedClientOptions {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ClientError("INVALID_INPUT", "Invalid client options");
  }
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(CLIENT_OPTION_KEYS as readonly string[]).includes(key)) {
      throw new ClientError("INVALID_INPUT", "Invalid client options");
    }
  }
  const socketPath = record.socketPath;
  if (
    typeof socketPath !== "string" || !isAbsolute(socketPath) ||
    socketPath.includes("\0") || socketPath.length > 4096
  ) {
    throw new ClientError("INVALID_INPUT", "Invalid client socket path");
  }
  const installation = installationSchema.safeParse(record.installation);
  if (!installation.success) {
    throw new ClientError("INVALID_INPUT", "Invalid client installation");
  }
  const client = record.client ?? "cli";
  if (typeof client !== "string" || !(CLIENT_TYPES as readonly string[]).includes(client)) {
    throw new ClientError("INVALID_INPUT", "Invalid client type");
  }
  const deadlineMs = resolveDeadline(
    record.deadlineMs as number | undefined,
    DEFAULT_REQUEST_DEADLINE_MS,
  );
  const maxFrameBytes = validateMaxFrameBytes(record.maxFrameBytes as number | undefined);
  const queued = record.maxQueuedEvents;
  if (
    queued !== undefined &&
    (!Number.isSafeInteger(queued) || (queued as number) < 1 || (queued as number) > MAX_QUEUED_EVENTS)
  ) {
    throw new ClientError("INVALID_INPUT", "Invalid event queue limit");
  }
  return {
    socketPath,
    installation: {
      instance: installation.data.instance,
      installationId: installation.data.installationId,
    },
    client: client as Hello["client"],
    deadlineMs,
    maxFrameBytes,
    maxQueuedEvents: (queued as number | undefined) ?? DEFAULT_MAX_QUEUED_EVENTS,
  };
}

interface SubscriptionWaiter {
  readonly resolve: (event: EventFrame) => void;
  readonly reject: (error: ClientError) => void;
  timer: NodeJS.Timeout | undefined;
}

class Subscription implements EventSubscription {
  private watermark: number;
  private readonly queue: EventFrame[] = [];
  private readonly waiters: SubscriptionWaiter[] = [];
  private closedFlag = false;
  private endError: ClientError | undefined;
  private disconnectedError: ClientError | undefined;
  private closeListener: (() => void) | undefined;

  constructor(
    cursor: number,
    private readonly defaultDeadlineMs: number,
    private readonly maxQueuedEvents: number,
  ) {
    this.watermark = cursor;
  }

  get cursor(): number {
    return this.watermark;
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  setCloseListener(listener: () => void): void {
    this.closeListener = listener;
  }

  accept(event: EventFrame): void {
    if (this.closedFlag) return;
    if (event.sequence <= this.watermark) return;
    if (this.queue.length >= this.maxQueuedEvents) {
      this.fail(new ClientError("OVERFLOW", "Subscription event queue overflow", {
        retryable: false,
      }));
      return;
    }
    this.watermark = event.sequence;
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      waiter.resolve(event);
    } else {
      this.queue.push(event);
    }
  }

  markDisconnected(error: ClientError): void {
    if (this.closedFlag) return;
    this.disconnectedError = error;
    this.rejectWaiters(error);
  }

  markConnected(): void {
    if (!this.closedFlag) this.disconnectedError = undefined;
  }

  fail(error: ClientError): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    this.endError = error;
    this.rejectWaiters(error);
    const listener = this.closeListener;
    this.closeListener = undefined;
    listener?.();
  }

  async next(options: RequestOptions = {}): Promise<EventFrame> {
    const deadlineMs = resolveDeadline(options.deadlineMs, this.defaultDeadlineMs);
    if (this.queue.length > 0) return this.queue.shift()!;
    if (this.closedFlag) {
      throw this.endError ?? new ClientError("CLOSED", "Subscription is closed", {
        retryable: false,
      });
    }
    if (this.disconnectedError !== undefined) throw this.disconnectedError;
    return await new Promise<EventFrame>((resolve, reject) => {
      const waiter: SubscriptionWaiter = { resolve, reject, timer: undefined };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(new ClientError("DEADLINE", "Event wait deadline exceeded", {
          retryable: false,
        }));
      }, deadlineMs);
      this.waiters.push(waiter);
    });
  }

  close(): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    this.endError = new ClientError("CLOSED", "Subscription is closed", { retryable: false });
    this.rejectWaiters(this.endError);
    this.queue.length = 0;
    const listener = this.closeListener;
    this.closeListener = undefined;
    listener?.();
  }

  [Symbol.asyncIterator](): AsyncIterator<EventFrame> {
    return {
      next: async (): Promise<IteratorResult<EventFrame>> => {
        try {
          return { value: await this.next(), done: false };
        } catch (error) {
          if (error instanceof ClientError && error.code === "CLOSED") {
            return { value: undefined, done: true };
          }
          throw error;
        }
      },
      return: async (): Promise<IteratorResult<EventFrame>> => {
        this.close();
        return { value: undefined, done: true };
      },
    };
  }

  private rejectWaiters(error: ClientError): void {
    for (const waiter of this.waiters.splice(0)) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }
}

class Client implements LooperClient {
  private connection: Connection | undefined;
  private connectingConnection: Connection | undefined;
  private activeSubscription: Subscription | undefined;
  private reconnectPromise: Promise<void> | undefined;
  private readonly closeController = new AbortController();
  private closedFlag = false;
  private closePromise: Promise<void> | undefined;
  private sequence = 0;
  private readonly loopSockets = new Set<Socket>();

  constructor(private readonly options: NormalizedClientOptions) {}

  static async create(options: NormalizedClientOptions): Promise<Client> {
    const client = new Client(options);
    const connection = await client.openConnection(options.deadlineMs);
    client.connection = connection;
    client.attachDisconnectHandler(connection);
    return client;
  }

  get socketPath(): string {
    return this.options.socketPath;
  }

  get installation(): Installation {
    return { ...this.options.installation };
  }

  get connected(): boolean {
    return !this.closedFlag && this.connection !== undefined && !this.connection.closed;
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  nextId(method: string): string {
    this.sequence += 1;
    return `${method.replaceAll(".", "-")}-${this.sequence}`;
  }

  private assertOpen(): void {
    if (this.closedFlag) throw new ClientError("CLOSED", "Client is closed");
  }

  private requireConnection(): Connection {
    if (this.connection === undefined || this.connection.closed) {
      throw new ClientError("DISCONNECTED", "Not connected; reconnect first", {
        retryable: false,
      });
    }
    return this.connection;
  }

  private attachDisconnectHandler(connection: Connection): void {
    connection.setDisconnectHandler(() => {
      if (this.connection !== connection) return;
      this.connection = undefined;
      const active = this.activeSubscription;
      if (active !== undefined && !active.closed) {
        active.markDisconnected(new ClientError(
          "DISCONNECTED", "Daemon connection closed; reconnect to continue", {
            retryable: false,
          },
        ));
      }
    });
  }

  private async openConnection(deadlineMs: number): Promise<Connection> {
    if (this.closedFlag) {
      throw new ClientError("CLOSED", "Client is closed", { retryable: false });
    }
    const connection = await Connection.connect({
      socketPath: this.options.socketPath,
      maxFrameBytes: this.options.maxFrameBytes,
      deadlineMs,
      signal: this.closeController.signal,
    });
    if (this.closedFlag) {
      await connection.close().catch(() => undefined);
      throw new ClientError("CLOSED", "Client is closed", { retryable: false });
    }
    this.connectingConnection = connection;
    try {
      const id = this.nextId("hello");
      const frame: ClientFrame = {
        v: 1,
        id,
        kind: "command",
        method: "hello",
        params: {
          majors: [1],
          client: this.options.client,
          installation: { ...this.options.installation },
        },
      };
      const response = await connection.request(frame, { deadlineMs });
      if (response.method !== "hello") {
        throw new ClientError("INVALID_RESPONSE", "Unexpected handshake response", {
          retryable: false,
          requestId: id,
          method: "hello",
        });
      }
      try {
        assertInstallation(response.result.installation, this.options.installation);
      } catch (error) {
        throw new ClientError(
          error instanceof ProtocolError && error.code === "INCOMPATIBLE"
            ? "INCOMPATIBLE"
            : "INVALID_RESPONSE",
          "Installation mismatch",
          { retryable: false, requestId: id, method: "hello" },
        );
      }
      if (response.result.major !== 1) {
        throw new ClientError("INCOMPATIBLE", "Unsupported protocol major", {
          retryable: false,
          requestId: id,
          method: "hello",
        });
      }
      if (this.closedFlag) {
        throw new ClientError("CLOSED", "Client is closed", { retryable: false });
      }
      return connection;
    } catch (error) {
      if (this.closedFlag) {
        await connection.close().catch(() => undefined);
        throw new ClientError("CLOSED", "Client is closed", { retryable: false });
      }
      await connection.close().catch(() => undefined);
      if (error instanceof ClientError) throw error;
      throw new ClientError("INTERNAL", "Handshake failed", { retryable: false });
    } finally {
      if (this.connectingConnection === connection) this.connectingConnection = undefined;
    }
  }

  private activate(connection: Connection, subscription: Subscription): void {
    const previous = this.activeSubscription;
    if (previous !== undefined && previous !== subscription) previous.close();
    this.activeSubscription = subscription;
    subscription.setCloseListener(() => {
      if (this.activeSubscription === subscription) this.activeSubscription = undefined;
    });
    connection.setEventHandler((event) => {
      if (this.connection === connection && this.activeSubscription === subscription) {
        subscription.accept(event);
      }
    });
  }

  async status(options: RequestOptions = {}): Promise<DaemonStatus> {
    this.assertOpen();
    const connection = this.requireConnection();
    const deadlineMs = resolveDeadline(options.deadlineMs, this.options.deadlineMs);
    const id = this.nextId("daemon.status");
    const frame: ClientFrame = {
      v: 1, id, kind: "command", method: "daemon.status", params: {},
    };
    const response = await connection.request(frame, { deadlineMs });
    if (response.method !== "daemon.status") {
      throw new ClientError("INVALID_RESPONSE", "Unexpected status response", {
        retryable: false,
        requestId: id,
        method: "daemon.status",
      });
    }
    try {
      assertInstallation(response.result.installation, this.options.installation);
    } catch {
      await this.dropConnection(connection);
      throw new ClientError("INCOMPATIBLE", "Installation mismatch", {
        retryable: false,
        requestId: id,
        method: "daemon.status",
      });
    }
    return response.result;
  }

  private async loopRequest<M extends LoopMethod>(
    method: M,
    params: Record<string, unknown>,
    options: LoopMutationOptions = {},
  ): Promise<LoopResultMap[M]> {
    this.assertOpen();
    const deadlineMs = resolveDeadline(options.deadlineMs, this.options.deadlineMs);
    let key: string | undefined;
    if (MUTATION_METHODS.has(method)) {
      key = options.key ?? defaultMutationKey(method, params);
      if (typeof key !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(key)) {
        throw new ClientError("INVALID_INPUT", "Invalid mutation key");
      }
    }
    const requestId = this.nextId(method);
    const helloId = this.nextId("hello");
    const errorMethod = method as unknown as ClientFrame["method"];
    const helloFrame = {
      v: 1,
      id: helloId,
      kind: "command",
      method: "hello",
      params: {
        majors: [1],
        client: this.options.client,
        installation: { ...this.options.installation },
        capabilities: [LOOP_HELLO_OPT_IN],
      },
    } as ActiveClientFrame;
    const commandFrame = {
      v: 1,
      id: requestId,
      kind: "command",
      method,
      params,
      ...(key === undefined ? {} : { key }),
    } as ActiveClientFrame;
    let helloBytes: Buffer;
    let commandBytes: Buffer;
    try {
      helloBytes = encodeActiveFrame(helloFrame, "client", this.options.maxFrameBytes);
      commandBytes = encodeActiveFrame(commandFrame, "client", this.options.maxFrameBytes);
    } catch {
      throw new ClientError("INVALID_INPUT", "Invalid request frame", {
        retryable: false,
        requestId,
        method: errorMethod,
      });
    }
    if (this.closedFlag) {
      throw new ClientError("CLOSED", "Client is closed", { retryable: false });
    }
    const socket = net.createConnection({ path: this.options.socketPath });
    this.loopSockets.add(socket);
    const reader = new ActiveFrameReader<"server">("server", this.options.maxFrameBytes);
    const queue: ActiveServerFrame[] = [];
    let waiter: { resolve: (frame: ActiveServerFrame) => void; reject: (error: ClientError) => void } | undefined;
    let failure: ClientError | undefined;
    let commandSent = false;
    const rejectPending = (error: ClientError): void => {
      if (failure !== undefined) return;
      failure = error;
      if (waiter !== undefined) {
        const pending = waiter;
        waiter = undefined;
        pending.reject(error);
      }
      socket.destroy();
    };
    const onData = (chunk: Buffer): void => {
      if (failure !== undefined) return;
      try {
        for (const frame of reader.push(chunk)) {
          if (waiter !== undefined) {
            const pending = waiter;
            waiter = undefined;
            pending.resolve(frame);
          } else {
            queue.push(frame);
          }
        }
      } catch {
        rejectPending(new ClientError("INVALID_RESPONSE", "Invalid server frame", {
          retryable: false,
          requestId,
          method: errorMethod,
        }));
      }
    };
    const onError = (): void => {
      rejectPending(new ClientError(
        commandSent ? "UNKNOWN_OUTCOME" : "UNAVAILABLE",
        commandSent
          ? "Connection closed before response; outcome unknown"
          : "Daemon is unavailable",
        { retryable: !commandSent, requestId, method: errorMethod },
      ));
    };
    const onClose = (): void => {
      if (failure !== undefined) return;
      if (this.closedFlag) {
        rejectPending(new ClientError("CLOSED", "Client is closed", { retryable: false }));
        return;
      }
      rejectPending(new ClientError(
        commandSent ? "UNKNOWN_OUTCOME" : "UNAVAILABLE",
        commandSent
          ? "Connection closed before response; outcome unknown"
          : "Daemon is unavailable",
        { retryable: !commandSent, requestId, method: errorMethod },
      ));
    };
    const onAbort = (): void => {
      rejectPending(new ClientError("CLOSED", "Client is closed", { retryable: false }));
    };
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
    this.closeController.signal.addEventListener("abort", onAbort, { once: true });
    if (this.closeController.signal.aborted) onAbort();
    const timer = setTimeout(() => {
      rejectPending(new ClientError("DEADLINE", "Request deadline exceeded; outcome unknown", {
        retryable: false,
        requestId,
        method: errorMethod,
      }));
    }, deadlineMs);
    timer.unref?.();
    const nextFrame = (): Promise<ActiveServerFrame> => {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      if (failure !== undefined) return Promise.reject(failure);
      return new Promise<ActiveServerFrame>((resolve, reject) => {
        waiter = { resolve, reject };
      });
    };
    const waitForId = async (
      id: string,
    ): Promise<Extract<ActiveServerFrame, { kind: "result" | "error" }>> => {
      for (;;) {
        const frame = await nextFrame();
        if (frame.kind === "event") continue;
        if (frame.id !== id) {
          throw new ClientError("INVALID_RESPONSE", "Unexpected response id", {
            retryable: false,
            requestId: id,
            method: errorMethod,
          });
        }
        return frame;
      }
    };
    const write = (bytes: Buffer): Promise<void> => new Promise<void>((resolve, reject) => {
      const fail = (): void => {
        reject(new ClientError(
          commandSent ? "UNKNOWN_OUTCOME" : "UNAVAILABLE",
          "Request write failed",
          { retryable: false, requestId, method: errorMethod },
        ));
      };
      try {
        socket.write(bytes, (error?: Error | null) => {
          if (error) fail();
          else resolve();
        });
      } catch {
        fail();
      }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const cleanup = (): void => {
          socket.off("connect", onConnect);
          socket.off("error", onEarlyError);
          socket.off("close", onEarlyClose);
        };
        const onConnect = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };
        const onEarlyError = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new ClientError("UNAVAILABLE", "Daemon is unavailable", { retryable: true }));
        };
        const onEarlyClose = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new ClientError("UNAVAILABLE", "Daemon is unavailable", { retryable: true }));
        };
        if (failure !== undefined) {
          settled = true;
          reject(failure);
          return;
        }
        socket.once("connect", onConnect);
        socket.once("error", onEarlyError);
        socket.once("close", onEarlyClose);
      });
      if (failure !== undefined) throw failure;
      await write(helloBytes);
      const welcome = await waitForId(helloId);
      if (welcome.kind === "error") {
        throw new ClientError(welcome.error.code, welcome.error.message, {
          retryable: welcome.error.retryable,
          details: welcome.error.details,
          requestId: helloId,
          method: "hello",
        });
      }
      if (welcome.method !== "hello") {
        throw new ClientError("INVALID_RESPONSE", "Unexpected handshake response", {
          retryable: false,
          requestId: helloId,
          method: "hello",
        });
      }
      try {
        assertInstallation(welcome.result.installation, this.options.installation);
      } catch {
        throw new ClientError("INCOMPATIBLE", "Installation mismatch", {
          retryable: false,
          requestId: helloId,
          method: "hello",
        });
      }
      if (welcome.result.major !== 1) {
        throw new ClientError("INCOMPATIBLE", "Unsupported protocol major", {
          retryable: false,
          requestId: helloId,
          method: "hello",
        });
      }
      if (!welcome.result.capabilities.includes(method)) {
        throw new ClientError("INCOMPATIBLE", "Loop capability is not supported", {
          retryable: false,
          requestId,
          method: errorMethod,
        });
      }
      commandSent = true;
      await write(commandBytes);
      const response = await waitForId(requestId);
      if (response.kind === "error") {
        throw new ClientError(response.error.code, response.error.message, {
          retryable: response.error.retryable,
          details: response.error.details,
          requestId,
          method: errorMethod,
        });
      }
      if (response.method !== method) {
        throw new ClientError("INVALID_RESPONSE", "Unexpected response method", {
          retryable: false,
          requestId,
          method: errorMethod,
        });
      }
      return response.result as LoopResultMap[M];
    } finally {
      clearTimeout(timer);
      this.closeController.signal.removeEventListener("abort", onAbort);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      socket.destroy();
      this.loopSockets.delete(socket);
    }
  }

  async previewLoop(
    params: LoopPreviewParams,
    options: RequestOptions = {},
  ): Promise<LoopPreviewResult> {
    return await this.loopRequest("loop.preview", params as unknown as Record<string, unknown>, options);
  }

  async startLoop(
    params: LoopStartParams,
    options: LoopMutationOptions = {},
  ): Promise<LoopStartResult> {
    return await this.loopRequest("loop.start", params as unknown as Record<string, unknown>, options);
  }

  async listLoops(
    params: LoopListParamsInput = {},
    options: RequestOptions = {},
  ): Promise<LoopListResult> {
    return await this.loopRequest("loop.list", {
      ...(params.projectId === undefined ? {} : { projectId: params.projectId }),
      limit: params.limit ?? 50,
    }, options);
  }

  async inspectLoop(
    params: { readonly loopId: string },
    options: RequestOptions = {},
  ): Promise<LoopInspectResult> {
    return await this.loopRequest("loop.inspect", { loopId: params.loopId }, options);
  }

  async readLoopLogs(
    params: LoopLogsParamsInput,
    options: RequestOptions = {},
  ): Promise<LoopLogsResult> {
    return await this.loopRequest("loop.logs", {
      loopId: params.loopId,
      ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
      limit: params.limit ?? 50,
    }, options);
  }

  async pauseLoop(
    params: { readonly loopId: string; readonly expectedRevision: number },
    options: LoopMutationOptions = {},
  ): Promise<LoopPauseResult> {
    return await this.loopRequest("loop.pause", {
      loopId: params.loopId,
      expectedRevision: params.expectedRevision,
    }, options);
  }

  async resumeLoop(
    params: { readonly loopId: string; readonly expectedRevision: number },
    options: LoopMutationOptions = {},
  ): Promise<LoopResumeResult> {
    return await this.loopRequest("loop.resume", {
      loopId: params.loopId,
      expectedRevision: params.expectedRevision,
    }, options);
  }

  async stopLoop(
    params: LoopStopParamsInput,
    options: LoopMutationOptions = {},
  ): Promise<LoopStopResult> {
    return await this.loopRequest("loop.stop", {
      loopId: params.loopId,
      expectedRevision: params.expectedRevision,
      emergency: params.emergency ?? false,
    }, options);
  }

  async subscribe(cursor: number, options: RequestOptions = {}): Promise<EventSubscription> {
    this.assertOpen();
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      throw new ClientError("INVALID_INPUT", "Invalid event cursor");
    }
    const connection = this.requireConnection();
    const deadlineMs = resolveDeadline(options.deadlineMs, this.options.deadlineMs);
    const id = this.nextId("events.subscribe");
    const subscription = new Subscription(
      cursor,
      this.options.deadlineMs,
      this.options.maxQueuedEvents,
    );
    const frame: ClientFrame = {
      v: 1,
      id,
      kind: "command",
      method: "events.subscribe",
      params: { cursor },
    };
    try {
      await connection.request(frame, {
        deadlineMs,
        onResult: (resultFrame) => {
          if (resultFrame.method !== "events.subscribe") {
            throw new ClientError("INVALID_RESPONSE", "Unexpected subscription response", {
              retryable: false,
              requestId: id,
              method: "events.subscribe",
            });
          }
          if (resultFrame.result.cursor !== cursor) {
            throw new ClientError("INVALID_RESPONSE", "Subscription cursor mismatch", {
              retryable: false,
              requestId: id,
              method: "events.subscribe",
            });
          }
          this.activate(connection, subscription);
        },
      });
      return subscription;
    } catch (error) {
      subscription.fail(error instanceof ClientError
        ? error
        : new ClientError("INVALID_RESPONSE", "Subscription failed", { retryable: false }));
      throw error;
    }
  }

  reconnect(options: RequestOptions = {}): Promise<void> {
    if (this.closedFlag) {
      return Promise.reject(new ClientError("CLOSED", "Client is closed", { retryable: false }));
    }
    let deadlineMs: number;
    try {
      deadlineMs = resolveDeadline(options.deadlineMs, this.options.deadlineMs);
    } catch (error) {
      return Promise.reject(error);
    }
    if (this.reconnectPromise !== undefined) return this.reconnectPromise;
    const operation = Promise.resolve().then(async () => {
      try {
        await this.performReconnect(deadlineMs);
      } catch (error) {
        if (this.closedFlag) {
          throw new ClientError("CLOSED", "Client is closed", { retryable: false });
        }
        if (error instanceof ClientError) throw error;
        throw new ClientError("DISCONNECTED", "Reconnect failed", { retryable: false });
      }
    });
    this.reconnectPromise = operation;
    const clear = (): void => {
      if (this.reconnectPromise === operation) this.reconnectPromise = undefined;
    };
    void operation.then(clear, clear);
    return operation;
  }

  private async performReconnect(deadlineMs: number): Promise<void> {
    this.assertOpen();
    const previous = this.connection;
    this.connection = undefined;
    if (previous !== undefined) await previous.close().catch(() => undefined);
    if (this.closedFlag) throw new ClientError("CLOSED", "Client is closed", { retryable: false });
    const active = this.activeSubscription;
    if (active !== undefined && !active.closed) {
      active.markDisconnected(new ClientError(
        "DISCONNECTED", "Daemon connection closed; reconnect to continue", {
          retryable: false,
        },
      ));
    }
    const connection = await this.openConnection(deadlineMs);
    if (this.closedFlag) {
      await connection.close().catch(() => undefined);
      throw new ClientError("CLOSED", "Client is closed", { retryable: false });
    }
    this.connection = connection;
    this.attachDisconnectHandler(connection);
    if (active !== undefined && !active.closed) {
      const id = this.nextId("events.subscribe");
      const cursor = active.cursor;
      const frame: ClientFrame = {
        v: 1,
        id,
        kind: "command",
        method: "events.subscribe",
        params: { cursor },
      };
      try {
        await connection.request(frame, {
          deadlineMs,
          onResult: (resultFrame) => {
            if (resultFrame.method !== "events.subscribe") {
              throw new ClientError("INVALID_RESPONSE", "Unexpected subscription response", {
                retryable: false,
                requestId: id,
                method: "events.subscribe",
              });
            }
            if (resultFrame.result.cursor !== cursor) {
              throw new ClientError("INVALID_RESPONSE", "Subscription cursor mismatch", {
                retryable: false,
                requestId: id,
                method: "events.subscribe",
              });
            }
            active.markConnected();
            this.activate(connection, active);
          },
        });
      } catch (error) {
        if (this.closedFlag) throw new ClientError("CLOSED", "Client is closed", {
          retryable: false,
        });
        const clientError = error instanceof ClientError
          ? error
          : new ClientError("DISCONNECTED", "Reconnect failed", { retryable: false });
        if (clientError.code === "GAP") {
          active.fail(clientError);
        } else {
          active.markDisconnected(new ClientError(
            "DISCONNECTED", "Daemon connection closed; reconnect to continue", {
              retryable: false,
            },
          ));
        }
        throw clientError;
      }
    }
    if (this.closedFlag) throw new ClientError("CLOSED", "Client is closed", { retryable: false });
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closedFlag = true;
    this.closeController.abort();
    for (const socket of this.loopSockets) {
      try {
        socket.destroy();
      } catch {
        // The socket is already closed.
      }
    }
    this.loopSockets.clear();
    const active = this.activeSubscription;
    this.activeSubscription = undefined;
    active?.close();
    const connection = this.connection;
    this.connection = undefined;
    const connecting = this.connectingConnection;
    this.connectingConnection = undefined;
    this.closePromise = (async () => {
      await Promise.all([
        connection?.close().catch(() => undefined),
        connecting?.close().catch(() => undefined),
      ]);
    })();
    return this.closePromise;
  }

  private async dropConnection(connection: Connection): Promise<void> {
    if (this.connection === connection) this.connection = undefined;
    const active = this.activeSubscription;
    if (active !== undefined && !active.closed) {
      active.markDisconnected(new ClientError(
        "DISCONNECTED", "Daemon connection closed; reconnect to continue", {
          retryable: false,
        },
      ));
    }
    await connection.close().catch(() => undefined);
  }
}

export async function createClient(options: ClientOptions): Promise<LooperClient> {
  return await Client.create(parseOptions(options));
}
