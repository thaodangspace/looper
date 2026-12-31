import { isAbsolute } from "node:path";
import {
  assertInstallation, installationSchema, ProtocolError,
  type ClientFrame, type DaemonStatus, type EventFrame, type Hello,
  type Installation,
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

export interface LooperClient {
  readonly socketPath: string;
  readonly installation: Installation;
  readonly connected: boolean;
  readonly closed: boolean;
  status(options?: RequestOptions): Promise<DaemonStatus>;
  subscribe(cursor: number, options?: SubscriptionOptions): Promise<EventSubscription>;
  reconnect(options?: RequestOptions): Promise<void>;
  close(): Promise<void>;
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

  private nextId(method: ClientFrame["method"]): string {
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
