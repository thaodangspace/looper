import { createHash } from "node:crypto";

const IDENTIFIER = /^[a-zA-Z0-9._:-]{1,128}$/;
const ACCEPTANCE_ID = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const MODEL_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const TEXT_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

const MAX_GOAL_TEXT = 4096;
const MAX_ACCEPTANCE = 64;
const MAX_CHECKS = 64;
const MAX_CHECKS_ARGV = 64;
const MAX_ARG = 1024;
const MAX_DIRTY_PATHS = 1024;
const MAX_PATH = 1024;
const MAX_TIMEOUT_MS = 600_000;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 1_000;
const MAX_ITERATIONS = 10_000;
const MAX_TOOL_CALLS = 1_000_000;
const MAX_DURATION_MS = 86_400_000;
const MAX_COST_MICROS = 1_000_000_000_000;
const MAX_REVISION = 1_000_000;

export type GoalContractSource = "plain" | "yaml";

export interface GoalProject {
  readonly projectId: string;
  readonly root: string;
}

export interface AcceptanceCriterion {
  readonly id: string;
  readonly statement: string;
}

export interface CheckCommand {
  readonly id: string;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
}

export interface CheckCommandInput {
  readonly id?: string;
  readonly argv?: readonly string[];
  readonly timeoutMs?: number;
}

export interface ReviewPolicy {
  readonly path: "independent";
  readonly required: true;
}

export interface ReviewPolicyInput {
  readonly path?: string;
  readonly required?: boolean;
}

export interface GoalPolicy {
  readonly mode: "goal";
  readonly delivery: "local";
}

export interface GoalPolicyInput {
  readonly mode?: string;
  readonly delivery?: string;
}

export interface ModelSelection {
  readonly provider: string;
  readonly model: string;
}

export interface ModelSelectionInput {
  readonly provider?: string;
  readonly model?: string;
}

export interface AttemptLimits {
  readonly maxAttempts: number;
  readonly maxIterations: number;
  readonly maxToolCalls: number;
  readonly maxDurationMs: number;
  readonly maxCostMicros: number;
}

export interface GoalContract {
  readonly revision: number;
  readonly source: GoalContractSource;
  readonly goal: string;
  readonly acceptance: readonly AcceptanceCriterion[];
  readonly requiredAcceptanceIds: readonly string[];
  readonly checks: readonly CheckCommand[];
  readonly review: ReviewPolicy;
  readonly policy: GoalPolicy;
  readonly limits: AttemptLimits;
  readonly model: ModelSelection;
  readonly project: GoalProject;
  readonly baseSha: string;
  readonly excludedDirtyPaths: readonly string[];
  readonly contentDigest: string;
}

export interface GoalContractInput {
  readonly revision?: number;
  readonly source?: GoalContractSource;
  readonly goal?: string;
  readonly acceptance?: readonly AcceptanceCriterion[];
  readonly checks?: readonly CheckCommandInput[];
  readonly review?: ReviewPolicyInput | null;
  readonly policy?: GoalPolicyInput | null;
  readonly limits?: Partial<AttemptLimits> | null;
  readonly model?: ModelSelectionInput | null;
  readonly project?: Partial<GoalProject> | null;
  readonly baseSha?: string | null;
  readonly excludedDirtyPaths?: readonly string[] | null;
}

export type ContractValidationReason =
  | "INVALID_CONTRACT"
  | "INVALID_REVISION"
  | "MISSING_GOAL"
  | "INVALID_GOAL"
  | "MISSING_ACCEPTANCE"
  | "INVALID_ACCEPTANCE"
  | "MISSING_CHECKS"
  | "INVALID_CHECKS"
  | "MISSING_REVIEW"
  | "UNSUPPORTED_REVIEW"
  | "MISSING_POLICY"
  | "UNSUPPORTED_POLICY"
  | "MISSING_MODEL"
  | "INVALID_MODEL"
  | "INVALID_CAPS"
  | "ZERO_ATTEMPTS"
  | "UNRESOLVED_SCOPE"
  | "INVALID_BASE_SHA"
  | "INVALID_EXCLUSIONS"
  | "UNAUTHORIZED_CONTRACT_CHANGE"
  | "REVISION_CONFLICT";

const MESSAGES: Record<ContractValidationReason, string> = {
  INVALID_CONTRACT: "Invalid goal contract",
  INVALID_REVISION: "Invalid contract revision",
  MISSING_GOAL: "Goal is required",
  INVALID_GOAL: "Invalid goal text",
  MISSING_ACCEPTANCE: "At least one required acceptance criterion is required",
  INVALID_ACCEPTANCE: "Invalid acceptance criteria",
  MISSING_CHECKS: "At least one check command is required",
  INVALID_CHECKS: "Invalid check command",
  MISSING_REVIEW: "Review path is required",
  UNSUPPORTED_REVIEW: "Only independent required review is supported",
  MISSING_POLICY: "Explicit local policy is required",
  UNSUPPORTED_POLICY: "Only goal mode with local delivery is supported",
  MISSING_MODEL: "Explicit model selection is required",
  INVALID_MODEL: "Invalid model selection",
  INVALID_CAPS: "Invalid or missing finite limits",
  ZERO_ATTEMPTS: "Attempt limit must be positive",
  UNRESOLVED_SCOPE: "Project scope is unresolved",
  INVALID_BASE_SHA: "Invalid base commit",
  INVALID_EXCLUSIONS: "Invalid dirty path exclusions",
  UNAUTHORIZED_CONTRACT_CHANGE: "Only a user can change the goal contract",
  REVISION_CONFLICT: "Contract revision conflict",
};

export class ContractError extends Error {
  constructor(
    readonly reason: ContractValidationReason,
    message = MESSAGES[reason],
  ) {
    super(message);
    this.name = "ContractError";
  }
}

function fail(reason: ContractValidationReason): never {
  throw new ContractError(reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER.test(value);
}

function isSafeText(value: unknown, max: number, pattern = CONTROL): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max &&
    !pattern.test(value);
}

function isAbsolutePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 2 || value.length > 4096 || CONTROL.test(value)) {
    return false;
  }
  if (value === "/" || value.endsWith("/")) return false;
  return /^(?:\/|[A-Za-z]:[\\/])/.test(value);
}

function validateLimits(value: unknown): AttemptLimits {
  if (value === undefined || value === null || !isRecord(value)) fail("INVALID_CAPS");
  if (!onlyKeys(value, [
    "maxAttempts", "maxIterations", "maxToolCalls", "maxDurationMs", "maxCostMicros",
  ])) fail("INVALID_CAPS");
  const {
    maxAttempts, maxIterations, maxToolCalls, maxDurationMs, maxCostMicros,
  } = value;
  if (maxAttempts === 0) fail("ZERO_ATTEMPTS");
  if (!Number.isSafeInteger(maxAttempts) || (maxAttempts as number) < 1 ||
      (maxAttempts as number) > MAX_ATTEMPTS) fail("INVALID_CAPS");
  if (!Number.isSafeInteger(maxIterations) || (maxIterations as number) < 1 ||
      (maxIterations as number) > MAX_ITERATIONS) fail("INVALID_CAPS");
  if (!Number.isSafeInteger(maxToolCalls) || (maxToolCalls as number) < 1 ||
      (maxToolCalls as number) > MAX_TOOL_CALLS) fail("INVALID_CAPS");
  if (!Number.isSafeInteger(maxDurationMs) || (maxDurationMs as number) < 1 ||
      (maxDurationMs as number) > MAX_DURATION_MS) fail("INVALID_CAPS");
  if (!Number.isSafeInteger(maxCostMicros) || (maxCostMicros as number) < 1 ||
      (maxCostMicros as number) > MAX_COST_MICROS) fail("INVALID_CAPS");
  return {
    maxAttempts: maxAttempts as number,
    maxIterations: maxIterations as number,
    maxToolCalls: maxToolCalls as number,
    maxDurationMs: maxDurationMs as number,
    maxCostMicros: maxCostMicros as number,
  };
}

function validateModel(value: unknown): ModelSelection {
  if (value === undefined || value === null) fail("MISSING_MODEL");
  if (!isRecord(value) || !onlyKeys(value, ["provider", "model"])) fail("INVALID_MODEL");
  if (typeof value.provider !== "string" || typeof value.model !== "string") fail("INVALID_MODEL");
  if (!MODEL_TOKEN.test(value.provider) || !MODEL_TOKEN.test(value.model)) fail("INVALID_MODEL");
  return { provider: value.provider, model: value.model };
}

function validatePolicy(value: unknown): GoalPolicy {
  if (value === undefined || value === null) fail("MISSING_POLICY");
  if (!isRecord(value) || !onlyKeys(value, ["mode", "delivery"])) fail("UNSUPPORTED_POLICY");
  if (value.mode === undefined || value.delivery === undefined) fail("MISSING_POLICY");
  if (value.mode !== "goal" || value.delivery !== "local") fail("UNSUPPORTED_POLICY");
  return { mode: "goal", delivery: "local" };
}

function validateReview(value: unknown): ReviewPolicy {
  if (value === undefined || value === null) fail("MISSING_REVIEW");
  if (!isRecord(value) || !onlyKeys(value, ["path", "required"])) fail("INVALID_CONTRACT");
  if (value.path === undefined || value.path === null || value.path === "") fail("MISSING_REVIEW");
  if (value.path !== "independent") fail("UNSUPPORTED_REVIEW");
  if (value.required !== undefined && value.required !== true) fail("UNSUPPORTED_REVIEW");
  return { path: "independent", required: true };
}

function validateAcceptance(value: unknown): {
  acceptance: readonly AcceptanceCriterion[];
  requiredAcceptanceIds: readonly string[];
} {
  if (value === undefined || value === null) fail("MISSING_ACCEPTANCE");
  if (!Array.isArray(value)) fail("INVALID_ACCEPTANCE");
  if (value.length === 0) fail("MISSING_ACCEPTANCE");
  if (value.length > MAX_ACCEPTANCE) fail("INVALID_ACCEPTANCE");
  const seen = new Set<string>();
  const acceptance: AcceptanceCriterion[] = [];
  for (const item of value) {
    if (!isRecord(item) || !onlyKeys(item, ["id", "statement"])) fail("INVALID_ACCEPTANCE");
    if (typeof item.id !== "string" || !ACCEPTANCE_ID.test(item.id)) fail("INVALID_ACCEPTANCE");
    if (!isSafeText(item.statement, 1024, TEXT_CONTROL)) fail("INVALID_ACCEPTANCE");
    if (seen.has(item.id)) fail("INVALID_ACCEPTANCE");
    seen.add(item.id);
    acceptance.push(Object.freeze({ id: item.id, statement: item.statement }));
  }
  const frozenAcceptance = Object.freeze(acceptance);
  return {
    acceptance: frozenAcceptance,
    requiredAcceptanceIds: Object.freeze(frozenAcceptance.map((item) => item.id)),
  };
}

function validateChecks(value: unknown): readonly CheckCommand[] {
  if (value === undefined || value === null) fail("MISSING_CHECKS");
  if (!Array.isArray(value)) fail("INVALID_CHECKS");
  if (value.length === 0) fail("MISSING_CHECKS");
  if (value.length > MAX_CHECKS) fail("INVALID_CHECKS");
  const seen = new Set<string>();
  const checks: CheckCommand[] = [];
  for (const [index, item] of value.entries()) {
    if (!isRecord(item) || !onlyKeys(item, ["id", "argv", "timeoutMs"])) fail("INVALID_CHECKS");
    if (!Array.isArray(item.argv) || item.argv.length === 0 || item.argv.length > MAX_CHECKS_ARGV) {
      fail("INVALID_CHECKS");
    }
    const argv: string[] = [];
    for (const arg of item.argv) {
      if (typeof arg !== "string" || arg.length === 0 || arg.length > MAX_ARG || CONTROL.test(arg)) {
        fail("INVALID_CHECKS");
      }
      argv.push(arg);
    }
    const id = item.id === undefined ? `check-${index + 1}` : item.id;
    if (typeof id !== "string" || !isIdentifier(id) || seen.has(id)) fail("INVALID_CHECKS");
    seen.add(id);
    const timeoutMs = item.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : item.timeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || (timeoutMs as number) < 1 ||
        (timeoutMs as number) > MAX_TIMEOUT_MS) fail("INVALID_CHECKS");
    checks.push(Object.freeze({
      id,
      argv: Object.freeze(argv),
      timeoutMs: timeoutMs as number,
    }));
  }
  return Object.freeze(checks);
}

function validateProject(value: unknown): GoalProject {
  if (value === undefined || value === null) fail("UNRESOLVED_SCOPE");
  if (!isRecord(value) || !onlyKeys(value, ["projectId", "root"])) fail("UNRESOLVED_SCOPE");
  if (!isIdentifier(value.projectId) || !isAbsolutePath(value.root)) fail("UNRESOLVED_SCOPE");
  return Object.freeze({ projectId: value.projectId, root: value.root });
}

function validateBaseSha(value: unknown): string {
  if (typeof value !== "string" || !OBJECT_ID.test(value)) fail("INVALID_BASE_SHA");
  return value;
}

function validateExclusions(value: unknown): readonly string[] {
  if (value === undefined || value === null) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > MAX_DIRTY_PATHS) fail("INVALID_EXCLUSIONS");
  const unique = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > MAX_PATH ||
        CONTROL.test(item) || item.startsWith("/") || /^[A-Za-z]:/.test(item) ||
        item.includes("\\") || item.endsWith("/")) fail("INVALID_EXCLUSIONS");
    const segments = item.split("/");
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      fail("INVALID_EXCLUSIONS");
    }
    unique.add(item);
  }
  return Object.freeze([...unique].sort());
}

function validateGoal(value: unknown): string {
  if (value === undefined || value === null || value === "") fail("MISSING_GOAL");
  if (typeof value !== "string") fail("INVALID_GOAL");
  if (value.trim().length === 0) fail("MISSING_GOAL");
  if (value.length > MAX_GOAL_TEXT || TEXT_CONTROL.test(value)) fail("INVALID_GOAL");
  return value;
}

function validateRevision(value: unknown): number {
  if (value === undefined) return 1;
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > MAX_REVISION) {
    fail("INVALID_REVISION");
  }
  return value as number;
}

/** Builds an immutable, content-addressed goal contract revision. */
export function createGoalContract(input: GoalContractInput): GoalContract {
  if (!isRecord(input) || !onlyKeys(input, [
    "revision", "source", "goal", "acceptance", "checks", "review", "policy", "limits",
    "model", "project", "baseSha", "excludedDirtyPaths",
  ])) fail("INVALID_CONTRACT");
  const revision = validateRevision(input.revision);
  const source = input.source ?? "plain";
  if (source !== "plain" && source !== "yaml") fail("INVALID_CONTRACT");
  const goal = validateGoal(input.goal);
  const { acceptance, requiredAcceptanceIds } = validateAcceptance(input.acceptance);
  const checks = validateChecks(input.checks);
  const review = Object.freeze(validateReview(input.review));
  const policy = Object.freeze(validatePolicy(input.policy));
  const limits = Object.freeze(validateLimits(input.limits));
  const model = Object.freeze(validateModel(input.model));
  const project = validateProject(input.project);
  const baseSha = validateBaseSha(input.baseSha);
  const excludedDirtyPaths = validateExclusions(input.excludedDirtyPaths);
  const content = {
    revision,
    source: source as GoalContractSource,
    goal,
    acceptance,
    requiredAcceptanceIds,
    checks,
    review,
    policy,
    limits,
    model,
    project,
    baseSha,
    excludedDirtyPaths,
  };
  const digest = createHash("sha256").update(JSON.stringify(content)).digest("hex");
  return Object.freeze({ ...content, contentDigest: digest });
}

export interface GoalContractAmendment {
  readonly actor: "user" | "agent" | "system";
  readonly expectedRevision: number;
  readonly draft: GoalContractInput;
}

/**
 * Appends a user-authorized contract revision. Agent-authored and stale
 * amendments are rejected and the previous revision remains untouched.
 */
export function amendGoalContract(
  current: GoalContract,
  amendment: GoalContractAmendment,
): GoalContract {
  if (!isRecord(amendment)) fail("INVALID_CONTRACT");
  if (amendment.actor !== "user") fail("UNAUTHORIZED_CONTRACT_CHANGE");
  if (!Number.isSafeInteger(amendment.expectedRevision) ||
      amendment.expectedRevision !== current.revision) fail("REVISION_CONFLICT");
  if (!isRecord(amendment.draft)) fail("INVALID_CONTRACT");
  const nextRevision = current.revision + 1;
  if (nextRevision > MAX_REVISION) fail("INVALID_REVISION");
  const draft = amendment.draft as Record<string, unknown>;
  if (draft.revision !== undefined && draft.revision !== nextRevision) fail("INVALID_REVISION");
  const currentContent: Record<string, unknown> = {
    source: current.source,
    goal: current.goal,
    acceptance: current.acceptance,
    checks: current.checks,
    review: current.review,
    policy: current.policy,
    limits: current.limits,
    model: current.model,
    project: current.project,
    baseSha: current.baseSha,
    excludedDirtyPaths: current.excludedDirtyPaths,
  };
  return createGoalContract({
    ...currentContent,
    ...draft,
    revision: nextRevision,
  } as GoalContractInput);
}
