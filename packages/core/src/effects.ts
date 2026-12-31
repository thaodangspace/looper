import type { Clock, IdSource } from "./clock.js";

const ID = /^[a-zA-Z0-9._:-]{1,128}$/;

export const MAX_INTERPRETER_STEPS = 100_000;
export const MAX_INTERPRETER_QUEUE = 10_000;
const MAX_SUMMARY_LENGTH = 256;

export interface EffectDescription {
  readonly key: string;
  readonly kind: string;
  readonly payload: unknown;
}

export interface EffectInput {
  readonly key: string;
  readonly kind: string;
  readonly payload: unknown;
}

function assertIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string" || !ID.test(value)) {
    throw new RangeError(`Invalid effect ${label}`);
  }
  return value;
}

/** Validates and freezes a declarative effect request for domain decisions. */
export function describeEffect(input: EffectInput): EffectDescription {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new RangeError("Invalid effect description");
  }
  const keys = Object.keys(input);
  if (
    keys.length !== 3 || !keys.includes("key") || !keys.includes("kind") ||
    !keys.includes("payload")
  ) {
    throw new RangeError("Invalid effect description");
  }
  const key = assertIdentifier(input.key, "key");
  const kind = assertIdentifier(input.kind, "kind");
  if (input.payload === undefined) {
    throw new RangeError("Effect payload is required");
  }
  return Object.freeze({ key, kind, payload: input.payload });
}

export interface InterpretedEvent {
  readonly type: string;
  readonly effect?: EffectDescription;
  readonly data?: unknown;
}

export interface InterpreterControls {
  readonly step: number;
  readonly seed: number;
  readonly clock: Clock;
  readonly ids: IdSource;
  /** Deterministic integer in [0, maxExclusive). */
  nextInt(maxExclusive: number): number;
}

export type InterpreterStatus = "continue" | "done" | "blocked";

export interface InterpreterOutcome<State> {
  readonly state: State;
  readonly summary: string;
  readonly status?: InterpreterStatus;
  readonly events?: readonly InterpretedEvent[];
}

export interface InterpreterOptions<State> {
  readonly seed: number;
  readonly maxSteps: number;
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly initialState: State;
  readonly initialEvents: readonly InterpretedEvent[];
  readonly interpret: (
    state: State,
    event: InterpretedEvent,
    controls: InterpreterControls,
  ) => InterpreterOutcome<State>;
  /** Optional invariant check run after every transition. */
  readonly verify?: (state: State, event: InterpretedEvent, step: number) => void;
}

export interface ReplayTraceEntry {
  readonly step: number;
  readonly type: string;
  readonly effectKey?: string;
  readonly summary: string;
  readonly at: string;
  readonly elapsedMs: number;
}

export interface InterpreterResult<State> {
  readonly seed: number;
  readonly status: "done" | "blocked" | "step-limit";
  readonly steps: number;
  readonly state: State;
  readonly trace: readonly ReplayTraceEntry[];
  readonly pendingEvents: number;
}

const OPTION_KEYS = new Set([
  "seed", "maxSteps", "clock", "ids", "initialState", "initialEvents", "interpret", "verify",
]);

function validateEvent(value: unknown): InterpretedEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RangeError("Invalid interpreted event");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!["type", "effect", "data"].includes(key)) {
      throw new RangeError("Invalid interpreted event");
    }
  }
  if (typeof record.type !== "string" || !ID.test(record.type)) {
    throw new RangeError("Invalid interpreted event type");
  }
  let effect: EffectDescription | undefined;
  if (record.effect !== undefined) {
    if (typeof record.effect !== "object" || record.effect === null) {
      throw new RangeError("Invalid effect description");
    }
    const description = record.effect as EffectDescription;
    effect = describeEffect({
      key: description.key,
      kind: description.kind,
      payload: description.payload,
    });
  }
  return {
    type: record.type,
    ...(effect === undefined ? {} : { effect }),
    ...(Object.hasOwn(record, "data") ? { data: record.data } : {}),
  };
}

function validateSeed(seed: unknown): number {
  if (!Number.isSafeInteger(seed) || (seed as number) < 0 || (seed as number) > 0xffff_ffff) {
    throw new RangeError("Interpreter seed must be an unsigned 32-bit integer");
  }
  return seed as number;
}

function readMonotonic(clock: Clock, previous: number): number {
  const value = clock.monotonicMs();
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError("Clock monotonic time must be non-negative and finite");
  }
  if (value < previous) {
    throw new RangeError("Clock monotonic time must not move backwards");
  }
  return value;
}

function readWall(clock: Clock): string {
  const value = clock.now();
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new RangeError("Clock wall time must be a valid Date");
  }
  return value.toISOString();
}

/**
 * Runs a bounded deterministic event interpreter over an injected clock and ID source.
 * The replay trace intentionally contains summaries and effect keys only, not payloads.
 */
export function runEventInterpreter<State>(
  options: InterpreterOptions<State>,
): InterpreterResult<State> {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new RangeError("Invalid interpreter options");
  }
  const record = options as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!OPTION_KEYS.has(key)) throw new RangeError("Invalid interpreter options");
  }
  const seed = validateSeed(record.seed);
  if (
    !Number.isSafeInteger(record.maxSteps) ||
    (record.maxSteps as number) < 1 || (record.maxSteps as number) > MAX_INTERPRETER_STEPS
  ) {
    throw new RangeError("Interpreter maxSteps must be a bounded positive integer");
  }
  const maxSteps = record.maxSteps as number;
  const clock = record.clock as Clock;
  if (
    typeof clock !== "object" || clock === null ||
    typeof clock.now !== "function" || typeof clock.monotonicMs !== "function"
  ) {
    throw new RangeError("Invalid interpreter clock");
  }
  const ids = record.ids as IdSource;
  if (typeof ids !== "object" || ids === null || typeof ids.next !== "function") {
    throw new RangeError("Invalid interpreter ID source");
  }
  if (typeof record.interpret !== "function") {
    throw new RangeError("Interpreter callback is required");
  }
  if (record.verify !== undefined && typeof record.verify !== "function") {
    throw new RangeError("Invalid interpreter verifier");
  }
  const interpret = record.interpret as InterpreterOptions<State>["interpret"];
  const verify = record.verify as InterpreterOptions<State>["verify"];
  if (!Array.isArray(record.initialEvents)) {
    throw new RangeError("Interpreter initial events must be an array");
  }
  if (record.initialEvents.length > MAX_INTERPRETER_QUEUE) {
    throw new RangeError("Interpreter event queue is too large");
  }
  const queue: InterpretedEvent[] = record.initialEvents.map(validateEvent);
  let state = record.initialState as State;
  const trace: ReplayTraceEntry[] = [];
  let lastMonotonic = readMonotonic(clock, 0);
  const startedMonotonic = lastMonotonic;
  let rng = seed;
  let steps = 0;

  const nextInt = (maxExclusive: number): number => {
    if (
      !Number.isSafeInteger(maxExclusive) || maxExclusive < 1 || maxExclusive > 0xffff_ffff
    ) {
      throw new RangeError("Invalid random bound");
    }
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng % maxExclusive;
  };

  while (queue.length > 0 && steps < maxSteps) {
    const event = queue.shift()!;
    const step = steps + 1;
    const at = readWall(clock);
    const currentMonotonic = readMonotonic(clock, lastMonotonic);
    lastMonotonic = currentMonotonic;
    const elapsedMs = currentMonotonic - startedMonotonic;
    const controls: InterpreterControls = {
      step,
      seed,
      clock,
      ids,
      nextInt,
    };
    const outcome = interpret(state, event, controls);
    if (
      typeof outcome !== "object" || outcome === null ||
      typeof outcome.summary !== "string" ||
      outcome.summary.length < 1 || outcome.summary.length > MAX_SUMMARY_LENGTH
    ) {
      throw new RangeError("Invalid interpreter outcome");
    }
    if (
      outcome.status !== undefined &&
      outcome.status !== "continue" && outcome.status !== "done" &&
      outcome.status !== "blocked"
    ) {
      throw new RangeError("Invalid interpreter status");
    }
    if (!Object.hasOwn(outcome, "state")) {
      throw new RangeError("Interpreter outcome is missing state");
    }
    state = outcome.state;
    if (outcome.events !== undefined) {
      if (!Array.isArray(outcome.events)) {
        throw new RangeError("Interpreter emitted events must be an array");
      }
      if (queue.length + outcome.events.length > MAX_INTERPRETER_QUEUE) {
        throw new RangeError("Interpreter event queue exceeded");
      }
      for (const emitted of outcome.events) queue.push(validateEvent(emitted));
    }
    verify?.(state, event, step);
    steps = step;
    trace.push({
      step,
      type: event.type,
      ...(event.effect === undefined ? {} : { effectKey: event.effect.key }),
      summary: outcome.summary,
      at,
      elapsedMs,
    });
    if (outcome.status === "blocked" || outcome.status === "done") {
      return {
        seed,
        status: outcome.status,
        steps,
        state,
        trace,
        pendingEvents: queue.length,
      };
    }
  }
  return {
    seed,
    status: queue.length === 0 ? "done" : "step-limit",
    steps,
    state,
    trace,
    pendingEvents: queue.length,
  };
}
