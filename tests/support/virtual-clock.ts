import type { Clock } from "@looper/core";

export interface VirtualClock extends Clock {
  advance(ms: number): void;
  setWall(value: Date | string | number): void;
  snapshot(): { readonly wall: string; readonly monotonicMs: number };
}

export interface VirtualClockOptions {
  readonly start?: Date | string | number;
  readonly monotonicStart?: number;
}

function parseDate(value: Date | string | number): number {
  const parsed = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (!Number.isFinite(parsed)) throw new RangeError("Invalid virtual wall time");
  return parsed;
}

/** Deterministic manual clock for wall and monotonic time injection. */
export function createVirtualClock(options: VirtualClockOptions = {}): VirtualClock {
  let wallMs = parseDate(options.start ?? "2026-01-01T00:00:00.000Z");
  let monotonicMs = options.monotonicStart ?? 0;
  if (
    typeof monotonicMs !== "number" || !Number.isFinite(monotonicMs) ||
    monotonicMs < 0
  ) {
    throw new RangeError("Invalid virtual monotonic start");
  }
  return {
    now(): Date {
      return new Date(wallMs);
    },
    monotonicMs(): number {
      return monotonicMs;
    },
    advance(ms: number): void {
      if (!Number.isSafeInteger(ms) || ms < 0) {
        throw new RangeError("Virtual clock advance must be a non-negative integer");
      }
      wallMs += ms;
      monotonicMs += ms;
      if (!Number.isFinite(wallMs) || !Number.isFinite(monotonicMs)) {
        throw new RangeError("Virtual clock overflow");
      }
    },
    setWall(value: Date | string | number): void {
      wallMs = parseDate(value);
    },
    snapshot(): { readonly wall: string; readonly monotonicMs: number } {
      return { wall: new Date(wallMs).toISOString(), monotonicMs };
    },
  };
}
