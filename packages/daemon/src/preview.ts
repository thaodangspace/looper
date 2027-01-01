import {
  ContractError, createGoalContract,
  type ContractValidationReason, type GoalContract, type GoalContractInput, type GoalProject,
} from "@looper/core";
import {
  MAX_CONTRACT_BYTES,
  type LoopContractView, type LoopPreviewParams, type LoopPreviewResult,
  type LoopStartParams,
} from "@looper/protocol";
import { ConfigError, parseBoundedYaml } from "./config.js";

const CONTROL = /[\x00-\x1f\x7f]/;
const DIGEST = /^[0-9a-f]{64}$/;
const ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/])/;

const CONTRACT_YAML_OPTIONS = {
  maxBytes: MAX_CONTRACT_BYTES,
  maxDepth: 6,
  maxNodes: 4096,
  allowSequences: true,
  maxSequenceLength: 256,
  maxMapEntries: 64,
};

const TOP_LEVEL_YAML_KEYS = [
  "goal", "acceptance", "checks", "review", "policy", "model", "limits",
] as const;
const PLAIN_KEYS = ["kind", ...TOP_LEVEL_YAML_KEYS] as const;
const YAML_SOURCE_KEYS = ["kind", "content"] as const;

export type PreviewFailureReason =
  | ContractValidationReason
  | "INVALID_YAML"
  | "CONTRACT_TOO_LARGE"
  | "CONFIRMATION_REQUIRED"
  | "STALE_CONFIRMATION";

const PREVIEW_MESSAGES: Record<
  Exclude<PreviewFailureReason, ContractValidationReason>, string
> = {
  INVALID_YAML: "Invalid YAML contract",
  CONTRACT_TOO_LARGE: "Contract input is too large",
  CONFIRMATION_REQUIRED: "Explicit confirmation is required",
  STALE_CONFIRMATION: "Confirmation does not match current resolved content",
};

export class PreviewError extends Error {
  constructor(
    readonly reason: PreviewFailureReason,
    message?: string,
  ) {
    super(message ?? (reason in PREVIEW_MESSAGES
      ? PREVIEW_MESSAGES[reason as keyof typeof PREVIEW_MESSAGES]
      : "Invalid goal contract"));
    this.name = "PreviewError";
  }
}

export interface GoalPreviewFacts {
  readonly project: GoalProject;
  readonly baseSha: string;
  readonly excludedDirtyPaths: readonly string[];
}

export interface ConfirmedGoalStart {
  readonly contract: GoalContract;
  readonly preview: LoopPreviewResult;
  readonly confirmedDigest: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reject(reason: PreviewFailureReason, message?: string): never {
  throw new PreviewError(reason, message);
}

function assertKnownKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) reject("INVALID_CONTRACT");
  }
}

function mapYamlContract(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) reject("INVALID_CONTRACT");
  assertKnownKeys(value, TOP_LEVEL_YAML_KEYS);
  const mapped: Record<string, unknown> = {};
  if (Object.hasOwn(value, "goal")) mapped.goal = value.goal;
  if (Object.hasOwn(value, "acceptance")) {
    mapped.acceptance = Array.isArray(value.acceptance)
      ? value.acceptance.map((item) => {
        if (!isRecord(item)) return item;
        assertKnownKeys(item, ["id", "statement"]);
        return item;
      })
      : value.acceptance;
  }
  if (Object.hasOwn(value, "checks")) {
    mapped.checks = Array.isArray(value.checks)
      ? value.checks.map((item) => {
        if (!isRecord(item)) return item;
        assertKnownKeys(item, ["id", "argv", "timeout_ms"]);
        const check: Record<string, unknown> = {};
        if (Object.hasOwn(item, "id")) check.id = item.id;
        if (Object.hasOwn(item, "argv")) check.argv = item.argv;
        if (Object.hasOwn(item, "timeout_ms")) check.timeoutMs = item.timeout_ms;
        return check;
      })
      : value.checks;
  }
  for (const section of ["review", "policy", "model"] as const) {
    if (!Object.hasOwn(value, section)) continue;
    const field = value[section];
    if (isRecord(field)) {
      assertKnownKeys(field, section === "review"
        ? ["path", "required"]
        : section === "policy"
          ? ["mode", "delivery"]
          : ["provider", "model"]);
    }
    mapped[section] = field;
  }
  if (Object.hasOwn(value, "limits")) {
    const limits = value.limits;
    if (isRecord(limits)) {
      assertKnownKeys(limits, [
        "max_attempts", "max_iterations", "max_tool_calls", "max_duration_ms",
        "max_cost_micros",
      ]);
      const normalized: Record<string, unknown> = {};
      const names = {
        max_attempts: "maxAttempts",
        max_iterations: "maxIterations",
        max_tool_calls: "maxToolCalls",
        max_duration_ms: "maxDurationMs",
        max_cost_micros: "maxCostMicros",
      } as const;
      for (const [yamlKey, camelKey] of Object.entries(names)) {
        if (Object.hasOwn(limits, yamlKey)) normalized[camelKey] = limits[yamlKey];
      }
      mapped.limits = normalized;
    } else {
      mapped.limits = limits;
    }
  }
  return mapped;
}

function mapPlainSource(source: Record<string, unknown>): Record<string, unknown> {
  // A plain source is inline fields only: raw YAML content is a mixed
  // source, never silently ignored.
  if (Object.hasOwn(source, "content")) reject("INVALID_CONTRACT");
  assertKnownKeys(source, PLAIN_KEYS);
  const mapped: Record<string, unknown> = {};
  for (const key of TOP_LEVEL_YAML_KEYS) {
    if (Object.hasOwn(source, key)) mapped[key] = source[key];
  }
  return mapped;
}

function mapSource(source: unknown): {
  kind: "plain" | "yaml";
  fields: Record<string, unknown>;
} {
  if (!isRecord(source)) reject("INVALID_CONTRACT");
  if (source.kind === "plain") return { kind: "plain", fields: mapPlainSource(source) };
  if (source.kind === "yaml") {
    // A YAML source is the document only: any inline goal/model/checks/
    // limits/... field beside it is a mixed source and must be rejected,
    // never silently dropped in favor of the YAML document.
    assertKnownKeys(source, YAML_SOURCE_KEYS);
    if (typeof source.content !== "string") reject("INVALID_CONTRACT");
    if (Buffer.byteLength(source.content, "utf8") > MAX_CONTRACT_BYTES) {
      reject("CONTRACT_TOO_LARGE");
    }
    let parsed: unknown;
    try {
      parsed = parseBoundedYaml(source.content, CONTRACT_YAML_OPTIONS);
    } catch (error) {
      if (error instanceof ConfigError) reject("INVALID_YAML");
      throw error;
    }
    return { kind: "yaml", fields: mapYamlContract(parsed) };
  }
  reject("INVALID_CONTRACT");
}

export function toContractView(contract: GoalContract): LoopContractView {
  return {
    revision: contract.revision,
    source: contract.source,
    goal: contract.goal,
    acceptance: contract.acceptance.map((item) => ({
      id: item.id,
      statement: item.statement,
    })),
    requiredAcceptanceIds: [...contract.requiredAcceptanceIds],
    checks: contract.checks.map((check) => ({
      id: check.id,
      argv: [...check.argv],
      timeoutMs: check.timeoutMs,
    })),
    review: { path: contract.review.path, required: contract.review.required },
    policy: { mode: contract.policy.mode, delivery: contract.policy.delivery },
    limits: {
      maxAttempts: contract.limits.maxAttempts,
      maxIterations: contract.limits.maxIterations,
      maxToolCalls: contract.limits.maxToolCalls,
      maxDurationMs: contract.limits.maxDurationMs,
      maxCostMicros: contract.limits.maxCostMicros,
    },
    model: { provider: contract.model.provider, model: contract.model.model },
    project: { projectId: contract.project.projectId, root: contract.project.root },
    baseSha: contract.baseSha,
    excludedDirtyPaths: [...contract.excludedDirtyPaths],
    contentDigest: contract.contentDigest,
  };
}

function resolvePreview(
  request: LoopPreviewParams,
  facts: GoalPreviewFacts,
): { contract: GoalContract; preview: LoopPreviewResult } {
  if (!isRecord(request)) reject("INVALID_CONTRACT");
  if (typeof request.projectPath !== "string" || request.projectPath.length === 0 ||
      request.projectPath.length > 4096 || CONTROL.test(request.projectPath) ||
      !ABSOLUTE.test(request.projectPath) || request.projectPath === "/" ||
      request.projectPath.endsWith("/")) {
    reject("UNRESOLVED_SCOPE");
  }
  if (!isRecord(facts) || !isRecord(facts.project) ||
      typeof facts.project.root !== "string" || request.projectPath !== facts.project.root) {
    reject("UNRESOLVED_SCOPE");
  }
  const mapped = mapSource(request.source);
  const draft: Record<string, unknown> = {
    ...mapped.fields,
    revision: 1,
    source: mapped.kind,
    project: facts.project,
    baseSha: facts.baseSha,
    excludedDirtyPaths: facts.excludedDirtyPaths,
  };
  let contract: GoalContract;
  try {
    contract = createGoalContract(draft as GoalContractInput);
  } catch (error) {
    if (error instanceof ContractError) reject(error.reason, error.message);
    throw error;
  }
  const preview: LoopPreviewResult = {
    contentDigest: contract.contentDigest,
    confirmationRequired: true,
    executionStarted: false,
    contract: toContractView(contract),
  };
  return { contract, preview };
}

/** Resolves and validates a goal preview without persisting or executing anything. */
export function previewGoal(
  request: LoopPreviewParams,
  facts: GoalPreviewFacts,
): LoopPreviewResult {
  return resolvePreview(request, facts).preview;
}

/**
 * Authorizes a bounded start intent against freshly resolved facts. Confirmation
 * only authorizes the exact previewed content and never fills missing fields.
 */
export function confirmGoalStart(
  request: LoopStartParams,
  facts: GoalPreviewFacts,
): ConfirmedGoalStart {
  if (!isRecord(request)) reject("INVALID_CONTRACT");
  if (request.confirm !== true) reject("CONFIRMATION_REQUIRED");
  if (typeof request.confirmedDigest !== "string") reject("INVALID_CONTRACT");
  const { contract, preview } = resolvePreview({
    projectPath: request.projectPath,
    source: request.source,
  } as LoopPreviewParams, facts);
  if (!DIGEST.test(request.confirmedDigest) ||
      request.confirmedDigest !== preview.contentDigest) {
    reject("STALE_CONFIRMATION");
  }
  return {
    contract,
    preview,
    confirmedDigest: request.confirmedDigest,
  };
}
