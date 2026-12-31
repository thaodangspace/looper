import { z } from "zod";
import { ProtocolError } from "./errors.js";
import { MAX_FRAME_BYTES } from "./frames.js";
import {
  cursorSchema, identifierSchema, PROTOCOL_VERSION, protocolVersionSchema, validateFrame,
  type ClientFrame, type Direction, type ServerFrame,
} from "./messages.js";

export const MAX_CONTRACT_BYTES = 64 * 1024;
export const MAX_LOOP_LIST = 100;
export const MAX_LOOP_LOGS = 200;

const MAX_GOAL = 4096;
const MAX_ARG = 1024;
const MAX_ACCEPTANCE = 64;
const MAX_CHECKS = 64;
const MAX_DIRTY_PATHS = 1024;
const CONTROL = /[\x00-\x1f\x7f]/;
const TEXT_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const ACCEPTANCE_ID = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const MODEL_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DIGEST = /^[0-9a-f]{64}$/;

export const LOOP_METHODS = [
  "loop.preview", "loop.start", "loop.list", "loop.inspect", "loop.logs",
  "loop.pause", "loop.resume", "loop.stop",
] as const;
export type LoopMethod = (typeof LOOP_METHODS)[number];

function boundedArray<T extends z.ZodType>(item: T, max: number) {
  return z.custom<unknown[]>((value) => Array.isArray(value) && value.length <= max)
    .pipe(z.array(item));
}

const mutationKeySchema = identifierSchema;
const digestSchema = z.string().regex(DIGEST);
const objectIdSchema = z.string().regex(OBJECT_ID);
const boundedText = (max: number, pattern = TEXT_CONTROL) =>
  z.string().min(1).max(max).refine((value) => !pattern.test(value));
const absolutePathSchema = z.string().max(4096).refine((value) =>
  value !== "/" && !value.endsWith("/") && !CONTROL.test(value) &&
  /^(?:\/|[A-Za-z]:[\\/])/.test(value));
const relativePathSchema = z.string().min(1).max(1024).refine((value) =>
  !CONTROL.test(value) && !value.startsWith("/") && !/^[A-Za-z]:/.test(value) &&
  !value.includes("\\") && !value.endsWith("/") &&
  value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."));

const modelTokenSchema = z.string().regex(MODEL_TOKEN);
const acceptanceIdSchema = z.string().regex(ACCEPTANCE_ID);

export const loopDesiredStateSchema = z.enum([
  "pending", "running", "paused", "stopped", "completed",
]);
export const loopObservedStateSchema = z.enum([
  "draft", "active", "waiting", "pausing", "paused", "blocked",
  "stopping", "stopped", "completed",
]);

export const loopPlainSourceSchema = z.strictObject({
  kind: z.literal("plain"),
  goal: z.string().max(MAX_GOAL).optional(),
  acceptance: boundedArray(z.strictObject({
    id: z.string().max(64).optional(),
    statement: z.string().max(1024).optional(),
  }), MAX_ACCEPTANCE).optional(),
  checks: boundedArray(z.strictObject({
    id: z.string().max(128).optional(),
    argv: boundedArray(z.string().max(MAX_ARG), 64).optional(),
    timeoutMs: z.int().nonnegative().max(600_000).optional(),
  }), MAX_CHECKS).optional(),
  review: z.strictObject({
    path: z.string().max(64).optional(),
    required: z.boolean().optional(),
  }).optional(),
  policy: z.strictObject({
    mode: z.string().max(64).optional(),
    delivery: z.string().max(64).optional(),
  }).optional(),
  limits: z.strictObject({
    maxAttempts: z.int().nonnegative().max(1_000_000).optional(),
    maxIterations: z.int().nonnegative().max(1_000_000).optional(),
    maxToolCalls: z.int().nonnegative().max(10_000_000).optional(),
    maxDurationMs: z.int().nonnegative().max(1_000_000_000).optional(),
    maxCostMicros: z.int().nonnegative().max(1_000_000_000_000_000).optional(),
  }).optional(),
  model: z.strictObject({
    provider: z.string().max(128).optional(),
    model: z.string().max(128).optional(),
  }).optional(),
});
export type LoopPlainSource = z.infer<typeof loopPlainSourceSchema>;

export const loopYamlSourceSchema = z.strictObject({
  kind: z.literal("yaml"),
  content: z.string().max(MAX_CONTRACT_BYTES)
    .refine((value) => Buffer.byteLength(value, "utf8") <= MAX_CONTRACT_BYTES),
});
export type LoopYamlSource = z.infer<typeof loopYamlSourceSchema>;

export const loopGoalSourceSchema = z.discriminatedUnion("kind", [
  loopPlainSourceSchema, loopYamlSourceSchema,
]);
export type LoopGoalSource = z.infer<typeof loopGoalSourceSchema>;

export const loopReviewViewSchema = z.strictObject({
  path: z.literal("independent"),
  required: z.literal(true),
});
export const loopPolicyViewSchema = z.strictObject({
  mode: z.literal("goal"),
  delivery: z.literal("local"),
});
export const loopLimitsViewSchema = z.strictObject({
  maxAttempts: z.int().min(1).max(1_000),
  maxIterations: z.int().min(1).max(10_000),
  maxToolCalls: z.int().min(1).max(1_000_000),
  maxDurationMs: z.int().min(1).max(86_400_000),
  maxCostMicros: z.int().min(1).max(1_000_000_000_000),
});
export const loopContractViewSchema = z.strictObject({
  revision: z.int().min(1).max(1_000_000),
  source: z.enum(["plain", "yaml"]),
  goal: z.string().min(1).max(MAX_GOAL).refine((value) => !TEXT_CONTROL.test(value)),
  acceptance: boundedArray(z.strictObject({
    id: acceptanceIdSchema,
    statement: boundedText(1024),
  }), MAX_ACCEPTANCE).refine((items) =>
    items.length > 0 && new Set(items.map((item) => item.id)).size === items.length, {
    message: "Acceptance criteria must be non-empty with unique IDs",
  }),
  requiredAcceptanceIds: boundedArray(acceptanceIdSchema, MAX_ACCEPTANCE).refine((ids) =>
    ids.length > 0 && new Set(ids).size === ids.length, {
    message: "Required acceptance IDs must be non-empty and unique",
  }),
  checks: boundedArray(z.strictObject({
    id: identifierSchema,
    argv: boundedArray(boundedText(MAX_ARG, CONTROL), 64).refine((argv) => argv.length > 0),
    timeoutMs: z.int().min(1).max(600_000),
  }), MAX_CHECKS).refine((items) =>
    items.length > 0 && new Set(items.map((item) => item.id)).size === items.length, {
    message: "Checks must be non-empty with unique IDs",
  }),
  review: loopReviewViewSchema,
  policy: loopPolicyViewSchema,
  limits: loopLimitsViewSchema,
  model: z.strictObject({
    provider: modelTokenSchema,
    model: modelTokenSchema,
  }),
  project: z.strictObject({
    projectId: identifierSchema,
    root: absolutePathSchema,
  }),
  baseSha: objectIdSchema,
  excludedDirtyPaths: boundedArray(relativePathSchema, MAX_DIRTY_PATHS)
    .refine((paths) => paths.every((path, index) => index === 0 || paths[index - 1] < path)),
  contentDigest: digestSchema,
}).refine((contract) => {
  const required = contract.acceptance.map((item) => item.id);
  return required.length === contract.requiredAcceptanceIds.length &&
    required.every((id, index) => id === contract.requiredAcceptanceIds[index]);
}, { message: "Required acceptance IDs must match acceptance criteria" });
export type LoopContractView = z.infer<typeof loopContractViewSchema>;

export const loopPreviewParamsSchema = z.strictObject({
  projectPath: absolutePathSchema,
  source: loopGoalSourceSchema,
});
export type LoopPreviewParams = z.infer<typeof loopPreviewParamsSchema>;

export const loopPreviewResultSchema = z.strictObject({
  contentDigest: digestSchema,
  configDigest: digestSchema.optional(),
  confirmationRequired: z.literal(true),
  executionStarted: z.literal(false),
  contract: loopContractViewSchema,
}).refine((preview) => preview.contentDigest === preview.contract.contentDigest, {
  message: "Preview digest must match contract digest",
});
export type LoopPreviewResult = z.infer<typeof loopPreviewResultSchema>;

export const loopStartParamsSchema = z.strictObject({
  projectPath: absolutePathSchema,
  source: loopGoalSourceSchema,
  confirmedDigest: digestSchema,
  configDigest: digestSchema.optional(),
  confirm: z.literal(true),
});
export type LoopStartParams = z.infer<typeof loopStartParamsSchema>;

export const loopStartResultSchema = z.strictObject({
  loopId: identifierSchema,
  runId: identifierSchema,
  revision: z.int().positive(),
  contentDigest: digestSchema,
  desired: loopDesiredStateSchema,
  observed: loopObservedStateSchema,
});
export type LoopStartResult = z.infer<typeof loopStartResultSchema>;

export const loopSummarySchema = z.strictObject({
  loopId: identifierSchema,
  projectId: identifierSchema,
  projectRoot: absolutePathSchema,
  goal: boundedText(MAX_GOAL),
  revision: cursorSchema,
  contractRevision: z.int().min(1).max(1_000_000),
  contentDigest: digestSchema,
  desired: loopDesiredStateSchema,
  observed: loopObservedStateSchema,
  lastSequence: cursorSchema,
});
export type LoopSummary = z.infer<typeof loopSummarySchema>;

export const loopListParamsSchema = z.strictObject({
  projectId: identifierSchema.optional(),
  limit: z.int().min(1).max(MAX_LOOP_LIST).default(50),
});
export type LoopListParams = z.infer<typeof loopListParamsSchema>;
export const loopListResultSchema = z.strictObject({
  loops: boundedArray(loopSummarySchema, MAX_LOOP_LIST),
  lastSequence: cursorSchema,
  truncated: z.boolean().optional(),
});
export type LoopListResult = z.infer<typeof loopListResultSchema>;

export const loopInspectParamsSchema = z.strictObject({ loopId: identifierSchema });
export type LoopInspectParams = z.infer<typeof loopInspectParamsSchema>;
export const loopUsageSchema = z.strictObject({
  attempts: z.int().nonnegative(),
  iterations: z.int().nonnegative(),
  toolCalls: z.int().nonnegative(),
  durationMs: z.int().nonnegative(),
  costMicros: z.int().nonnegative(),
});
export type LoopUsage = z.infer<typeof loopUsageSchema>;
export const loopEvidenceSummarySchema = z.strictObject({
  id: identifierSchema,
  contractRevision: z.int().min(1).max(1_000_000),
  contentDigest: digestSchema,
  subjectDigest: objectIdSchema,
  current: z.boolean(),
  complete: z.boolean(),
  decision: z.enum(["passed", "failed", "pending"]),
});
export type LoopEvidenceSummary = z.infer<typeof loopEvidenceSummarySchema>;
export const loopInspectWorkspaceSchema = z.strictObject({
  workspaceId: identifierSchema,
  branchRef: z.string().min(1).max(256).refine((value) =>
    /^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/.test(value)),
  status: z.enum(["pending", "ready", "blocked"]),
});
export type LoopInspectWorkspace = z.infer<typeof loopInspectWorkspaceSchema>;
export const loopInspectCommitSchema = z.strictObject({
  operationId: identifierSchema,
  status: z.enum(["pending", "committed", "unchanged", "blocked", "uncertain"]),
  branchRef: z.string().min(1).max(256),
  commitSha: objectIdSchema.optional(),
  changed: z.boolean().optional(),
});
export type LoopInspectCommit = z.infer<typeof loopInspectCommitSchema>;
export const loopInspectResultSchema = z.strictObject({
  loopId: identifierSchema,
  project: z.strictObject({
    projectId: identifierSchema,
    root: absolutePathSchema,
  }),
  contract: loopContractViewSchema,
  revision: cursorSchema,
  desired: loopDesiredStateSchema,
  observed: loopObservedStateSchema,
  usage: loopUsageSchema,
  latestEvidence: loopEvidenceSummarySchema.nullable(),
  pendingEffects: boundedArray(identifierSchema, 64),
  stop: z.strictObject({
    emergency: z.boolean(),
    reason: z.string().min(1).max(1024).optional(),
  }).nullable(),
  blockedReason: z.string().min(1).max(1024).nullable(),
  lastSequence: cursorSchema,
  workspace: loopInspectWorkspaceSchema.nullable().optional(),
  commit: loopInspectCommitSchema.nullable().optional(),
  pendingEffectsTruncated: z.boolean().optional(),
});
export type LoopInspectResult = z.infer<typeof loopInspectResultSchema>;

export const loopLogEntrySchema = z.strictObject({
  sequence: z.int().positive(),
  type: identifierSchema,
  timestamp: z.iso.datetime(),
  correlationId: identifierSchema,
  causationId: identifierSchema.optional(),
  summary: boundedText(512, CONTROL),
});
export type LoopLogEntry = z.infer<typeof loopLogEntrySchema>;
export const loopLogsParamsSchema = z.strictObject({
  loopId: identifierSchema,
  cursor: cursorSchema.optional(),
  limit: z.int().min(1).max(MAX_LOOP_LOGS).default(50),
});
export type LoopLogsParams = z.infer<typeof loopLogsParamsSchema>;
export const loopLogsResultSchema = z.strictObject({
  entries: boundedArray(loopLogEntrySchema, MAX_LOOP_LOGS),
  nextCursor: cursorSchema,
  lastSequence: cursorSchema,
});
export type LoopLogsResult = z.infer<typeof loopLogsResultSchema>;

export const loopPauseParamsSchema = z.strictObject({
  loopId: identifierSchema,
  expectedRevision: cursorSchema,
});
export type LoopPauseParams = z.infer<typeof loopPauseParamsSchema>;
export const loopResumeParamsSchema = z.strictObject({
  loopId: identifierSchema,
  expectedRevision: cursorSchema,
});
export type LoopResumeParams = z.infer<typeof loopResumeParamsSchema>;
export const loopStopParamsSchema = z.strictObject({
  loopId: identifierSchema,
  expectedRevision: cursorSchema,
  emergency: z.boolean().default(false),
});
export type LoopStopParams = z.infer<typeof loopStopParamsSchema>;

export const loopPauseResultSchema = z.strictObject({
  loopId: identifierSchema,
  revision: z.int().positive(),
  desired: z.literal("paused"),
  observed: z.enum(["pausing", "paused"]),
});
export type LoopPauseResult = z.infer<typeof loopPauseResultSchema>;
export const loopResumeResultSchema = z.strictObject({
  loopId: identifierSchema,
  revision: z.int().positive(),
  desired: z.literal("running"),
  observed: z.enum(["active", "waiting"]),
});
export type LoopResumeResult = z.infer<typeof loopResumeResultSchema>;
export const loopStopResultSchema = z.strictObject({
  loopId: identifierSchema,
  revision: z.int().positive(),
  desired: z.literal("stopped"),
  observed: z.enum(["stopping", "stopped"]),
  emergency: z.boolean(),
});
export type LoopStopResult = z.infer<typeof loopStopResultSchema>;

export const loopFailureReasonSchema = z.enum([
  "INVALID_CONTRACT", "INVALID_REVISION", "MISSING_GOAL", "INVALID_GOAL",
  "MISSING_ACCEPTANCE", "INVALID_ACCEPTANCE", "MISSING_CHECKS", "INVALID_CHECKS",
  "MISSING_REVIEW", "UNSUPPORTED_REVIEW", "MISSING_POLICY", "UNSUPPORTED_POLICY",
  "MISSING_MODEL", "INVALID_MODEL", "INVALID_CAPS", "ZERO_ATTEMPTS",
  "UNRESOLVED_SCOPE", "INVALID_BASE_SHA", "INVALID_EXCLUSIONS",
  "UNAUTHORIZED_CONTRACT_CHANGE", "INVALID_CONTRACT_CHANGE", "REVISION_CONFLICT",
  "INVALID_YAML", "CONTRACT_TOO_LARGE", "CONFIRMATION_REQUIRED",
  "STALE_CONFIRMATION", "INVALID_EVENT", "UNAUTHORIZED_ACTOR", "INVALID_TRANSITION",
  "ALREADY_CONFIRMED", "NOT_ACTIVE", "STOP_OVERRIDES_PAUSE",
  "STOP_OVERRIDES_COMPLETION", "STOP_OVERRIDES_WAKEUP", "PAUSE_OVERRIDES_WAKEUP",
  "PAUSE_REQUESTED", "RESUME_AFTER_STOP", "ALREADY_PAUSED", "ALREADY_RUNNING",
  "ALREADY_STOPPED", "ALREADY_COMPLETED", "BLOCKED", "DUPLICATE_COMPLETION",
  "MISSING_EVIDENCE", "INVALID_EVIDENCE", "UNTRUSTED_EVIDENCE", "MISSING_CANDIDATE",
  "CONTRACT_REVISION_MISMATCH", "STALE_EVIDENCE", "INCOMPLETE_EVIDENCE",
  "EMPTY_EVIDENCE", "MISSING_CHECK_EVIDENCE", "FAILED_CHECK",
  "MISSING_ACCEPTANCE_EVIDENCE", "UNMET_ACCEPTANCE", "NON_INDEPENDENT_REVIEW",
  "INCOMPLETE_REVIEW", "REVIEW_REJECTED", "LOOP_NOT_FOUND", "MUTATION_CONFLICT",
  "INTERNAL_ERROR", "SECRET_DETECTED",
]);
export type LoopFailureReason = z.infer<typeof loopFailureReasonSchema>;

export const loopErrorSchema = z.strictObject({
  code: z.enum([
    "INVALID_INPUT", "NOT_FOUND", "CONFLICT", "BLOCKED",
    "UNAVAILABLE", "INCOMPATIBLE", "INTERNAL",
  ]),
  reason: loopFailureReasonSchema,
  message: z.string().min(1).max(1024),
  retryable: z.boolean(),
  expectedRevision: cursorSchema.optional(),
  currentRevision: cursorSchema.optional(),
}).refine((error) => error.reason !== "REVISION_CONFLICT" ||
  (error.expectedRevision !== undefined && error.currentRevision !== undefined), {
  message: "Revision conflicts require expected and current revisions",
});
export type LoopError = z.infer<typeof loopErrorSchema>;

export const loopRevisionConflictSchema = z.strictObject({
  code: z.literal("CONFLICT"),
  reason: z.literal("REVISION_CONFLICT"),
  message: z.string().min(1).max(1024),
  retryable: z.literal(false),
  expectedRevision: cursorSchema,
  currentRevision: cursorSchema,
});
export type LoopRevisionConflict = z.infer<typeof loopRevisionConflictSchema>;

const commandBase = {
  v: protocolVersionSchema,
  id: identifierSchema,
  kind: z.literal("command"),
} as const;
const mutationBase = { ...commandBase, key: mutationKeySchema } as const;

export const loopCommandSchema = z.discriminatedUnion("method", [
  z.strictObject({
    ...commandBase, method: z.literal("loop.preview"), params: loopPreviewParamsSchema,
  }),
  z.strictObject({
    ...mutationBase, method: z.literal("loop.start"), params: loopStartParamsSchema,
  }),
  z.strictObject({
    ...commandBase, method: z.literal("loop.list"), params: loopListParamsSchema,
  }),
  z.strictObject({
    ...commandBase, method: z.literal("loop.inspect"), params: loopInspectParamsSchema,
  }),
  z.strictObject({
    ...commandBase, method: z.literal("loop.logs"), params: loopLogsParamsSchema,
  }),
  z.strictObject({
    ...mutationBase, method: z.literal("loop.pause"), params: loopPauseParamsSchema,
  }),
  z.strictObject({
    ...mutationBase, method: z.literal("loop.resume"), params: loopResumeParamsSchema,
  }),
  z.strictObject({
    ...mutationBase, method: z.literal("loop.stop"), params: loopStopParamsSchema,
  }),
]);
export type LoopCommand = z.infer<typeof loopCommandSchema>;

const resultBase = {
  v: protocolVersionSchema,
  id: identifierSchema,
  kind: z.literal("result"),
} as const;

export const loopResultSchema = z.discriminatedUnion("method", [
  z.strictObject({
    ...resultBase, method: z.literal("loop.preview"), result: loopPreviewResultSchema,
  }),
  z.strictObject({
    ...resultBase, method: z.literal("loop.start"), result: loopStartResultSchema,
  }),
  z.strictObject({
    ...resultBase, method: z.literal("loop.list"), result: loopListResultSchema,
  }),
  z.strictObject({
    ...resultBase, method: z.literal("loop.inspect"), result: loopInspectResultSchema,
  }),
  z.strictObject({
    ...resultBase, method: z.literal("loop.logs"), result: loopLogsResultSchema,
  }),
  z.strictObject({
    ...resultBase, method: z.literal("loop.pause"), result: loopPauseResultSchema,
  }),
  z.strictObject({
    ...resultBase, method: z.literal("loop.resume"), result: loopResumeResultSchema,
  }),
  z.strictObject({
    ...resultBase, method: z.literal("loop.stop"), result: loopStopResultSchema,
  }),
]);
export type LoopResult = z.infer<typeof loopResultSchema>;

function invalidLoopEnvelope(value: unknown, label: string): never {
  const meta = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const requestId = identifierSchema.safeParse(meta.id).data;
  if ("v" in meta && typeof meta.v === "number" && meta.v !== PROTOCOL_VERSION) {
    throw new ProtocolError("INCOMPATIBLE", "Unsupported protocol major", requestId);
  }
  throw new ProtocolError("INVALID_INPUT", label, requestId);
}

/** Validates loop commands separately from the active M0 frame unions. */
export function validateLoopCommand(value: unknown): LoopCommand {
  const parsed = loopCommandSchema.safeParse(value);
  if (!parsed.success) invalidLoopEnvelope(value, "Invalid loop command");
  return parsed.data;
}

/** Validates loop results separately from the active M0 frame unions. */
export function validateLoopResult(value: unknown): LoopResult {
  const parsed = loopResultSchema.safeParse(value);
  if (!parsed.success) invalidLoopEnvelope(value, "Invalid loop result");
  return parsed.data;
}

export type ActiveClientFrame = ClientFrame | LoopCommand;
export type ActiveServerFrame = ServerFrame | LoopResult;
export type ActiveFrameFor<D extends Direction> = D extends "client"
  ? ActiveClientFrame
  : ActiveServerFrame;

function isLoopMethod(value: unknown): value is LoopMethod {
  return typeof value === "string" && (LOOP_METHODS as readonly string[]).includes(value);
}

/** Validates legacy v1 frames and active loop command/result frames together. */
export function validateActiveFrame<D extends Direction>(
  value: unknown,
  direction: D,
): ActiveFrameFor<D> {
  if (
    direction === "client" || direction === "server"
  ) {
    const method = typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as { method?: unknown }).method
      : undefined;
    if (isLoopMethod(method)) {
      const loopFrame = direction === "client"
        ? validateLoopCommand(value)
        : validateLoopResult(value);
      return loopFrame as ActiveFrameFor<D>;
    }
  }
  return validateFrame(value, direction) as ActiveFrameFor<D>;
}

function checkActiveLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_FRAME_BYTES) {
    throw new ProtocolError("INVALID_INPUT", "Invalid frame limit");
  }
}

/** Encodes one bounded active frame (legacy v1 or loop) with newline framing. */
export function encodeActiveFrame<D extends Direction>(
  frame: ActiveFrameFor<D>,
  direction: D,
  maxBytes = MAX_FRAME_BYTES,
): Buffer {
  checkActiveLimit(maxBytes);
  const json = JSON.stringify(validateActiveFrame(frame, direction));
  if (Buffer.byteLength(json, "utf8") > maxBytes) {
    throw new ProtocolError("INVALID_INPUT", "Frame too large");
  }
  return Buffer.from(json + "\n");
}

const activeDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Decodes one complete bounded active frame. */
export function decodeActiveFrame<D extends Direction>(
  bytes: Uint8Array,
  direction: D,
  maxBytes = MAX_FRAME_BYTES,
): ActiveFrameFor<D> {
  checkActiveLimit(maxBytes);
  if (bytes.length - 1 > maxBytes) {
    throw new ProtocolError("INVALID_INPUT", "Frame too large");
  }
  const cr = bytes.indexOf(13);
  if (
    bytes.indexOf(10) !== bytes.length - 1 || !bytes.length ||
    (cr !== -1 && cr !== bytes.length - 2)
  ) {
    throw new ProtocolError("INVALID_INPUT", "Expected one complete frame");
  }
  let value: unknown;
  try {
    value = JSON.parse(activeDecoder.decode(bytes));
  } catch {
    throw new ProtocolError("INVALID_INPUT", "Invalid UTF-8 or JSON");
  }
  return validateActiveFrame(value, direction);
}

/** Bounded incremental reader for active frames, retaining M0 size limits. */
export class ActiveFrameReader<D extends Direction> {
  private buffer = Buffer.alloc(0);
  private length = 0;
  private closed = false;

  constructor(private readonly direction: D, private readonly maxBytes = MAX_FRAME_BYTES) {
    checkActiveLimit(maxBytes);
  }

  private append(part: Uint8Array): void {
    const needed = this.length + part.length;
    if (needed > this.buffer.length) {
      const capacity = Math.max(needed, 256, this.buffer.length * 2);
      const next = Buffer.alloc(Math.min(capacity, this.maxBytes + 1));
      this.buffer.copy(next, 0, 0, this.length);
      this.buffer = next;
    }
    this.buffer.set(part, this.length);
    this.length = needed;
  }

  push(chunk: Uint8Array): ActiveFrameFor<D>[] {
    if (this.closed) throw new ProtocolError("INVALID_INPUT", "Frame reader closed");
    const frames: ActiveFrameFor<D>[] = [];
    try {
      let start = 0;
      while (start < chunk.length) {
        const lf = chunk.indexOf(10, start);
        const end = lf === -1 ? chunk.length : lf;
        if (this.length + end - start > this.maxBytes) {
          throw new ProtocolError("INVALID_INPUT", "Frame too large");
        }
        if (lf === -1) {
          this.append(chunk.subarray(start));
          break;
        }
        let line = chunk.subarray(start, lf + 1);
        if (this.length) {
          this.append(line);
          line = this.buffer.subarray(0, this.length);
        }
        frames.push(decodeActiveFrame(line, this.direction, this.maxBytes));
        this.length = 0;
        start = lf + 1;
      }
      return frames;
    } catch (error) {
      this.closed = true;
      throw error;
    }
  }

  finish(): void {
    this.closed = true;
    if (this.length) throw new ProtocolError("INVALID_INPUT", "Truncated frame");
  }
}
