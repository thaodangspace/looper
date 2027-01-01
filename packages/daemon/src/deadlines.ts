import { performance } from "node:perf_hooks";

export const MAX_DEADLINE_MS = 86_400_000;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 3_000;
export const DEFAULT_ABORT_GRACE_MS = 2_000;
export const DEFAULT_TERMINATION_TIMEOUT_MS = 2_000;

export interface MonotonicClock {
  now(): number;
}

export interface TimerScheduler {
  setTimeout(callback: () => void, ms: number): NodeJS.Timeout;
  clearTimeout(handle: NodeJS.Timeout): void;
}

export const defaultMonotonicClock: MonotonicClock = {
  now: () => performance.now(),
};

export const defaultTimerScheduler: TimerScheduler = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle),
};

export function validateDurationMs(
  value: unknown,
  label: string,
  max = MAX_DEADLINE_MS,
): number {
  if (
    typeof value !== "number" || !Number.isSafeInteger(value) ||
    value < 1 || value > max
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

export interface MonotonicDeadlineOptions {
  readonly durationMs: number;
  readonly onExpire: () => void;
  readonly clock?: MonotonicClock;
  readonly timers?: TimerScheduler;
}

/** One-shot wall-independent deadline that never extends on activity. */
export class MonotonicDeadline {
  private readonly clock: MonotonicClock;
  private readonly timers: TimerScheduler;
  private readonly deadlineAt: number;
  private handle: NodeJS.Timeout | undefined;
  private expired = false;
  private cancelled = false;

  constructor(options: MonotonicDeadlineOptions) {
    if (
      typeof options !== "object" || options === null || Array.isArray(options) ||
      Object.keys(options).some((key) =>
        key !== "durationMs" && key !== "onExpire" && key !== "clock" && key !== "timers") ||
      typeof options.onExpire !== "function"
    ) {
      throw new TypeError("Invalid monotonic deadline options");
    }
    const durationMs = validateDurationMs(options.durationMs, "deadline duration");
    this.clock = options.clock ?? defaultMonotonicClock;
    this.timers = options.timers ?? defaultTimerScheduler;
    this.deadlineAt = this.clock.now() + durationMs;
    this.arm(options.onExpire);
  }

  get isExpired(): boolean {
    return this.expired;
  }

  get isCancelled(): boolean {
    return this.cancelled;
  }

  remainingMs(): number {
    if (this.expired || this.cancelled) return 0;
    return Math.max(0, this.deadlineAt - this.clock.now());
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    if (this.handle !== undefined) {
      this.timers.clearTimeout(this.handle);
      this.handle = undefined;
    }
  }

  private arm(onExpire: () => void): void {
    const remaining = this.deadlineAt - this.clock.now();
    if (remaining <= 0) {
      this.expired = true;
      onExpire();
      return;
    }
    this.handle = this.timers.setTimeout(() => {
      this.handle = undefined;
      if (this.cancelled || this.expired) return;
      if (this.clock.now() < this.deadlineAt) {
        this.arm(onExpire);
        return;
      }
      this.expired = true;
      onExpire();
    }, Math.max(1, Math.ceil(remaining)));
  }
}

export interface HeartbeatDeadlineOptions {
  readonly timeoutMs: number;
  readonly onExpire: () => void;
  readonly clock?: MonotonicClock;
  readonly timers?: TimerScheduler;
}

/** Resettable inactivity deadline for worker heartbeats. */
export class HeartbeatDeadline {
  private readonly timeoutMs: number;
  private readonly onExpire: () => void;
  private readonly clock: MonotonicClock;
  private readonly timers: TimerScheduler;
  private deadlineAt: number;
  private handle: NodeJS.Timeout | undefined;
  private expired = false;
  private stopped = false;

  constructor(options: HeartbeatDeadlineOptions) {
    if (
      typeof options !== "object" || options === null || Array.isArray(options) ||
      Object.keys(options).some((key) =>
        key !== "timeoutMs" && key !== "onExpire" && key !== "clock" && key !== "timers") ||
      typeof options.onExpire !== "function"
    ) {
      throw new TypeError("Invalid heartbeat deadline options");
    }
    this.timeoutMs = validateDurationMs(options.timeoutMs, "heartbeat timeout");
    this.onExpire = options.onExpire;
    this.clock = options.clock ?? defaultMonotonicClock;
    this.timers = options.timers ?? defaultTimerScheduler;
    this.deadlineAt = this.clock.now() + this.timeoutMs;
    this.arm();
  }

  get isExpired(): boolean {
    return this.expired;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  remainingMs(): number {
    if (this.expired || this.stopped) return 0;
    return Math.max(0, this.deadlineAt - this.clock.now());
  }

  beat(): void {
    if (this.expired || this.stopped) return;
    this.deadlineAt = this.clock.now() + this.timeoutMs;
    if (this.handle !== undefined) {
      this.timers.clearTimeout(this.handle);
      this.handle = undefined;
    }
    this.arm();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.handle !== undefined) {
      this.timers.clearTimeout(this.handle);
      this.handle = undefined;
    }
  }

  private arm(): void {
    const remaining = this.deadlineAt - this.clock.now();
    if (remaining <= 0) {
      this.expired = true;
      this.onExpire();
      return;
    }
    this.handle = this.timers.setTimeout(() => {
      this.handle = undefined;
      if (this.stopped || this.expired) return;
      if (this.clock.now() < this.deadlineAt) {
        this.arm();
        return;
      }
      this.expired = true;
      this.onExpire();
    }, Math.max(1, Math.ceil(remaining)));
  }
}
