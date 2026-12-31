/**
 * Pure integer budget arithmetic and admission policy types. Core never reads
 * ambient time, randomness, filesystems or storage; callers inject persisted
 * amounts and configured caps.
 */

export const BUDGET_DIMENSIONS = [
  "attempts", "iterations", "toolCalls", "durationMs", "costMicros",
] as const;
export type BudgetDimension = (typeof BUDGET_DIMENSIONS)[number];

export interface BudgetAmounts {
  readonly attempts: number;
  readonly iterations: number;
  readonly toolCalls: number;
  readonly durationMs: number;
  readonly costMicros: number;
}

export interface BudgetDelta {
  readonly attempts: number;
  readonly iterations: number;
  readonly toolCalls: number;
  readonly durationMs: number;
  readonly costMicros: number;
}

export interface BudgetLimits {
  readonly maxAttempts: number;
  readonly maxIterations: number;
  readonly maxToolCalls: number;
  readonly maxDurationMs: number;
  readonly maxCostMicros: number;
}

export type BudgetCapSet = Partial<BudgetLimits>;

export interface AdmissionCaps {
  readonly global?: BudgetCapSet;
  readonly lifetime?: BudgetCapSet;
}

export const BUDGET_LIMIT_KEYS = Object.freeze({
  attempts: "maxAttempts",
  iterations: "maxIterations",
  toolCalls: "maxToolCalls",
  durationMs: "maxDurationMs",
  costMicros: "maxCostMicros",
} as const satisfies Record<BudgetDimension, keyof BudgetLimits>);

export type BudgetLimitKey = (typeof BUDGET_LIMIT_KEYS)[BudgetDimension];

export const ZERO_BUDGET_AMOUNTS: BudgetAmounts = Object.freeze({
  attempts: 0,
  iterations: 0,
  toolCalls: 0,
  durationMs: 0,
  costMicros: 0,
});

export type CostPricing =
  | { readonly kind: "priced" }
  | { readonly kind: "bounded"; readonly upperBoundMicros: number }
  | { readonly kind: "unpriced" };

export interface CostReservation {
  readonly kind: "priced" | "bounded";
  readonly costMicros: number;
  readonly upperBoundMicros?: number;
}

export type CostResolution =
  | { readonly ok: true; readonly reservation: CostReservation }
  | { readonly ok: false; readonly reason: "UNPRICED" };

export type BudgetFitResult =
  | { readonly ok: true }
  | {
    readonly ok: false;
    readonly dimension: BudgetDimension;
    readonly limit: number;
    readonly required: number;
  };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function assertInteger(
  value: unknown,
  label: string,
  minimum: number,
): number {
  if (
    typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum
  ) {
    throw new RangeError(`Invalid ${label}`);
  }
  return value;
}

function readAmounts(value: unknown, label: string): BudgetAmounts {
  if (!isRecord(value) || !onlyKeys(value, BUDGET_DIMENSIONS)) {
    throw new RangeError(`Invalid ${label}`);
  }
  for (const dimension of BUDGET_DIMENSIONS) {
    if (!Object.hasOwn(value, dimension)) throw new RangeError(`Invalid ${label}`);
  }
  return Object.freeze({
    attempts: assertInteger(value.attempts, `${label} attempts`, 0),
    iterations: assertInteger(value.iterations, `${label} iterations`, 0),
    toolCalls: assertInteger(value.toolCalls, `${label} tool calls`, 0),
    durationMs: assertInteger(value.durationMs, `${label} duration`, 0),
    costMicros: assertInteger(value.costMicros, `${label} cost`, 0),
  });
}

function readDelta(value: unknown): BudgetDelta {
  if (!isRecord(value) || !onlyKeys(value, BUDGET_DIMENSIONS)) {
    throw new RangeError("Invalid budget delta");
  }
  for (const dimension of BUDGET_DIMENSIONS) {
    if (!Object.hasOwn(value, dimension)) throw new RangeError("Invalid budget delta");
  }
  const read = (dimension: BudgetDimension): number => {
    const amount = value[dimension];
    if (typeof amount !== "number" || !Number.isSafeInteger(amount)) {
      throw new RangeError(`Invalid budget delta ${dimension}`);
    }
    return amount;
  };
  return {
    attempts: read("attempts"),
    iterations: read("iterations"),
    toolCalls: read("toolCalls"),
    durationMs: read("durationMs"),
    costMicros: read("costMicros"),
  };
}

/** Validates and freezes a complete non-negative integer budget vector. */
export function createBudgetAmounts(value: unknown): BudgetAmounts {
  return readAmounts(value, "budget amounts");
}

/** Adds budget vectors with checked integer arithmetic; overflow is rejected. */
export function addBudgetAmounts(...amounts: readonly BudgetAmounts[]): BudgetAmounts {
  const totals = BUDGET_DIMENSIONS.map(() => 0n);
  for (const amount of amounts) {
    const validated = readAmounts(amount, "budget amounts");
    for (const [index, dimension] of BUDGET_DIMENSIONS.entries()) {
      totals[index] = totals[index]! + BigInt(validated[dimension]);
    }
  }
  const result: Record<BudgetDimension, number> = {
    attempts: 0,
    iterations: 0,
    toolCalls: 0,
    durationMs: 0,
    costMicros: 0,
  };
  for (const [index, dimension] of BUDGET_DIMENSIONS.entries()) {
    if (totals[index]! > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError("Budget amount overflow");
    }
    result[dimension] = Number(totals[index]!);
  }
  return Object.freeze(result) as BudgetAmounts;
}

/** Validates a partial or complete set of finite positive caps; omitted caps stay disabled. */
export function normalizeBudgetCaps(value: unknown): BudgetCapSet {
  if (value === undefined) return Object.freeze({});
  if (!isRecord(value)) throw new RangeError("Invalid budget caps");
  const allowed = Object.values(BUDGET_LIMIT_KEYS);
  if (!onlyKeys(value, allowed)) throw new RangeError("Invalid budget caps");
  const result: Partial<Record<keyof BudgetLimits, number>> = {};
  for (const dimension of BUDGET_DIMENSIONS) {
    const key = BUDGET_LIMIT_KEYS[dimension];
    if (value[key] === undefined) continue;
    result[key] = assertInteger(value[key], key, 1);
  }
  return Object.freeze(result) as BudgetCapSet;
}

/** Validates global and lifetime admission caps, dropping omitted keys. */
export function normalizeAdmissionCaps(value: unknown): AdmissionCaps {
  if (value === undefined) return Object.freeze({});
  if (!isRecord(value) || !onlyKeys(value, ["global", "lifetime"])) {
    throw new RangeError("Invalid admission caps");
  }
  return Object.freeze({
    ...(value.global === undefined ? {} : { global: normalizeBudgetCaps(value.global) }),
    ...(value.lifetime === undefined ? {} : { lifetime: normalizeBudgetCaps(value.lifetime) }),
  });
}

/**
 * Checks spent + outstanding + requested <= limit for every enabled constraint.
 * Sums use exact integers so large safe inputs cannot wrap and bypass a cap.
 */
export function checkBudgetFit(input: {
  readonly spent: BudgetAmounts;
  readonly outstanding: BudgetAmounts;
  readonly requested: BudgetAmounts;
  readonly limits: BudgetCapSet;
}): BudgetFitResult {
  if (!isRecord(input)) throw new RangeError("Invalid budget fit input");
  if (!onlyKeys(input, ["spent", "outstanding", "requested", "limits"])) {
    throw new RangeError("Invalid budget fit input");
  }
  for (const key of ["spent", "outstanding", "requested", "limits"] as const) {
    if (!Object.hasOwn(input, key)) throw new RangeError("Invalid budget fit input");
  }
  const spent = readAmounts(input.spent, "spent budget");
  const outstanding = readAmounts(input.outstanding, "outstanding budget");
  const requested = readAmounts(input.requested, "requested budget");
  const limits = normalizeBudgetCaps(input.limits);
  for (const dimension of BUDGET_DIMENSIONS) {
    const limitKey = BUDGET_LIMIT_KEYS[dimension];
    const limit = limits[limitKey];
    if (limit === undefined) continue;
    const required = BigInt(spent[dimension]) +
      BigInt(outstanding[dimension]) + BigInt(requested[dimension]);
    if (required > BigInt(limit)) {
      return Object.freeze({
        ok: false,
        dimension,
        limit,
        required: required > BigInt(Number.MAX_SAFE_INTEGER)
          ? Number.MAX_SAFE_INTEGER
          : Number(required),
      });
    }
  }
  return Object.freeze({ ok: true });
}

/**
 * Resolves pricing conservatively: known prices keep the requested amount,
 * bounded prices never reserve below their upper bound, and unpriced or
 * malformed pricing is denied rather than treated as free.
 */
export function resolveCostReservation(input: {
  readonly pricing: unknown;
  readonly requestedCostMicros: number;
}): CostResolution {
  if (!isRecord(input) || !onlyKeys(input, ["pricing", "requestedCostMicros"])) {
    throw new RangeError("Invalid cost reservation input");
  }
  const requested = assertInteger(input.requestedCostMicros, "requested cost", 0);
  const pricing = input.pricing;
  if (!isRecord(pricing)) return Object.freeze({ ok: false, reason: "UNPRICED" });
  if (pricing.kind === "priced" && onlyKeys(pricing, ["kind"])) {
    return Object.freeze({
      ok: true,
      reservation: Object.freeze({ kind: "priced", costMicros: requested }),
    });
  }
  if (pricing.kind === "bounded" && onlyKeys(pricing, ["kind", "upperBoundMicros"])) {
    const bound = pricing.upperBoundMicros;
    if (
      typeof bound !== "number" || !Number.isSafeInteger(bound) || bound < 1
    ) {
      return Object.freeze({ ok: false, reason: "UNPRICED" });
    }
    return Object.freeze({
      ok: true,
      reservation: Object.freeze({
        kind: "bounded",
        costMicros: Math.max(requested, bound),
        upperBoundMicros: bound,
      }),
    });
  }
  return Object.freeze({ ok: false, reason: "UNPRICED" });
}

/**
 * Reconciles a reservation hold after a change in charged usage. A positive
 * delta consumes outstanding capacity; a negative correction restores it up
 * to the originally requested amount. Holds never become negative.
 */
export function adjustOutstanding(input: {
  readonly requested: BudgetAmounts;
  readonly outstanding: BudgetAmounts;
  readonly delta: BudgetDelta;
}): BudgetAmounts {
  if (!isRecord(input) || !onlyKeys(input, ["requested", "outstanding", "delta"])) {
    throw new RangeError("Invalid outstanding adjustment");
  }
  const requested = readAmounts(input.requested, "requested budget");
  const outstanding = readAmounts(input.outstanding, "outstanding budget");
  const delta = readDelta(input.delta);
  const next: Record<BudgetDimension, number> = {
    attempts: 0,
    iterations: 0,
    toolCalls: 0,
    durationMs: 0,
    costMicros: 0,
  };
  for (const dimension of BUDGET_DIMENSIONS) {
    const held = BigInt(outstanding[dimension]) - BigInt(delta[dimension]);
    const clamped = held < 0n
      ? 0n
      : held > BigInt(requested[dimension])
        ? BigInt(requested[dimension])
        : held;
    next[dimension] = Number(clamped);
  }
  return Object.freeze(next);
}
