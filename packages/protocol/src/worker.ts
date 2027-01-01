import { z } from "zod";
import { ProtocolError } from "./errors.js";
import { MAX_FRAME_BYTES } from "./frames.js";
import {
  identifierSchema, PROTOCOL_VERSION, protocolVersionSchema,
} from "./messages.js";
import {
  workerExecutionBindingSchema, type WorkerExecutionBinding,
} from "./worker-binding.js";

export const WORKER_PROTOCOL_VERSION = 1 as const;
export const MAX_WORKER_MESSAGE_BYTES = MAX_FRAME_BYTES;
export const DEFAULT_WORKER_HEARTBEAT_INTERVAL_MS = 1_000;
export const MIN_WORKER_HEARTBEAT_INTERVAL_MS = 10;
export const MAX_WORKER_HEARTBEAT_INTERVAL_MS = 60_000;
export const MAX_WORKER_OBSERVATIONS = 512;
export const MAX_WORKER_HANDOFFS = 32;
export const MAX_WORKER_USAGE_REPORTS = 128;
export const MAX_WORKER_TEXT_BYTES = 4096;
export const MAX_WORKER_ITEM_BYTES = 1024;
export const MAX_WORKER_ITEMS = 32;
export const MAX_WORKER_HANDOFF_BYTES = 16 * 1024;

const MAX_LIMIT_ITERATIONS = 10_000;
const MAX_LIMIT_TOOL_CALLS = 1_000_000;
const MAX_LIMIT_DURATION_MS = 86_400_000;
const MAX_LIMIT_COST_MICROS = 1_000_000_000_000;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const MODEL_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

// Worker payloads are data, never executable control. Reject obvious
// credentials and private-key material before they can cross the boundary.
const SENSITIVE_TEXT = new RegExp([
  String.raw`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`,
  String.raw`\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b`,
  String.raw`\b(?:authorization|password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|credentials)\b\s*[:=]\s*["']?[^\s"',;]+`,
  String.raw`\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}`,
  String.raw`[a-zA-Z][a-zA-Z0-9+.-]*://[^\s/@:]+:[^\s/@]+@`,
].join("|"), "i");

function boundedArray<T extends z.ZodType>(item: T, max: number) {
  return z.custom<unknown[]>((value) => Array.isArray(value) && value.length <= max)
    .pipe(z.array(item));
}

function safeText(maxBytes: number) {
  return z.string().min(1).max(maxBytes).refine((value) =>
    Buffer.byteLength(value, "utf8") <= maxBytes &&
    !CONTROL.test(value) && !SENSITIVE_TEXT.test(value));
}

const workerIdSchema = identifierSchema;
const assignmentIdSchema = identifierSchema;
const attemptIdSchema = identifierSchema;
const epochSchema = z.int().min(1);
const sequenceSchema = z.int().min(1);
const adapterNameSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);

const absolutePathSchema = z.string().min(2).max(4096).refine((value) => {
  if (CONTROL.test(value) || value.includes("\\") || value.endsWith("/")) return false;
  if (!value.startsWith("/") && !/^[A-Za-z]:\//.test(value)) return false;
  const segments = value.startsWith("/") ? value.split("/").slice(1) : value.slice(3).split("/");
  return segments.length > 0 && segments.every((segment) =>
    segment.length > 0 && segment !== "." && segment !== "..");
});

export const workerRoleSchema = z.enum(["worker", "reviewer"]);
export type WorkerRole = z.infer<typeof workerRoleSchema>;

export const workerLimitsSchema = z.strictObject({
  maxIterations: z.int().min(1).max(MAX_LIMIT_ITERATIONS),
  maxToolCalls: z.int().min(0).max(MAX_LIMIT_TOOL_CALLS),
  maxDurationMs: z.int().min(1).max(MAX_LIMIT_DURATION_MS),
  maxCostMicros: z.int().min(0).max(MAX_LIMIT_COST_MICROS),
});
export type WorkerLimits = z.infer<typeof workerLimitsSchema>;

export const workerModelSchema = z.strictObject({
  provider: z.string().regex(MODEL_TOKEN),
  model: z.string().regex(MODEL_TOKEN),
});
export type WorkerModel = z.infer<typeof workerModelSchema>;

export const workerHandoffSchema = z.strictObject({
  summary: safeText(MAX_WORKER_TEXT_BYTES).optional(),
  completed: boundedArray(safeText(MAX_WORKER_ITEM_BYTES), MAX_WORKER_ITEMS).optional(),
  remaining: boundedArray(safeText(MAX_WORKER_ITEM_BYTES), MAX_WORKER_ITEMS).optional(),
  decisions: boundedArray(safeText(MAX_WORKER_ITEM_BYTES), MAX_WORKER_ITEMS).optional(),
  failedApproaches: boundedArray(safeText(MAX_WORKER_ITEM_BYTES), MAX_WORKER_ITEMS).optional(),
  relevantFiles: boundedArray(safeText(MAX_WORKER_ITEM_BYTES), MAX_WORKER_ITEMS).optional(),
  artifacts: boundedArray(safeText(MAX_WORKER_ITEM_BYTES), MAX_WORKER_ITEMS).optional(),
  warnings: boundedArray(safeText(MAX_WORKER_ITEM_BYTES), MAX_WORKER_ITEMS).optional(),
}).refine((value) => Object.keys(value).length > 0)
  .refine((value) => Buffer.byteLength(JSON.stringify(value), "utf8") <= MAX_WORKER_HANDOFF_BYTES);
export type WorkerHandoffInput = z.infer<typeof workerHandoffSchema>;

export const workerAcceptanceSchema = z.strictObject({
  id: identifierSchema,
  statement: safeText(1024),
});
export type WorkerAcceptance = z.infer<typeof workerAcceptanceSchema>;

export const workerContextSchema = z.strictObject({
  goal: safeText(MAX_WORKER_TEXT_BYTES),
  instructions: boundedArray(safeText(2048), MAX_WORKER_ITEMS),
  acceptance: boundedArray(workerAcceptanceSchema, 64),
  handoff: workerHandoffSchema.nullable(),
});
export type WorkerContext = z.infer<typeof workerContextSchema>;

export const workerAssignmentSchema = z.strictObject({
  assignmentId: assignmentIdSchema,
  loopId: identifierSchema,
  runId: identifierSchema,
  taskId: identifierSchema,
  attemptId: attemptIdSchema,
  leaseId: identifierSchema,
  reservationId: identifierSchema,
  epoch: epochSchema,
  role: workerRoleSchema,
  cwd: absolutePathSchema,
  model: workerModelSchema,
  limits: workerLimitsSchema,
  context: workerContextSchema,
  binding: workerExecutionBindingSchema.optional(),
}).refine((value) => value.binding === undefined || (
  value.binding.model.provider === value.model.provider &&
  value.binding.model.id === value.model.model
), { message: "Worker assignment model does not match its binding" });
export type WorkerAssignment = z.infer<typeof workerAssignmentSchema>;

export const MAX_WORKER_ASSIGNMENT_BYTES = 64 * 1024;

export function validateWorkerAssignment(value: unknown): WorkerAssignment {
  const parsed = workerAssignmentSchema.safeParse(value);
  if (!parsed.success) {
    throw new ProtocolError("INVALID_INPUT", "Invalid worker assignment");
  }
  if (Buffer.byteLength(JSON.stringify(parsed.data), "utf8") > MAX_WORKER_ASSIGNMENT_BYTES) {
    throw new ProtocolError("INVALID_INPUT", "Worker assignment is too large");
  }
  return parsed.data;
}

export const workerObservationSchema = z.strictObject({
  type: z.enum(["progress", "tool", "message", "error"]),
  summary: safeText(MAX_WORKER_TEXT_BYTES),
  tool: z.string().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/).optional(),
  iteration: z.int().min(1).optional(),
  toolCalls: z.int().min(0).optional(),
});
export type WorkerObservation = z.infer<typeof workerObservationSchema>;

export const workerUsageAmountsSchema = z.strictObject({
  iterations: z.int().min(0),
  toolCalls: z.int().min(0),
  durationMs: z.int().min(0),
  costMicros: z.int().min(0),
});
export type WorkerUsageAmounts = z.infer<typeof workerUsageAmountsSchema>;

export const workerUsageReportSchema = z.strictObject({
  providerAttemptId: identifierSchema,
  usage: workerUsageAmountsSchema.nullable(),
  certainty: z.enum(["exact", "estimated", "uncertain"]),
  final: z.boolean(),
  decision: z.literal("release").optional(),
}).refine((report) => report.certainty === "uncertain"
  ? report.usage === null
  : report.usage !== null);
export type WorkerUsageReport = z.infer<typeof workerUsageReportSchema>;

export const workerAbortReasonSchema = z.enum([
  "user", "deadline", "heartbeat_timeout", "daemon_shutdown", "protocol_error", "emergency_stop",
]);
export type WorkerAbortReason = z.infer<typeof workerAbortReasonSchema>;

export const workerSettledClaimSchema = z.enum(["completed", "failed", "aborted"]);
export type WorkerSettledClaim = z.infer<typeof workerSettledClaimSchema>;

const base = {
  v: protocolVersionSchema,
  workerId: workerIdSchema,
} as const;
const boundBase = {
  ...base,
  assignmentId: assignmentIdSchema,
  attemptId: attemptIdSchema,
  epoch: epochSchema,
} as const;

const readyMessage = z.strictObject({
  ...base,
  kind: z.literal("ready"),
  sequence: sequenceSchema,
  adapter: adapterNameSchema,
});
const heartbeatMessage = z.strictObject({
  ...boundBase,
  kind: z.literal("heartbeat"),
  sequence: sequenceSchema,
});
const observationMessage = z.strictObject({
  ...boundBase,
  kind: z.literal("observation"),
  sequence: sequenceSchema,
  observation: workerObservationSchema,
});
const usageMessage = z.strictObject({
  ...boundBase,
  kind: z.literal("usage"),
  sequence: sequenceSchema,
  providerAttemptId: identifierSchema,
  usage: workerUsageAmountsSchema.nullable(),
  certainty: z.enum(["exact", "estimated", "uncertain"]),
  final: z.boolean(),
  decision: z.literal("release").optional(),
}).refine((message) => message.certainty === "uncertain"
  ? message.usage === null
  : message.usage !== null);
const handoffMessage = z.strictObject({
  ...boundBase,
  kind: z.literal("handoff"),
  sequence: sequenceSchema,
  handoff: workerHandoffSchema,
  pendingEffects: boundedArray(identifierSchema, 64)
    .refine((items) => new Set(items).size === items.length).optional(),
});
const settledMessage = z.strictObject({
  ...boundBase,
  kind: z.literal("settled"),
  sequence: sequenceSchema,
  claim: workerSettledClaimSchema,
});
const assignMessage = z.strictObject({
  ...base,
  kind: z.literal("assign"),
  sequence: sequenceSchema,
  heartbeatIntervalMs: z.int()
    .min(MIN_WORKER_HEARTBEAT_INTERVAL_MS)
    .max(MAX_WORKER_HEARTBEAT_INTERVAL_MS),
  assignment: workerAssignmentSchema,
});
const abortMessage = z.strictObject({
  ...boundBase,
  kind: z.literal("abort"),
  sequence: sequenceSchema,
  reason: workerAbortReasonSchema,
});

const workerToParent = z.discriminatedUnion("kind", [
  readyMessage,
  heartbeatMessage,
  observationMessage,
  usageMessage,
  handoffMessage,
  settledMessage,
]);
const parentToWorker = z.discriminatedUnion("kind", [
  assignMessage,
  abortMessage,
]);

export type WorkerReadyMessage = z.infer<typeof readyMessage>;
export type WorkerHeartbeatMessage = z.infer<typeof heartbeatMessage>;
export type WorkerObservationMessage = z.infer<typeof observationMessage>;
export type WorkerUsageMessage = z.infer<typeof usageMessage>;
export type WorkerHandoffMessage = z.infer<typeof handoffMessage>;
export type WorkerSettledMessage = z.infer<typeof settledMessage>;
export type WorkerAssignMessage = z.infer<typeof assignMessage>;
export type WorkerAbortMessage = z.infer<typeof abortMessage>;
export type WorkerToParentMessage = z.infer<typeof workerToParent>;
export type ParentToWorkerMessage = z.infer<typeof parentToWorker>;
export type WorkerMessage = WorkerToParentMessage | ParentToWorkerMessage;
/** Sender of a structured child IPC message. */
export type WorkerDirection = "worker" | "daemon";
export type WorkerMessageFor<D extends WorkerDirection> =
  D extends "worker" ? WorkerToParentMessage : ParentToWorkerMessage;

function checkLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_WORKER_MESSAGE_BYTES) {
    throw new ProtocolError("INVALID_INPUT", "Invalid worker message limit");
  }
}

function serializedSize(value: unknown): number {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new ProtocolError("INVALID_INPUT", "Invalid worker message");
  }
  if (json === undefined) {
    throw new ProtocolError("INVALID_INPUT", "Invalid worker message");
  }
  return Buffer.byteLength(json, "utf8");
}

function validateParsed<D extends WorkerDirection>(
  value: unknown,
  direction: D,
  maxBytes: number,
): WorkerMessageFor<D> {
  checkLimit(maxBytes);
  if (serializedSize(value) > maxBytes) {
    throw new ProtocolError("INVALID_INPUT", "Worker message too large");
  }
  const envelope = typeof value === "object" && value !== null
    ? value as Record<string, unknown>
    : undefined;
  const schema = direction === "worker" ? workerToParent : parentToWorker;
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    if (
      envelope !== undefined && "v" in envelope &&
      typeof envelope.v === "number" && envelope.v !== WORKER_PROTOCOL_VERSION
    ) {
      throw new ProtocolError("INCOMPATIBLE", "Unsupported worker protocol major");
    }
    throw new ProtocolError("INVALID_INPUT", "Invalid worker message or direction");
  }
  return parsed.data as WorkerMessageFor<D>;
}

/** Validates one parsed structured worker message against its direction. */
export function validateWorkerMessage<D extends WorkerDirection>(
  value: unknown,
  direction: D,
): WorkerMessageFor<D> {
  return validateParsed(value, direction, MAX_WORKER_MESSAGE_BYTES);
}

/** Serializes a validated worker message as a bounded UTF-8 JSON string. */
export function encodeWorkerMessage<D extends WorkerDirection>(
  message: WorkerMessageFor<D>,
  direction: D,
  maxBytes = MAX_WORKER_MESSAGE_BYTES,
): string {
  checkLimit(maxBytes);
  const validated = validateParsed(message, direction, MAX_WORKER_MESSAGE_BYTES);
  const json = JSON.stringify(validated);
  if (Buffer.byteLength(json, "utf8") > maxBytes) {
    throw new ProtocolError("INVALID_INPUT", "Worker message too large");
  }
  return json;
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Decodes one bounded UTF-8 JSON IPC value and validates its direction. */
export function decodeWorkerMessage<D extends WorkerDirection>(
  raw: string | Uint8Array,
  direction: D,
  maxBytes = MAX_WORKER_MESSAGE_BYTES,
): WorkerMessageFor<D> {
  checkLimit(maxBytes);
  let json: string;
  if (typeof raw === "string") {
    if (raw.length > maxBytes * 3 + 3) {
      throw new ProtocolError("INVALID_INPUT", "Worker message too large");
    }
    json = raw;
  } else if (raw instanceof Uint8Array) {
    if (raw.length > maxBytes) {
      throw new ProtocolError("INVALID_INPUT", "Worker message too large");
    }
    try {
      json = decoder.decode(raw);
    } catch {
      throw new ProtocolError("INVALID_INPUT", "Worker message is not valid UTF-8");
    }
  } else {
    throw new ProtocolError("INVALID_INPUT", "Invalid worker message");
  }
  if (Buffer.byteLength(json, "utf8") > maxBytes) {
    throw new ProtocolError("INVALID_INPUT", "Worker message too large");
  }
  let value: unknown;
  try {
    value = JSON.parse(json) as unknown;
  } catch {
    throw new ProtocolError("INVALID_INPUT", "Invalid worker message JSON");
  }
  return validateParsed(value, direction, maxBytes);
}

export interface WorkerMessageAcceptance<D extends WorkerDirection> {
  readonly message: WorkerMessageFor<D>;
  readonly duplicate: boolean;
}

export interface WorkerMessageGateOptions {
  /** Expected sender of messages passed to this gate. */
  readonly sender: WorkerDirection;
  readonly workerId: string;
}

export interface WorkerBinding {
  readonly assignmentId: string;
  readonly attemptId: string;
  readonly epoch: number;
}

/**
 * Enforces sender direction, worker identity, assignment/epoch binding,
 * contiguous per-sender sequence numbers and bounded duplicate replay.
 */
export class WorkerMessageGate<D extends WorkerDirection> {
  private readonly sender: D;
  private readonly workerId: string;
  private readonly seen = new Map<number, string>();
  private lastSequence = 0;
  private binding: WorkerBinding | undefined;
  private assigned = false;
  private ready = false;
  private aborted = false;

  constructor(options: WorkerMessageGateOptions & { readonly sender: D }) {
    if (
      typeof options !== "object" || options === null || Array.isArray(options) ||
      Object.keys(options).some((key) => key !== "sender" && key !== "workerId") ||
      (options.sender !== "worker" && options.sender !== "daemon") ||
      !identifierSchema.safeParse(options.workerId).success
    ) {
      throw new TypeError("Invalid worker message gate options");
    }
    this.sender = options.sender;
    this.workerId = options.workerId;
  }

  get currentBinding(): WorkerBinding | undefined {
    return this.binding;
  }

  get hasAssignment(): boolean {
    return this.assigned;
  }

  get isAborted(): boolean {
    return this.aborted;
  }

  /** Binds the expected assignment before accepting bound worker messages. */
  bindAssignment(assignment: WorkerAssignment): void {
    const validated = validateWorkerAssignment(assignment);
    if (this.sender !== "worker") {
      throw new TypeError("Only a worker-message gate can bind an assignment");
    }
    if (this.binding !== undefined) {
      if (
        this.binding.assignmentId === validated.assignmentId &&
        this.binding.attemptId === validated.attemptId &&
        this.binding.epoch === validated.epoch
      ) {
        return;
      }
      throw new ProtocolError("INVALID_INPUT", "Conflicting worker assignment binding");
    }
    this.binding = {
      assignmentId: validated.assignmentId,
      attemptId: validated.attemptId,
      epoch: validated.epoch,
    };
    this.assigned = true;
  }

  push(raw: unknown): WorkerMessageAcceptance<D> {
    const message = this.decode(raw);
    const serialized = JSON.stringify(message) as string;
    if (message.sequence <= this.lastSequence) {
      if (this.seen.get(message.sequence) === serialized) {
        return { message, duplicate: true };
      }
      throw new ProtocolError("INVALID_INPUT", "Conflicting worker message sequence");
    }
    if (message.sequence !== this.lastSequence + 1) {
      throw new ProtocolError("INVALID_INPUT", "Unexpected worker message sequence");
    }
    this.seen.set(message.sequence, serialized);
    if (this.seen.size > 512) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.lastSequence = message.sequence;
    if (message.workerId !== this.workerId) {
      throw new ProtocolError("INVALID_INPUT", "Worker identity mismatch");
    }
    if (this.sender === "daemon") {
      this.acceptDaemonMessage(message as WorkerMessageFor<"daemon">);
    } else {
      this.acceptWorkerMessage(message as WorkerMessageFor<"worker">);
    }
    return { message: message as WorkerMessageFor<D>, duplicate: false };
  }

  private decode(raw: unknown): WorkerMessageFor<D> {
    if (typeof raw === "string" || raw instanceof Uint8Array) {
      return decodeWorkerMessage(raw, this.sender);
    }
    return validateParsed(raw, this.sender, MAX_WORKER_MESSAGE_BYTES);
  }

  private acceptDaemonMessage(message: WorkerMessageFor<"daemon">): void {
    if (message.kind === "assign") {
      if (this.assigned) {
        throw new ProtocolError("INVALID_INPUT", "Duplicate worker assignment");
      }
      const assignment = validateWorkerAssignment(message.assignment);
      this.binding = {
        assignmentId: assignment.assignmentId,
        attemptId: assignment.attemptId,
        epoch: assignment.epoch,
      };
      this.assigned = true;
      return;
    }
    if (message.kind === "abort") {
      this.requireBound(message);
      if (this.aborted) {
        throw new ProtocolError("INVALID_INPUT", "Duplicate worker abort");
      }
      this.aborted = true;
    }
  }

  private acceptWorkerMessage(message: WorkerMessageFor<"worker">): void {
    if (message.kind === "ready") {
      if (this.assigned) {
        throw new ProtocolError("INVALID_INPUT", "Worker ready after assignment");
      }
      if (this.ready) {
        throw new ProtocolError("INVALID_INPUT", "Duplicate worker ready");
      }
      this.ready = true;
      return;
    }
    this.requireBound(message);
  }

  private requireBound(
    message: { readonly assignmentId: string; readonly attemptId: string; readonly epoch: number },
  ): void {
    if (this.binding === undefined) {
      throw new ProtocolError("INVALID_INPUT", "Worker message before assignment");
    }
    if (
      message.assignmentId !== this.binding.assignmentId ||
      message.attemptId !== this.binding.attemptId ||
      message.epoch !== this.binding.epoch
    ) {
      throw new ProtocolError("INVALID_INPUT", "Stale worker assignment or epoch");
    }
  }
}

export interface WorkerAdapterIO {
  readonly workerId: string;
  readonly assignment: WorkerAssignment;
  readonly signal: AbortSignal;
  sendObservation(observation: WorkerObservation): void;
  sendUsage(report: WorkerUsageReport): void;
  sendHandoff(handoff: WorkerHandoffInput, pendingEffects?: readonly string[]): void;
}

/** Child-side adapter contract, implemented by the scripted fixture and later Pi SDK. */
export interface WorkerAdapter {
  readonly name: string;
  run(assignment: WorkerAssignment, io: WorkerAdapterIO): Promise<void> | void;
  abort?(reason: WorkerAbortReason): Promise<void> | void;
  dispose?(): Promise<void> | void;
}

export { PROTOCOL_VERSION as WORKER_MESSAGE_PROTOCOL_VERSION };
