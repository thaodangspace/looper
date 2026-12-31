/** Injected time and identity sources; core never reads the ambient clock or randomness. */
export interface Clock {
  /** Current wall-clock instant. */
  now(): Date;
  /** Non-decreasing elapsed milliseconds. */
  monotonicMs(): number;
}

export interface IdSource {
  /** Returns a fresh deterministic identifier for the given prefix. */
  next(prefix?: string): string;
}

const PREFIX = /^[a-zA-Z][a-zA-Z0-9._:-]{0,31}$/;
const MAX_SEED = 0xffff_ffff;

/**
 * Creates a deterministic identifier source backed by a 32-bit LCG.
 * Identical seeds produce identical identifier sequences on every platform.
 */
export function createSeededIds(seed: number): IdSource {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > MAX_SEED) {
    throw new RangeError("ID seed must be an unsigned 32-bit integer");
  }
  let state = seed >>> 0;
  let sequence = 0;
  return {
    next(prefix = "id"): string {
      if (typeof prefix !== "string" || !PREFIX.test(prefix)) {
        throw new RangeError("Invalid ID prefix");
      }
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      sequence += 1;
      return `${prefix}-${state.toString(36)}-${sequence.toString(36)}`;
    },
  };
}
