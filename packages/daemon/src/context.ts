import {
  assembleContext,
  type AssembledContext,
  type ContextHandoff,
  type ContextLimits,
  type ContextOverhead,
  type GoalContract,
} from "@looper/core";
import {
  validateWorkerAssignment,
  workerContextSchema,
  workerHandoffSchema,
  type WorkerAssignment,
  type WorkerContext,
  type WorkerExecutionBinding,
  type WorkerLimits,
  type WorkerRole,
} from "@looper/protocol";
import { redactText } from "./redaction.js";

const TEXT_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const MAX_HANDOFF_INPUT_ITEMS = 256;
const PROTOCOL_SENSITIVE_ASSIGNMENT =
  /\b(?:authorization|password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|credentials)\b\s*[:=]\s*["']?[^\s"',;]+/gi;
const PROTOCOL_AUTH_SCHEME = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const PROTOCOL_PRIVATE_KEY = /-----(?:BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----/g;
const PROTOCOL_KNOWN_TOKEN =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
const HANDOFF_FIELDS = [
  "summary", "completed", "remaining", "decisions", "failedApproaches",
  "relevantFiles", "artifacts", "warnings",
] as const;
const HANDOFF_ARRAYS = new Set([
  "completed", "remaining", "decisions", "failedApproaches",
  "relevantFiles", "artifacts", "warnings",
]);

export type AssignmentContextBlockedReason =
  | "MANDATORY_OVERFLOW"
  | "INVALID_INPUT"
  | "HANDOFF_INVALID"
  | "CONTEXT_INVALID"
  | "ASSIGNMENT_INVALID";

export interface AssignmentContextBlocked {
  readonly ok: false;
  readonly reason: AssignmentContextBlockedReason;
  readonly message: string;
  readonly requiredTokens?: number;
  readonly availableTokens?: number;
  readonly requiredBytes?: number;
  readonly maxPromptBytes?: number;
}

export interface WorkerContextRequest {
  readonly contract: GoalContract;
  readonly role: WorkerRole;
  readonly taskId: string;
  readonly instructions?: readonly string[];
  /** Checkpoint handoff (may include missingFields) or plain worker handoff fields. */
  readonly handoff?: unknown;
  readonly contextWindowTokens: number;
  readonly overhead: ContextOverhead;
  readonly limits?: Partial<ContextLimits>;
}

export interface WorkerContextReady {
  readonly ok: true;
  readonly context: WorkerContext;
  readonly assembly: AssembledContext;
  readonly limits: WorkerLimits;
}

export type BuildWorkerContextResult = WorkerContextReady | AssignmentContextBlocked;

export interface WorkerAssignmentRequest extends WorkerContextRequest {
  readonly assignmentId: string;
  readonly loopId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly leaseId: string;
  readonly reservationId: string;
  readonly epoch: number;
  readonly cwd: string;
  readonly binding?: WorkerExecutionBinding;
}

export interface WorkerAssignmentReady extends WorkerContextReady {
  readonly assignment: WorkerAssignment;
}

export type BuildWorkerAssignmentResult = WorkerAssignmentReady | AssignmentContextBlocked;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function blocked(
  reason: AssignmentContextBlockedReason,
  message: string,
  details: {
    readonly requiredTokens?: number;
    readonly availableTokens?: number;
    readonly requiredBytes?: number;
    readonly maxPromptBytes?: number;
  } = {},
): AssignmentContextBlocked {
  return Object.freeze({
    ok: false,
    reason,
    message,
    ...(details.requiredTokens === undefined ? {} : { requiredTokens: details.requiredTokens }),
    ...(details.availableTokens === undefined ? {} : { availableTokens: details.availableTokens }),
    ...(details.requiredBytes === undefined ? {} : { requiredBytes: details.requiredBytes }),
    ...(details.maxPromptBytes === undefined ? {} : { maxPromptBytes: details.maxPromptBytes }),
  });
}

function protocolSafeRedact(value: string): string {
  return redactText(value)
    .replace(PROTOCOL_PRIVATE_KEY, "[REDACTED]")
    .replace(PROTOCOL_SENSITIVE_ASSIGNMENT, "[REDACTED]")
    .replace(PROTOCOL_AUTH_SCHEME, "[REDACTED]")
    .replace(PROTOCOL_KNOWN_TOKEN, "[REDACTED]");
}

function redactMandatory(
  value: unknown,
  label: string,
  maxBytes: number,
): { readonly ok: true; readonly text: string } | AssignmentContextBlocked {
  if (typeof value !== "string" || value.length === 0 || TEXT_CONTROL.test(value)) {
    return blocked("INVALID_INPUT", `Invalid ${label}`);
  }
  const redacted = protocolSafeRedact(value);
  if (Buffer.byteLength(redacted, "utf8") > maxBytes) {
    return blocked(
      "MANDATORY_OVERFLOW",
      `${label} cannot fit the assignment byte limit after redaction`,
      { requiredBytes: Buffer.byteLength(redacted, "utf8"), maxPromptBytes: maxBytes },
    );
  }
  return { ok: true, text: redacted };
}

function redactHandoff(value: unknown): ContextHandoff | null | AssignmentContextBlocked {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) return blocked("HANDOFF_INVALID", "Invalid handoff");
  for (const key of Object.keys(value)) {
    if (!(HANDOFF_FIELDS as readonly string[]).includes(key) && key !== "missingFields") {
      return blocked("HANDOFF_INVALID", "Invalid handoff field");
    }
  }
  const redacted: Record<string, unknown> = {};
  for (const field of HANDOFF_FIELDS) {
    const raw = value[field];
    if (raw === undefined) continue;
    if (HANDOFF_ARRAYS.has(field)) {
      if (!Array.isArray(raw) || raw.length > MAX_HANDOFF_INPUT_ITEMS) {
        return blocked("HANDOFF_INVALID", "Invalid handoff list");
      }
      const items: string[] = [];
      for (const item of raw) {
        if (typeof item !== "string" || item.length === 0 || TEXT_CONTROL.test(item)) {
          return blocked("HANDOFF_INVALID", "Invalid handoff item");
        }
        items.push(protocolSafeRedact(item));
      }
      if (items.length > 0) redacted[field] = items;
    } else {
      if (typeof raw !== "string" || TEXT_CONTROL.test(raw)) {
        return blocked("HANDOFF_INVALID", "Invalid handoff summary");
      }
      if (raw.length > 0) redacted[field] = protocolSafeRedact(raw);
    }
  }
  return Object.keys(redacted).length > 0
    ? redacted as ContextHandoff
    : null;
}

function isBlocked(
  value: unknown,
): value is AssignmentContextBlocked {
  return isRecord(value) && value.ok === false;
}

/** Maps contract attempt caps onto the P4 worker assignment limits exactly. */
export function workerLimitsFromContract(contract: GoalContract): WorkerLimits {
  return Object.freeze({
    maxIterations: contract.limits.maxIterations,
    maxToolCalls: contract.limits.maxToolCalls,
    maxDurationMs: contract.limits.maxDurationMs,
    maxCostMicros: contract.limits.maxCostMicros,
  });
}

function protocolHandoff(handoff: ContextHandoff | null): Record<string, unknown> | null {
  if (handoff === null) return null;
  const result: Record<string, unknown> = {};
  for (const field of HANDOFF_FIELDS) {
    const value = handoff[field];
    if (value === undefined) continue;
    if (HANDOFF_ARRAYS.has(field)) {
      const items = value as readonly string[];
      if (items.length > 0) result[field] = [...items];
    } else if (value.length > 0) {
      result[field] = value;
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

/**
 * Redacts contract/instructions/handoff and maps bounded assembled context to
 * the validated P4 worker context. Mandatory overflow blocks instead of
 * truncating contract fields.
 */
export function buildWorkerContext(input: WorkerContextRequest): BuildWorkerContextResult {
  if (!isRecord(input)) return blocked("INVALID_INPUT", "Invalid worker context request");
  const contract = input.contract;
  if (!isRecord(contract) || !isRecord(contract.model)) {
    return blocked("INVALID_INPUT", "Invalid worker context contract");
  }
  const goal = redactMandatory(contract.goal, "goal", 4096);
  if (isBlocked(goal)) return goal;

  const instructionInputs = input.instructions ?? [];
  if (!Array.isArray(instructionInputs)) {
    return blocked("INVALID_INPUT", "Invalid worker instructions");
  }
  if (instructionInputs.length > 32) {
    return blocked("MANDATORY_OVERFLOW", "Too many worker instructions for the assignment", {
      requiredBytes: instructionInputs.length,
      maxPromptBytes: 32,
    });
  }
  const instructions: string[] = [];
  for (const raw of instructionInputs) {
    const item = redactMandatory(raw, "instruction", 2048);
    if (isBlocked(item)) return item;
    instructions.push(item.text);
  }

  const acceptance: Array<{ id: string; statement: string }> = [];
  for (const criterion of contract.acceptance) {
    const statement = redactMandatory(criterion.statement, "acceptance statement", 1024);
    if (isBlocked(statement)) return statement;
    acceptance.push({ id: criterion.id, statement: statement.text });
  }

  const handoffResult = redactHandoff(input.handoff);
  if (isBlocked(handoffResult)) return handoffResult;
  const handoff = handoffResult;

  const coreInput = {
    contextWindowTokens: input.contextWindowTokens,
    contract: {
      revision: contract.revision,
      contentDigest: contract.contentDigest,
      goal: goal.text,
      acceptance,
      requiredAcceptanceIds: [...contract.requiredAcceptanceIds],
    },
    instructions: instructions.map((text, index) => ({
      id: `instruction-${index + 1}`,
      text,
    })),
    task: { id: input.taskId, role: input.role },
    handoff,
    overhead: {
      systemPrompt: input.overhead.systemPrompt,
      toolSchemas: input.overhead.toolSchemas,
      ...(input.overhead.resourceTokens === undefined
        ? {}
        : { resourceTokens: input.overhead.resourceTokens }),
      toolHeadroomTokens: input.overhead.toolHeadroomTokens,
      outputReserveTokens: input.overhead.outputReserveTokens,
      marginTokens: input.overhead.marginTokens,
    },
    ...(input.limits === undefined ? {} : { limits: input.limits }),
  };
  let assembled;
  try {
    assembled = assembleContext(coreInput);
  } catch {
    return blocked("INVALID_INPUT", "Invalid worker context input");
  }
  if (!assembled.ok) {
    return blocked(
      assembled.reason === "MANDATORY_OVERFLOW" ? "MANDATORY_OVERFLOW" : "INVALID_INPUT",
      assembled.message,
      {
        ...(assembled.requiredTokens === undefined ? {} : { requiredTokens: assembled.requiredTokens }),
        ...(assembled.availableTokens === undefined ? {} : { availableTokens: assembled.availableTokens }),
        ...(assembled.requiredBytes === undefined ? {} : { requiredBytes: assembled.requiredBytes }),
        ...(assembled.maxPromptBytes === undefined ? {} : { maxPromptBytes: assembled.maxPromptBytes }),
      },
    );
  }

  const handoffValue = protocolHandoff(assembled.value.handoff);
  if (handoffValue !== null) {
    const parsedHandoff = workerHandoffSchema.safeParse(handoffValue);
    if (!parsedHandoff.success) {
      return blocked("CONTEXT_INVALID", "Redacted handoff does not satisfy the worker contract");
    }
  }
  const contextCandidate = {
    goal: goal.text,
    instructions,
    acceptance,
    handoff: handoffValue,
  };
  const parsedContext = workerContextSchema.safeParse(contextCandidate);
  if (!parsedContext.success) {
    return blocked("CONTEXT_INVALID", "Bounded context does not satisfy the worker contract");
  }
  let limits: WorkerLimits;
  try {
    limits = workerLimitsFromContract(contract);
  } catch {
    return blocked("INVALID_INPUT", "Invalid contract limits");
  }
  return Object.freeze({
    ok: true,
    context: parsedContext.data,
    assembly: assembled.value,
    limits,
  });
}

/** Builds a complete, validated P4 assignment from bounded redacted context. */
export function buildWorkerAssignment(
  input: WorkerAssignmentRequest,
): BuildWorkerAssignmentResult {
  if (
    input.binding !== undefined &&
    input.contextWindowTokens !== input.binding.model.contextWindow
  ) {
    return blocked(
      "ASSIGNMENT_INVALID",
      "Assignment context window does not match the worker authorization binding",
    );
  }
  const contextResult = buildWorkerContext(input);
  if (!contextResult.ok) return contextResult;
  const assignmentCandidate = {
    assignmentId: input.assignmentId,
    loopId: input.loopId,
    runId: input.runId,
    taskId: input.taskId,
    attemptId: input.attemptId,
    leaseId: input.leaseId,
    reservationId: input.reservationId,
    epoch: input.epoch,
    role: input.role,
    cwd: input.cwd,
    model: {
      provider: input.contract.model.provider,
      model: input.contract.model.model,
    },
    limits: contextResult.limits,
    context: contextResult.context,
    ...(input.binding === undefined ? {} : { binding: input.binding }),
  };
  let assignment: WorkerAssignment;
  try {
    assignment = validateWorkerAssignment(assignmentCandidate);
  } catch {
    return blocked("ASSIGNMENT_INVALID", "Assignment does not satisfy the worker protocol limits");
  }
  return Object.freeze({
    ...contextResult,
    assignment,
  });
}
