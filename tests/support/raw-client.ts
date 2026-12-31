import net, { type Socket } from "node:net";
import {
  encodeFrame, FrameReader,
  type ClientFrame, type DaemonStatus, type EventFrame, type Hello,
  type HelloResult, type Installation, type ServerFrame, type WireError,
} from "@looper/protocol";

export type RawResponse = Extract<ServerFrame, { kind: "result" | "error" }>;

export interface RawClientOptions {
  readonly maxFrameBytes?: number;
}

interface FrameWaiter {
  resolve: (frame: ServerFrame) => void;
  reject: (error: Error) => void;
}

/** Test-only v1 NDJSON client; replaced by the typed client in the next phase. */
export class RawClient {
  private readonly reader: FrameReader<"server">;
  private readonly frames: ServerFrame[] = [];
  private waiters: FrameWaiter[] = [];
  private failure: Error | undefined;
  private isClosed = false;
  private readonly closePromise: Promise<void>;
  private resolveClose!: () => void;
  private sequence = 0;

  private constructor(
    private readonly socket: Socket,
    options: RawClientOptions,
  ) {
    this.reader = new FrameReader("server", options.maxFrameBytes);
    this.closePromise = new Promise<void>((resolve) => {
      this.resolveClose = resolve;
    });
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", (error: Error) => {
      this.fail(error);
    });
    socket.on("close", () => {
      this.isClosed = true;
      this.rejectWaiters(new Error("Connection closed"));
      this.resolveClose();
    });
  }

  static connect(socketPath: string, options: RawClientOptions = {}): Promise<RawClient> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ path: socketPath });
      const onError = (error: Error): void => {
        socket.off("connect", onConnect);
        reject(error);
      };
      const onConnect = (): void => {
        socket.off("error", onError);
        resolve(new RawClient(socket, options));
      };
      socket.once("error", onError);
      socket.once("connect", onConnect);
    });
  }

  private onData(chunk: Buffer): void {
    let decoded: ServerFrame[];
    try {
      decoded = this.reader.push(chunk);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error("Invalid server frame"));
      return;
    }
    for (const frame of decoded) this.deliver(frame);
  }

  private deliver(frame: ServerFrame): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve(frame);
    } else {
      this.frames.push(frame);
    }
  }

  private rejectWaiters(error: Error): void {
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  private fail(error: Error): void {
    this.failure ??= error;
    this.rejectWaiters(error);
    try {
      this.socket.destroy();
    } catch {
      // The close event still resolves waiters.
    }
  }

  nextId(prefix = "req"): string {
    this.sequence += 1;
    return `${prefix}-${this.sequence}`;
  }

  writeRaw(data: string | Uint8Array): Promise<void> {
    if (this.isClosed) return Promise.reject(new Error("Connection closed"));
    return new Promise<void>((resolve, reject) => {
      try {
        this.socket.write(data, (error?: Error | null) => {
          if (error) reject(error);
          else resolve();
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error("Write failed"));
      }
    });
  }

  async sendJson(value: unknown): Promise<void> {
    await this.writeRaw(`${JSON.stringify(value)}\n`);
  }

  async sendFrame(frame: ClientFrame): Promise<void> {
    await this.writeRaw(encodeFrame(frame, "client"));
  }

  readFrame(): Promise<ServerFrame> {
    if (this.frames.length > 0) return Promise.resolve(this.frames.shift()!);
    if (this.failure) return Promise.reject(this.failure);
    if (this.isClosed) return Promise.reject(new Error("Connection closed"));
    return new Promise<ServerFrame>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  async nextEvent(): Promise<EventFrame> {
    const frame = await this.readFrame();
    if (frame.kind !== "event") throw new Error("Expected event frame");
    return frame;
  }

  async request(frame: ClientFrame): Promise<RawResponse> {
    await this.sendFrame(frame);
    const skipped: EventFrame[] = [];
    while (true) {
      const next = await this.readFrame();
      if (next.kind === "event") {
        skipped.push(next);
        continue;
      }
      if (skipped.length > 0) this.frames.unshift(...skipped);
      if (next.id !== frame.id) throw new Error("Unexpected response id");
      return next;
    }
  }

  async hello(
    installation: Installation,
    options: {
      readonly id?: string;
      readonly majors?: readonly number[];
      readonly client?: Hello["client"];
      readonly cursor?: number;
    } = {},
  ): Promise<RawResponse> {
    const id = options.id ?? this.nextId("hello");
    return await this.request({
      v: 1,
      id,
      kind: "command",
      method: "hello",
      params: {
        majors: [...(options.majors ?? [1])],
        client: options.client ?? "test",
        installation,
        ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
      },
    });
  }

  async status(id = this.nextId("status")): Promise<RawResponse> {
    return await this.request({
      v: 1, id, kind: "command", method: "daemon.status", params: {},
    });
  }

  async statusResult(id = this.nextId("status")): Promise<DaemonStatus> {
    const response = await this.status(id);
    if (response.kind !== "result" || response.method !== "daemon.status") {
      throw new Error(`Expected daemon.status result, got ${response.kind}`);
    }
    return response.result;
  }

  async helloResult(
    installation: Installation,
    options: Parameters<RawClient["hello"]>[1] = {},
  ): Promise<HelloResult> {
    const response = await this.hello(installation, options);
    if (response.kind !== "result" || response.method !== "hello") {
      throw new Error(`Expected hello result, got ${response.kind}`);
    }
    return response.result as HelloResult;
  }

  async subscribe(cursor: number, id = this.nextId("subscribe")): Promise<RawResponse> {
    return await this.request({
      v: 1,
      id,
      kind: "command",
      method: "events.subscribe",
      params: { cursor },
    });
  }

  expectError(response: RawResponse, code: WireError["code"]): void {
    if (response.kind !== "error" || response.error.code !== code) {
      throw new Error(`Expected ${code} error`);
    }
  }

  pauseReading(): void {
    this.socket.pause();
  }

  resumeReading(): void {
    this.socket.resume();
  }

  waitForClose(): Promise<void> {
    return this.isClosed ? Promise.resolve() : this.closePromise;
  }

  get closed(): boolean {
    return this.isClosed;
  }

  end(): void {
    try {
      this.socket.end();
    } catch {
      // Closing an already closed socket is harmless.
    }
  }

  destroy(): void {
    try {
      this.socket.destroy();
    } catch {
      // Closing an already closed socket is harmless.
    }
  }
}
