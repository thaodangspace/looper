import net, { type Socket } from "node:net";
import {
  encodeFrame, FrameReader, MAX_FRAME_BYTES, ProtocolError,
  type ClientFrame, type ErrorCode, type EventFrame, type ServerFrame,
  type WireError,
} from "@looper/protocol";

export const DEFAULT_REQUEST_DEADLINE_MS = 5_000;
export const MAX_REQUEST_DEADLINE_MS = 60_000;

export type ClientErrorCode =
  | ErrorCode
  | "CLOSED"
  | "DEADLINE"
  | "DISCONNECTED"
  | "OVERFLOW"
  | "UNKNOWN_OUTCOME"
  | "INVALID_RESPONSE";

export interface ClientErrorOptions {
  readonly retryable?: boolean;
  readonly details?: WireError["details"];
  readonly requestId?: string;
  readonly method?: ClientFrame["method"];
}

export class ClientError extends Error {
  readonly code: ClientErrorCode;
  readonly retryable: boolean;
  readonly details: WireError["details"];
  readonly requestId: string | undefined;
  readonly method: ClientFrame["method"] | undefined;

  constructor(code: ClientErrorCode, message: string, options: ClientErrorOptions = {}) {
    super(message);
    this.name = "ClientError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.details = options.details ?? {};
    this.requestId = options.requestId;
    this.method = options.method;
  }
}

export interface RequestOptions {
  readonly deadlineMs?: number;
}

export interface ConnectionOptions {
  readonly socketPath: string;
  readonly maxFrameBytes: number;
  readonly deadlineMs: number;
  readonly signal?: AbortSignal;
}

export type ResultFrame = Extract<ServerFrame, { kind: "result" }>;

export interface ConnectionRequestOptions extends RequestOptions {
  readonly onResult?: (frame: ResultFrame) => void;
}

interface PendingRequest {
  readonly id: string;
  readonly method: ClientFrame["method"];
  readonly resolve: (frame: ResultFrame) => void;
  readonly reject: (error: ClientError) => void;
  readonly onResult: ((frame: ResultFrame) => void) | undefined;
  timer: NodeJS.Timeout | undefined;
}

export function resolveDeadline(value: number | undefined, fallback: number): number {
  const deadline = value ?? fallback;
  if (
    !Number.isSafeInteger(deadline) || deadline < 1 || deadline > MAX_REQUEST_DEADLINE_MS
  ) {
    throw new ClientError("INVALID_INPUT", "Invalid request deadline");
  }
  return deadline;
}

export function validateMaxFrameBytes(value: number | undefined): number {
  if (value === undefined) return MAX_FRAME_BYTES;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_FRAME_BYTES) {
    throw new ClientError("INVALID_INPUT", "Invalid frame limit");
  }
  return value;
}

export class Connection {
  private readonly reader: FrameReader<"server">;
  private readonly pending = new Map<string, PendingRequest>();
  private eventHandler: ((event: EventFrame) => void) | undefined;
  private disconnectHandler: ((error: ClientError) => void) | undefined;
  private failure: ClientError | undefined;
  private closing = false;
  private socketClosed = false;
  private closePromise: Promise<void> | undefined;
  private resolveClose: (() => void) | undefined;
  private disconnectNotified = false;

  private constructor(
    private readonly socket: Socket,
    private readonly maxFrameBytes: number,
    private readonly defaultDeadlineMs: number,
  ) {
    this.reader = new FrameReader<"server">("server", maxFrameBytes);
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("end", () => this.onEnd());
    socket.on("error", () => this.onSocketLoss());
    socket.on("close", () => this.onSocketClose());
  }

  static connect(options: ConnectionOptions): Promise<Connection> {
    return new Promise<Connection>((resolve, reject) => {
      const socket = net.createConnection({ path: options.socketPath });
      const signal = options.signal;
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        socket.off("connect", onConnect);
        socket.off("error", onError);
        socket.off("close", onEarlyClose);
        signal?.removeEventListener("abort", onAbort);
      };
      const fail = (error: ClientError): void => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          socket.destroy();
        } catch {
          // The socket is already closed.
        }
        reject(error);
      };
      const timer = setTimeout(() => {
        fail(new ClientError("DEADLINE", "Connection deadline exceeded", { retryable: false }));
      }, options.deadlineMs);
      const onConnect = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(new Connection(socket, options.maxFrameBytes, options.deadlineMs));
      };
      const onError = (): void => {
        fail(new ClientError("UNAVAILABLE", "Daemon is unavailable", { retryable: true }));
      };
      const onEarlyClose = (): void => {
        fail(new ClientError("UNAVAILABLE", "Daemon is unavailable", { retryable: true }));
      };
      const onAbort = (): void => {
        fail(new ClientError("CLOSED", "Connection aborted", { retryable: false }));
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      socket.once("connect", onConnect);
      socket.once("error", onError);
      socket.once("close", onEarlyClose);
    });
  }

  get closed(): boolean {
    return this.closing || this.socketClosed || this.failure !== undefined;
  }

  setEventHandler(handler: ((event: EventFrame) => void) | undefined): void {
    this.eventHandler = handler;
  }

  setDisconnectHandler(handler: ((error: ClientError) => void) | undefined): void {
    this.disconnectHandler = handler;
  }

  async request(frame: ClientFrame, options: ConnectionRequestOptions = {}): Promise<ResultFrame> {
    if (this.closing) throw new ClientError("CLOSED", "Client is closed");
    if (this.failure || this.socketClosed) {
      throw new ClientError("DISCONNECTED", "Connection is closed", { retryable: false });
    }
    if (this.pending.has(frame.id)) {
      throw new ClientError("INVALID_INPUT", "Duplicate request id", {
        requestId: frame.id,
        method: frame.method,
      });
    }
    const deadlineMs = resolveDeadline(options.deadlineMs, this.defaultDeadlineMs);
    let bytes: Buffer;
    try {
      bytes = encodeFrame(frame, "client", this.maxFrameBytes);
    } catch {
      throw new ClientError("INVALID_INPUT", "Invalid request frame", {
        requestId: frame.id,
        method: frame.method,
      });
    }
    return await new Promise<ResultFrame>((resolve, reject) => {
      const request: PendingRequest = {
        id: frame.id,
        method: frame.method,
        resolve,
        reject,
        onResult: options.onResult,
        timer: undefined,
      };
      request.timer = setTimeout(() => this.onTimeout(request), deadlineMs);
      this.pending.set(frame.id, request);
      const writeFailed = (): void => {
        if (this.pending.get(frame.id) !== request) return;
        this.pending.delete(frame.id);
        if (request.timer !== undefined) clearTimeout(request.timer);
        request.reject(new ClientError("UNKNOWN_OUTCOME", "Request write failed; outcome unknown", {
          retryable: false,
          requestId: request.id,
          method: request.method,
        }));
        if (!this.failure) {
          this.failure = new ClientError("DISCONNECTED", "Connection closed", { retryable: false });
          this.rejectPending((pending) => new ClientError(
            "UNKNOWN_OUTCOME", "Connection closed before response; outcome unknown", {
              retryable: false,
              requestId: pending.id,
              method: pending.method,
            },
          ));
          this.notifyDisconnect(new ClientError("DISCONNECTED", "Connection closed", {
            retryable: false,
          }));
          this.destroySocket();
        }
      };
      try {
        socketWrite(this.socket, bytes, writeFailed);
      } catch {
        writeFailed();
      }
    });
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closing = true;
    this.rejectPending((pending) => new ClientError(
      "UNKNOWN_OUTCOME", "Connection closed before response; outcome unknown", {
        retryable: false,
        requestId: pending.id,
        method: pending.method,
      },
    ));
    let resolveClose!: () => void;
    this.closePromise = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });
    if (this.socketClosed) {
      resolveClose();
      return this.closePromise;
    }
    this.resolveClose = resolveClose;
    this.destroySocket();
    return this.closePromise;
  }

  private destroySocket(): void {
    try {
      this.socket.destroy();
    } catch {
      // The socket is already closed.
    }
  }

  private notifyDisconnect(error: ClientError): void {
    if (this.disconnectNotified) return;
    this.disconnectNotified = true;
    try {
      this.disconnectHandler?.(error);
    } catch {
      // A listener failure must not leave the connection half open.
    }
  }

  private rejectPending(makeError: (pending: PendingRequest) => ClientError): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const request of pending) {
      if (request.timer !== undefined) clearTimeout(request.timer);
      request.reject(makeError(request));
    }
  }

  private onTimeout(request: PendingRequest): void {
    if (this.pending.get(request.id) !== request) return;
    this.pending.delete(request.id);
    request.reject(new ClientError("DEADLINE", "Request deadline exceeded; outcome unknown", {
      retryable: false,
      requestId: request.id,
      method: request.method,
    }));
    if (this.failure) return;
    this.failure = new ClientError("DEADLINE", "Request deadline exceeded", { retryable: false });
    this.rejectPending((pending) => new ClientError(
      "UNKNOWN_OUTCOME", "Connection closed before response; outcome unknown", {
        retryable: false,
        requestId: pending.id,
        method: pending.method,
      },
    ));
    this.notifyDisconnect(new ClientError("DISCONNECTED", "Connection closed", { retryable: false }));
    this.destroySocket();
  }

  private failProtocol(
    message: string,
    code: "INVALID_RESPONSE" | "INCOMPATIBLE" = "INVALID_RESPONSE",
  ): void {
    if (this.failure) return;
    this.failure = new ClientError(code, message, { retryable: false });
    this.rejectPending((pending) => new ClientError(code, message, {
      retryable: false,
      requestId: pending.id,
      method: pending.method,
    }));
    this.notifyDisconnect(new ClientError("DISCONNECTED", "Connection closed", { retryable: false }));
    this.destroySocket();
  }

  private onSocketLoss(): void {
    if (this.failure || this.closing) return;
    this.failure = new ClientError("DISCONNECTED", "Connection closed", { retryable: false });
    this.rejectPending((pending) => new ClientError(
      "UNKNOWN_OUTCOME", "Connection closed before response; outcome unknown", {
        retryable: false,
        requestId: pending.id,
        method: pending.method,
      },
    ));
    this.notifyDisconnect(new ClientError("DISCONNECTED", "Connection closed", { retryable: false }));
  }

  private onData(chunk: Buffer): void {
    if (this.failure || this.closing) return;
    let frames: ServerFrame[];
    try {
      frames = this.reader.push(chunk);
    } catch (error) {
      if (error instanceof ProtocolError && error.code === "INCOMPATIBLE") {
        this.failProtocol("Incompatible protocol frame", "INCOMPATIBLE");
      } else {
        this.failProtocol("Invalid server frame");
      }
      return;
    }
    for (const frame of frames) {
      if (this.failure || this.closing) return;
      this.handleFrame(frame);
    }
  }

  private handleFrame(frame: ServerFrame): void {
    if (frame.kind === "event") {
      if (this.eventHandler === undefined) {
        this.failProtocol("Unexpected event frame");
        return;
      }
      try {
        this.eventHandler(frame);
      } catch {
        this.failProtocol("Invalid event handling");
      }
      return;
    }
    const request = this.pending.get(frame.id);
    if (request === undefined) {
      this.failProtocol("Unexpected response id");
      return;
    }
    if (frame.kind === "result" && frame.method !== request.method) {
      this.failProtocol("Response method does not match request");
      return;
    }
    this.pending.delete(frame.id);
    if (request.timer !== undefined) clearTimeout(request.timer);
    if (frame.kind === "error") {
      request.reject(new ClientError(frame.error.code, frame.error.message, {
        retryable: frame.error.retryable,
        details: frame.error.details,
        requestId: request.id,
        method: request.method,
      }));
      return;
    }
    if (request.onResult !== undefined) {
      try {
        request.onResult(frame);
      } catch (error) {
        request.reject(error instanceof ClientError
          ? error
          : new ClientError("INVALID_RESPONSE", "Invalid response result", {
            retryable: false,
            requestId: request.id,
            method: request.method,
          }));
        this.failProtocol("Invalid response result");
        return;
      }
    }
    request.resolve(frame);
  }

  private onEnd(): void {
    if (this.failure || this.closing) return;
    try {
      this.reader.finish();
    } catch {
      this.failProtocol("Truncated server frame");
      return;
    }
    this.onSocketLoss();
    try {
      this.socket.end();
    } catch {
      // The peer has already closed the connection.
    }
  }

  private onSocketClose(): void {
    this.socketClosed = true;
    if (!this.closing && !this.failure) this.onSocketLoss();
    if (this.resolveClose !== undefined) {
      this.resolveClose();
      this.resolveClose = undefined;
    }
  }
}

function socketWrite(socket: Socket, bytes: Buffer, onError: () => void): void {
  socket.write(bytes, (error?: Error | null) => {
    if (error) onError();
  });
}
