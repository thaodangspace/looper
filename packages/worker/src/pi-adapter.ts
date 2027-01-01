import { createHash } from "node:crypto";
import {
  SessionManager,
  SettingsManager,
  createAgentSession,
  createEditToolDefinition,
  createExtensionRuntime,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createSyntheticSourceInfo,
  createWriteToolDefinition,
  type AgentSession,
  type AgentSessionEvent,
  type AgentToolResult,
  type Extension,
  type ModelRuntime,
  type ResourceLoader,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  MAX_WORKER_OBSERVATIONS,
  MAX_WORKER_USAGE_REPORTS,
  validateWorkerAssignment,
  workerExecutionBindingsEqual,
  workerHandoffSchema,
  workerObservationSchema,
  type WorkerAbortReason,
  type WorkerAdapter,
  type WorkerAdapterIO,
  type WorkerAssignment,
  type WorkerBindingModel,
  type WorkerExecutionBinding,
  type WorkerObservation,
  type WorkerUsageReport,
} from "@looper/protocol";
import {
  buildWorkerPrompt,
  buildWorkerSystemPrompt,
  createWorkerModelRuntime,
  estimateWorkerTokens,
  isExplicitlyUnpricedModel,
  toolNamesForRole,
  workerExecutionBindingFor,
  workerHasCredential,
  type LoadedWorkerResources,
  type WorkerToolName,
} from "./resources.js";

export const PI_ADAPTER_NAME = "pi-sdk";
const WORKER_OBSERVATION_BYTES = 4096;
const WORKER_PREVIEW_BYTES = 512;
const WORKER_HANDOFF_SUMMARY_BYTES = 4000;
const MAX_TOOL_NAME_BYTES = 64;
const REDACTED = "[REDACTED]";
const TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/g;
const TEXT_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PRIVATE_KEY_HEADER = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const URL_USERINFO = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/@]+)@/g;
const AUTHORIZATION_HEADER =
  /(\b(?:authorization|proxy-authorization)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]+)/gi;
const JSON_SENSITIVE_VALUE =
  /((?:"|')(?:authorization|password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|credentials)(?:"|')\s*:\s*)(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s,}\]]+)/gi;
const ASSIGNED_SENSITIVE_VALUE =
  /(\b[A-Za-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|credentials)[A-Za-z0-9_.-]*\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"]+)/gi;
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const KNOWN_TOKEN =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
const QUERY_SECRET = /([?&](?:token|access_token|api_key|key|sig|signature|password)=)[^&#\s]+/gi;
const PROTOCOL_SENSITIVE_ASSIGNMENT =
  /\b(?:authorization|password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|credentials)\b\s*[:=]\s*["']?[^\s"',;]+/gi;
const PROTOCOL_AUTH_SCHEME = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const PROTOCOL_PRIVATE_KEY = /-----(?:BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----/g;
const PROTOCOL_KNOWN_TOKEN =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;

interface CostRates {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

type UsageCertainty = "exact" | "estimated" | "uncertain";

interface ReportedUsageAmounts {
  readonly iterations: number;
  readonly toolCalls: number;
  readonly durationMs: number;
  readonly costMicros: number;
}

interface AssistantUsageSnapshot {
  readonly usage: unknown;
  readonly hasContent: boolean;
  readonly stopReason: string;
}

interface RequestBucket {
  readonly id: string;
  readonly kind: "request" | "compaction";
  iterations: number;
  readonly upperCostMicros: number;
  readonly tokensBefore?: number;
  assistant?: AssistantUsageSnapshot;
  httpStatus?: number;
  reported: boolean;
  readonly extraCostMicros?: number;
}

interface ReportedReceipt {
  readonly id: string;
  readonly usage: ReportedUsageAmounts | null;
  readonly certainty: UsageCertainty;
  readonly final: boolean;
}

interface PendingCompaction {
  readonly id: string;
  iterations: number;
  readonly tokensBefore: number;
  extraCostMicros: number;
  readonly baseUpperCostMicros: number;
  readonly perRequestUpperCostMicros: number;
}

class PreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreflightError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redactWorkerPatterns(input: string): string {
  const text = input;
  return text
    .replace(PRIVATE_KEY_BLOCK, "[REDACTED PRIVATE KEY]")
    .replace(PRIVATE_KEY_HEADER, "[REDACTED PRIVATE KEY]")
    .replace(URL_USERINFO, `$1${REDACTED}@`)
    .replace(AUTHORIZATION_HEADER, `$1${REDACTED}`)
    .replace(JSON_SENSITIVE_VALUE, `$1"${REDACTED}"`)
    .replace(ASSIGNED_SENSITIVE_VALUE, `$1${REDACTED}`)
    .replace(AUTH_SCHEME, `$1 ${REDACTED}`)
    .replace(KNOWN_TOKEN, REDACTED)
    .replace(QUERY_SECRET, `$1${REDACTED}`)
    .replace(PROTOCOL_PRIVATE_KEY, REDACTED)
    .replace(PROTOCOL_SENSITIVE_ASSIGNMENT, REDACTED)
    .replace(PROTOCOL_AUTH_SCHEME, REDACTED)
    .replace(PROTOCOL_KNOWN_TOKEN, REDACTED)
    .replace(/\u0000/g, "");
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let used = 0;
  let result = "";
  for (const character of text) {
    const size = Buffer.byteLength(character, "utf8");
    if (used + size > maxBytes) break;
    used += size;
    result += character;
  }
  return result;
}

interface WorkerRedactor {
  redact(input: string): string;
  bounded(input: string, maxBytes: number): string;
  safeObservation(input: unknown, maxBytes: number, fallback: string): string;
}

function createWorkerRedactor(secrets: readonly string[]): WorkerRedactor {
  const variants = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length === 0) continue;
    variants.add(secret);
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    if (jsonEscaped.length > 0 && jsonEscaped !== secret) variants.add(jsonEscaped);
  }
  const ordered = [...variants].sort((a, b) => b.length - a.length);
  const redact = (input: string): string => {
    let text = input;
    for (const secret of ordered) {
      if (text.includes(secret)) text = text.split(secret).join(REDACTED);
    }
    return redactWorkerPatterns(text);
  };
  const bounded = (input: string, maxBytes: number): string => {
    let text = redact(input).replace(TEXT_CONTROL, " ").replace(/\r\n?/g, "\n");
    text = text.replace(/[ \t]+\n/g, "\n").trim();
    if (text.length === 0) return "";
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      const marker = "\n[truncated]";
      const markerBytes = Buffer.byteLength(marker, "utf8");
      if (maxBytes <= markerBytes) return truncateUtf8(marker, maxBytes);
      text = truncateUtf8(text, maxBytes - markerBytes) + marker;
    }
    return text;
  };
  const safeObservation = (
    input: unknown,
    maxBytes: number,
    fallback: string,
  ): string => {
    const raw = typeof input === "string" ? input : "";
    const sanitized = bounded(raw, maxBytes);
    return sanitized.length > 0 ? sanitized : fallback;
  };
  return { redact, bounded, safeObservation };
}

function scrubToolValue(value: unknown, redactor: WorkerRedactor, depth = 0): unknown {
  if (typeof value === "string") return redactor.redact(value);
  if (depth >= 12) return value;
  if (Array.isArray(value)) {
    return value.map((item) => scrubToolValue(item, redactor, depth + 1));
  }
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      result[redactor.redact(key)] = scrubToolValue(entry, redactor, depth + 1);
    }
    return result;
  }
  return value;
}

function validNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function extractCostRates(cost: unknown): CostRates | undefined {
  if (!isRecord(cost)) return undefined;
  if (
    !validNumber(cost.input) || !validNumber(cost.output) ||
    !validNumber(cost.cacheRead) || !validNumber(cost.cacheWrite)
  ) {
    return undefined;
  }
  let rates: CostRates = {
    input: cost.input,
    output: cost.output,
    cacheRead: cost.cacheRead,
    cacheWrite: cost.cacheWrite,
  };
  if (cost.tiers !== undefined) {
    if (!Array.isArray(cost.tiers)) return undefined;
    for (const tier of cost.tiers) {
      if (
        !isRecord(tier) || !validNumber(tier.input) || !validNumber(tier.output) ||
        !validNumber(tier.cacheRead) || !validNumber(tier.cacheWrite) ||
        !validNumber(tier.inputTokensAbove)
      ) {
        return undefined;
      }
      rates = {
        input: Math.max(rates.input, tier.input),
        output: Math.max(rates.output, tier.output),
        cacheRead: Math.max(rates.cacheRead, tier.cacheRead),
        cacheWrite: Math.max(rates.cacheWrite, tier.cacheWrite),
      };
    }
  }
  return rates;
}

function modelMatchesBinding(model: unknown, binding: WorkerBindingModel): boolean {
  if (!isRecord(model)) return false;
  if (
    model.provider !== binding.provider || model.id !== binding.id ||
    model.name !== binding.name || model.api !== binding.api ||
    model.baseUrl !== binding.baseUrl || model.reasoning !== binding.reasoning
  ) {
    return false;
  }
  if (model.type !== undefined && model.type !== "chat") return false;
  if (
    !Array.isArray(model.input) || model.input.length !== 1 ||
    model.input[0] !== binding.input[0]
  ) {
    return false;
  }
  if (
    model.contextWindow !== binding.contextWindow ||
    model.maxTokens !== binding.maxTokens
  ) {
    return false;
  }
  if (!isRecord(model.cost)) return false;
  const cost = model.cost;
  if (cost.tiers !== undefined || cost.imageOutput !== undefined) return false;
  if (
    cost.input !== binding.cost.input || cost.output !== binding.cost.output ||
    cost.cacheRead !== binding.cost.cacheRead || cost.cacheWrite !== binding.cost.cacheWrite
  ) {
    return false;
  }
  for (const key of [
    "headers", "compat", "thinkingLevelMap", "promptCache", "inputLimits",
    "samplingParams", "samplingParamsByThinkingLevel",
  ]) {
    if (model[key] !== undefined) return false;
  }
  return true;
}

function safeAddMicros(a: number, b: number): number {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return Number.MAX_SAFE_INTEGER;
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) return Number.MAX_SAFE_INTEGER;
  return sum;
}

function safeMultiplyMicros(a: number, b: number): number {
  if (
    !Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < 0
  ) {
    return Number.MAX_SAFE_INTEGER;
  }
  const product = BigInt(a) * BigInt(b);
  return product > BigInt(Number.MAX_SAFE_INTEGER)
    ? Number.MAX_SAFE_INTEGER
    : Number(product);
}

function upperCostMicros(
  inputTokens: number,
  outputTokens: number,
  rates: CostRates,
): number {
  const maxInputRate = Math.max(rates.input, rates.cacheRead, rates.cacheWrite);
  const micros = (inputTokens + 64) * maxInputRate + outputTokens * rates.output;
  if (!Number.isFinite(micros) || micros <= 0) {
    return Number.isFinite(micros) && micros <= 0 ? 0 : Number.MAX_SAFE_INTEGER;
  }
  if (micros > Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER;
  return Math.ceil(micros);
}

function usdToMicros(value: unknown): number | undefined {
  if (!validNumber(value)) return undefined;
  const scaled = value * 1_000_000;
  if (!Number.isFinite(scaled) || scaled < 0) return undefined;
  if (scaled > Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER;
  const normalized = Number(scaled.toFixed(6));
  if (!Number.isFinite(normalized)) return undefined;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(normalized));
}

function readUsageNumber(value: unknown): number | undefined {
  if (!validNumber(value)) return undefined;
  if (!Number.isSafeInteger(value)) return undefined;
  return value;
}

function usageFromSnapshot(
  snapshot: AssistantUsageSnapshot | undefined,
  upperCost: number,
  extraCost = 0,
): { readonly usage: ReportedUsageAmounts | null; readonly certainty: UsageCertainty } {
  if (snapshot === undefined) {
    return { usage: null, certainty: "uncertain" };
  }
  const usageValue = snapshot.usage;
  if (!isRecord(usageValue)) {
    return {
      usage: {
        iterations: 0,
        toolCalls: 0,
        durationMs: 0,
        costMicros: safeAddMicros(upperCost, extraCost),
      },
      certainty: "estimated",
    };
  }
  const input = readUsageNumber(usageValue.input);
  const output = readUsageNumber(usageValue.output);
  const cacheRead = readUsageNumber(usageValue.cacheRead);
  const cacheWrite = readUsageNumber(usageValue.cacheWrite);
  const tokensValid = input !== undefined && output !== undefined &&
    cacheRead !== undefined && cacheWrite !== undefined;
  let costMicros: number | undefined;
  if (isRecord(usageValue.cost)) {
    costMicros = usdToMicros(usageValue.cost.total);
  }
  const meaningful = tokensValid && (
    input! > 0 || output! > 0 || cacheRead! > 0 || cacheWrite! > 0 ||
    (costMicros !== undefined && costMicros > 0)
  );
  if (meaningful && costMicros !== undefined) {
    return {
      usage: {
        iterations: 0,
        toolCalls: 0,
        durationMs: 0,
        costMicros: safeAddMicros(costMicros, extraCost),
      },
      certainty: extraCost > 0 ? "estimated" : "exact",
    };
  }
  return {
    usage: {
      iterations: 0,
      toolCalls: 0,
      durationMs: 0,
      costMicros: safeAddMicros(upperCost, extraCost),
    },
    certainty: "estimated",
  };
}

function boundedToolContent(
  content: readonly unknown[],
  maxBytes: number,
): { readonly content: unknown[]; readonly truncated: boolean } {
  const blockSizes = content.map((block) => {
    if (!isRecord(block)) return 0;
    if (block.type === "text" && typeof block.text === "string") {
      return Buffer.byteLength(block.text, "utf8");
    }
    if (block.type === "image" && typeof block.data === "string") {
      return Buffer.byteLength(block.data, "utf8");
    }
    return 0;
  });
  const total = blockSizes.reduce((sum, size) => sum + size, 0);
  if (total <= maxBytes) {
    return { content: [...content], truncated: false };
  }
  const marker = "\n[truncated]";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  let remaining = Math.max(0, maxBytes - markerBytes);
  const bounded: unknown[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      if (remaining <= 0) break;
      const piece = truncateUtf8(block.text, remaining);
      if (piece.length > 0) bounded.push({ type: "text", text: piece });
      remaining -= Buffer.byteLength(piece, "utf8");
    } else if (block.type === "image") {
      const placeholder = "[image omitted]";
      if (remaining >= placeholder.length) {
        bounded.push({ type: "text", text: placeholder });
        remaining -= Buffer.byteLength(placeholder, "utf8");
      }
    }
  }
  if (remaining >= markerBytes) {
    bounded.push({ type: "text", text: marker.trimStart() });
  } else if (bounded.length > 0) {
    const last = bounded[bounded.length - 1];
    if (isRecord(last) && typeof last.text === "string") {
      const room = Math.max(0, maxBytes - Buffer.byteLength(last.text, "utf8"));
      bounded[bounded.length - 1] = {
        type: "text",
        text: last.text + truncateUtf8(marker, room),
      };
    }
  }
  return { content: bounded, truncated: true };
}

function clampAmount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (!Number.isSafeInteger(value)) return Number.MAX_SAFE_INTEGER;
  return value;
}

class PiRun {
  private readonly assignment: WorkerAssignment;
  private readonly io: WorkerAdapterIO;
  private readonly resources: LoadedWorkerResources;
  private readonly redactor: WorkerRedactor;
  private readonly attemptHash: string;
  private readonly interruptPromise: Promise<void>;
  private resolveInterrupt!: () => void;
  private interruptResolved = false;
  private readonly runStartMs: number;
  private lastDurationBoundaryMs: number;
  private timer: NodeJS.Timeout | undefined;
  private session: AgentSession | undefined;
  private modelRuntime: ModelRuntime | undefined;
  private unsubscribe: (() => void) | undefined;
  private rates: CostRates | undefined;
  private binding: WorkerExecutionBinding | undefined;
  private effectiveMaxOutputTokens = 1;
  private effectiveMaxIterations = 1;
  private totalIterations = 0;
  private requestSeq = 0;
  private compactionSeq = 0;
  private totalToolCalls = 0;
  private pendingToolCalls = 0;
  private observationsSent = 0;
  private usageReportsSent = 0;
  private cumulativeCostMicros = 0;
  private currentBucket: RequestBucket | undefined;
  private pendingCompaction: PendingCompaction | undefined;
  private lastReported: ReportedReceipt | undefined;
  private lastAssistantText = "";
  private lastAssistantStopReason: string | undefined;
  private systemPromptBytes = 0;
  private toolSchemaBytes = 0;
  private readonly systemPromptTokensCache = new Map<string, number>();
  private failure: string | undefined;
  private parentAborted = false;
  private settledSeen = false;
  private settledAborted = false;
  private disposed = false;
  private finalized = false;

  constructor(
    resources: LoadedWorkerResources,
    assignment: WorkerAssignment,
    io: WorkerAdapterIO,
    redactor: WorkerRedactor,
  ) {
    this.resources = resources;
    this.redactor = redactor;
    this.assignment = assignment;
    this.io = io;
    this.attemptHash = createHash("sha256")
      .update(assignment.attemptId)
      .digest("hex")
      .slice(0, 16);
    this.runStartMs = performance.now();
    this.lastDurationBoundaryMs = this.runStartMs;
    this.interruptPromise = new Promise<void>((resolve) => {
      this.resolveInterrupt = resolve;
    });
    this.effectiveMaxIterations = Math.max(
      1,
      Math.min(assignment.limits.maxIterations, MAX_WORKER_USAGE_REPORTS - 2),
    );
  }

  private now(): number {
    return performance.now();
  }

  private elapsedMs(): number {
    return Math.max(0, Math.round(this.now() - this.runStartMs));
  }

  private takeDurationMs(): number {
    const now = this.now();
    const delta = Math.max(0, Math.round(now - this.lastDurationBoundaryMs));
    this.lastDurationBoundaryMs = now;
    return delta;
  }

  private resolveInterruptOnce(): void {
    if (this.interruptResolved) return;
    this.interruptResolved = true;
    this.resolveInterrupt();
  }

  private setFailure(message: string): void {
    if (this.failure === undefined) this.failure = message;
  }

  private stopForFailure(message: string): void {
    this.setFailure(message);
    this.abortActiveSession();
    this.resolveInterruptOnce();
  }

  private abortActiveSession(): void {
    const session = this.session;
    if (session === undefined || this.disposed) return;
    try {
      void session.abort().catch(() => undefined);
    } catch {
      // Session disposal will also abort active work.
    }
  }

  private handleParentAbort(): void {
    this.parentAborted = true;
    this.abortActiveSession();
    this.resolveInterruptOnce();
  }

  private handleDeadline(): void {
    if (this.disposed || this.finalized) return;
    this.stopForFailure("duration limit exceeded");
  }

  private shouldStop(): boolean {
    return this.disposed || this.parentAborted || this.failure !== undefined || this.finalized;
  }

  stopFromParent(_reason: WorkerAbortReason): void {
    if (this.disposed) return;
    this.handleParentAbort();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.parentAborted = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    try {
      this.io.signal.removeEventListener("abort", this.parentAbortListener);
    } catch {
      // Signal removal is best effort during teardown.
    }
    try {
      this.unsubscribe?.();
    } catch {
      // Listener cleanup is best effort during teardown.
    }
    this.unsubscribe = undefined;
    const session = this.session;
    this.session = undefined;
    if (session !== undefined) {
      try {
        session.dispose();
      } catch {
        // Session disposal is best effort during teardown.
      }
    }
    const runtime = this.modelRuntime;
    this.modelRuntime = undefined;
    if (runtime !== undefined) {
      try {
        void runtime.dispose().catch(() => undefined);
      } catch {
        // Runtime disposal is best effort during teardown.
      }
    }
    this.resolveInterruptOnce();
  }

  private readonly parentAbortListener = (): void => {
    this.handleParentAbort();
  };

  private sendObservation(observation: WorkerObservation): void {
    if (this.observationsSent >= MAX_WORKER_OBSERVATIONS - 2) return;
    let candidate = observation;
    const parsed = workerObservationSchema.safeParse(candidate);
    if (!parsed.success) {
      candidate = {
        type: "progress",
        summary: "observation redacted",
      };
    }
    try {
      this.io.sendObservation(candidate);
      this.observationsSent += 1;
    } catch {
      // IPC closure is handled by the parent process runtime.
    }
  }

  private observe(
    type: WorkerObservation["type"],
    summary: string,
    options: { readonly tool?: string; readonly includeIteration?: boolean } = {},
  ): void {
    const observation: WorkerObservation = {
      type,
      summary: this.redactor.safeObservation(summary, WORKER_PREVIEW_BYTES, "worker event"),
      ...(options.tool === undefined ? {} : { tool: options.tool }),
      ...(options.includeIteration && this.totalIterations >= 1
        ? { iteration: this.totalIterations }
        : {}),
      ...(type === "tool" ? { toolCalls: this.totalToolCalls } : {}),
    };
    this.sendObservation(observation);
  }

  private sendUsage(report: WorkerUsageReport): void {
    if (this.usageReportsSent >= MAX_WORKER_USAGE_REPORTS) return;
    const usage = report.usage === null
      ? null
      : {
        iterations: clampAmount(report.usage.iterations),
        toolCalls: clampAmount(report.usage.toolCalls),
        durationMs: clampAmount(report.usage.durationMs),
        costMicros: clampAmount(report.usage.costMicros),
      };
    try {
      this.io.sendUsage({ ...report, usage });
      this.usageReportsSent += 1;
    } catch {
      // IPC closure is handled by the parent process runtime.
    }
  }

  private reportBucket(
    bucket: RequestBucket,
    final: boolean,
    includePendingTools: boolean,
  ): void {
    if (bucket.reported) return;
    bucket.reported = true;
    const toolCalls = includePendingTools ? this.pendingToolCalls : 0;
    if (includePendingTools) this.pendingToolCalls = 0;
    const durationMs = this.takeDurationMs();
    const result = usageFromSnapshot(
      bucket.assistant,
      bucket.upperCostMicros,
      bucket.extraCostMicros ?? 0,
    );
    let amounts: ReportedUsageAmounts | null = null;
    if (result.usage !== null) {
      amounts = {
        iterations: bucket.iterations,
        toolCalls,
        durationMs,
        costMicros: result.usage.costMicros,
      };
      this.cumulativeCostMicros = safeAddMicros(
        this.cumulativeCostMicros,
        amounts.costMicros,
      );
    }
    const report: WorkerUsageReport = amounts === null
      ? {
        providerAttemptId: bucket.id,
        usage: null,
        certainty: "uncertain",
        final,
      }
      : {
        providerAttemptId: bucket.id,
        usage: amounts,
        certainty: result.certainty,
        final,
      };
    this.sendUsage(report);
    this.lastReported = {
      id: bucket.id,
      usage: amounts,
      certainty: result.certainty,
      final,
    };
    if (
      amounts !== null &&
      this.cumulativeCostMicros > this.assignment.limits.maxCostMicros &&
      !this.parentAborted
    ) {
      this.setFailure("cost limit exceeded");
    }
  }

  private sendZeroFinalUsage(): void {
    this.sendUsage({
      providerAttemptId: `req-${this.attemptHash}-0`,
      usage: {
        iterations: 0,
        toolCalls: 0,
        durationMs: this.takeDurationMs(),
        costMicros: 0,
      },
      certainty: "exact",
      final: true,
    });
  }

  private finalizeUsage(): void {
    if (this.finalized) return;
    this.finalized = true;
    if (this.pendingCompaction !== undefined) {
      const pending = this.pendingCompaction;
      this.pendingCompaction = undefined;
      const pendingBucket: RequestBucket = {
        id: pending.id,
        kind: "compaction",
        iterations: pending.iterations,
        upperCostMicros: pending.baseUpperCostMicros,
        tokensBefore: pending.tokensBefore,
        extraCostMicros: pending.extraCostMicros,
        assistant: { usage: null, hasContent: false, stopReason: "error" },
        reported: false,
      };
      this.reportBucket(pendingBucket, false, false);
    }
    const bucket = this.currentBucket;
    this.currentBucket = undefined;
    if (bucket !== undefined) {
      this.reportBucket(bucket, true, true);
    }
    if (this.usageReportsSent === 0) {
      this.sendZeroFinalUsage();
      return;
    }
    const last = this.lastReported;
    if (
      bucket === undefined &&
      last !== undefined &&
      !last.final &&
      last.certainty !== "uncertain" &&
      last.usage !== null
    ) {
      this.sendUsage({
        providerAttemptId: last.id,
        usage: last.usage,
        certainty: last.certainty,
        final: true,
      });
    }
  }

  private sendHandoff(): void {
    const raw = this.lastAssistantText.length > 0
      ? this.lastAssistantText
      : this.failure === undefined
        ? "Pi session settled without assistant text"
        : "Pi session ended before producing a final assistant summary";
    let summary = this.redactor.bounded(raw, WORKER_HANDOFF_SUMMARY_BYTES);
    if (summary.length === 0) summary = "Pi session completed";
    let candidate: { summary: string } = { summary };
    if (!workerHandoffSchema.safeParse(candidate).success) {
      candidate = { summary: "Pi session completed" };
    }
    try {
      this.io.sendHandoff(candidate);
    } catch {
      // IPC closure is handled by the parent process runtime.
    }
  }

  private createExtension(): Extension {
    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const add = (event: string, handler: (...args: unknown[]) => unknown): void => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    };
    add("before_provider_request", (event, ctx) => {
      this.handleBeforeProviderRequest(event, ctx);
    });
    add("after_provider_response", (event) => {
      this.handleAfterProviderResponse(event);
    });
    add("session_before_compact", (event) => {
      return this.handleBeforeCompact(event);
    });
    add("tool_call", () => {
      return this.handleToolCall();
    });
    return {
      path: "<inline:looper-worker>",
      resolvedPath: "<inline:looper-worker>",
      sourceInfo: createSyntheticSourceInfo("<inline:looper-worker>", {
        source: "sdk",
      }),
      handlers: handlers as unknown as Extension["handlers"],
      tools: new Map(),
      messageRenderers: new Map(),
      commands: new Map(),
      flags: new Map(),
      shortcuts: new Map(),
    };
  }

  private createResourceLoader(systemPrompt: string, extension: Extension): ResourceLoader {
    const runtime = createExtensionRuntime();
    const extensionsResult = {
      extensions: [extension],
      errors: [] as Array<{ path: string; error: string }>,
      runtime,
    };
    return {
      getExtensions: () => extensionsResult,
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => systemPrompt,
      getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [],
      getAppendSystemPromptSources: () => [],
      extendResources: () => undefined,
      reload: async () => undefined,
    };
  }

  private createBuiltinTool(name: WorkerToolName): ToolDefinition {
    // Defense in depth: the SDK bash tool spawns a detached process group
    // (Pi 1.12.0 createLocalShellOperations) outside the worker group this
    // adapter runs in, so the daemon cannot contain its descendants.
    if ((name as string) === "bash") {
      throw new PreflightError(
        "bash tool is refused in M1 because its detached process group cannot be contained",
      );
    }
    const cwd = this.assignment.cwd;
    switch (name) {
      case "read":
        return createReadToolDefinition(cwd) as unknown as ToolDefinition;
      case "edit":
        return createEditToolDefinition(cwd) as unknown as ToolDefinition;
      case "write":
        return createWriteToolDefinition(cwd) as unknown as ToolDefinition;
      case "grep":
        return createGrepToolDefinition(cwd) as unknown as ToolDefinition;
      case "find":
        return createFindToolDefinition(cwd) as unknown as ToolDefinition;
      case "ls":
        return createLsToolDefinition(cwd) as unknown as ToolDefinition;
    }
  }

  private wrapTool(definition: ToolDefinition): ToolDefinition {
    const originalExecute = definition.execute;
    const maxBytes = this.resources.config.limits.maxToolOutputBytes;
    return {
      ...definition,
      executionMode: "sequential",
      execute: async (toolCallId, params, signal, onUpdate, ctx) => {
        if (this.shouldStop() || this.totalToolCalls > this.assignment.limits.maxToolCalls) {
          if (this.totalToolCalls > this.assignment.limits.maxToolCalls) {
            this.stopForFailure("tool call limit exceeded");
          }
          return {
            content: [{ type: "text", text: "Tool call was not executed." }],
            details: {},
          };
        }
        try {
          const result = await originalExecute(toolCallId, params, signal, onUpdate, ctx);
          return this.boundToolResult(result, maxBytes);
        } catch (error) {
          const raw = error instanceof Error ? error.message : String(error);
          const message = this.redactor.bounded(
            raw.length > 0 ? raw : "Tool execution failed",
            Math.min(maxBytes, 1024),
          );
          throw new Error(message.length > 0 ? message : "Tool execution failed");
        }
      },
    };
  }

  private boundToolResult(
    result: AgentToolResult<unknown>,
    maxBytes: number,
  ): AgentToolResult<unknown> {
    if (!Array.isArray(result.content)) return result;
    const redactedContent = result.content.map((block) => {
      if (!isRecord(block)) return block;
      if (block.type === "text" && typeof block.text === "string") {
        return { ...block, text: this.redactor.redact(block.text) };
      }
      return block;
    });
    const bounded = boundedToolContent(redactedContent, maxBytes);
    const details = result.details === undefined
      ? undefined
      : scrubToolValue(result.details, this.redactor);
    const structuredContent = result.structuredContent === undefined
      ? undefined
      : scrubToolValue(result.structuredContent, this.redactor);
    const { structuredContent: _originalStructured, ...rest } = result;
    return {
      ...rest,
      content: (bounded.truncated ? bounded.content : redactedContent) as
        AgentToolResult<unknown>["content"],
      ...(details === undefined ? {} : { details }),
      ...(bounded.truncated || structuredContent === undefined
        ? {}
        : { structuredContent: structuredContent as AgentToolResult<unknown>["structuredContent"] }),
    };
  }

  private verifyRuntimeBinding(
    runtime: ModelRuntime,
    binding: WorkerExecutionBinding,
  ): NonNullable<ReturnType<ModelRuntime["getModel"]>> {
    if (runtime.getError() !== undefined) {
      throw new PreflightError("Worker model runtime is unavailable");
    }
    const provider = runtime.getProvider(binding.model.provider);
    if (
      provider === undefined || provider.id !== binding.model.provider ||
      (binding.model.providerName !== null && provider.name !== binding.model.providerName)
    ) {
      throw new PreflightError("Effective model provider does not match the authorization binding");
    }
    const model = runtime.getModel(binding.model.provider, binding.model.id);
    if (model === undefined) {
      throw new PreflightError("Model provider or model is unavailable");
    }
    if (!modelMatchesBinding(model, binding.model)) {
      throw new PreflightError("Effective model does not match the authorization binding");
    }
    return model;
  }

  private async verifyRuntimeAuth(
    runtime: ModelRuntime,
    binding: WorkerExecutionBinding,
  ): Promise<void> {
    const expected = this.resources.auth.get(binding.model.provider);
    if (expected === undefined) {
      throw new PreflightError("Provider credentials are unavailable");
    }
    let resolution: Awaited<ReturnType<ModelRuntime["getAuth"]>>;
    try {
      resolution = await runtime.getAuth(binding.model.provider);
    } catch {
      throw new PreflightError("Provider credentials are unavailable");
    }
    if (resolution === undefined || resolution.auth.apiKey !== expected) {
      throw new PreflightError("Provider credentials are unavailable");
    }
    if (
      resolution.auth.baseUrl !== undefined &&
      resolution.auth.baseUrl !== binding.model.baseUrl
    ) {
      throw new PreflightError("Effective provider endpoint does not match the authorization binding");
    }
  }

  private handleBeforeProviderRequest(event: unknown, ctx: unknown): void {
    if (this.shouldStop()) return;
    if (this.modelRuntime !== undefined && this.binding !== undefined) {
      try {
        this.verifyRuntimeBinding(this.modelRuntime, this.binding);
      } catch (error) {
        this.stopForFailure(
          error instanceof PreflightError
            ? error.message
            : "Worker model runtime is unavailable",
        );
        this.abortActiveSession();
        return;
      }
    }
    const signal = isRecord(ctx) && ctx.signal instanceof AbortSignal ? ctx.signal : undefined;
    if (signal?.aborted) return;
    if (this.currentBucket !== undefined) {
      this.reportBucket(this.currentBucket, false, true);
      this.currentBucket = undefined;
    }
    this.totalIterations += 1;
    this.requestSeq += 1;
    let inputTokens = 0;
    try {
      const payload = isRecord(event) && "payload" in event ? event.payload : event;
      const serialized = JSON.stringify(payload);
      inputTokens = Math.ceil(Buffer.byteLength(serialized, "utf8") / 3) + 64;
    } catch {
      inputTokens = Math.ceil((this.systemPromptBytes + this.toolSchemaBytes) / 3) + 1024;
    }
    const rates = this.rates;
    const upper = rates === undefined
      ? Number.MAX_SAFE_INTEGER
      : upperCostMicros(inputTokens, this.effectiveMaxOutputTokens, rates);
    const bucket: RequestBucket = {
      id: `req-${this.attemptHash}-${this.requestSeq}`,
      kind: "request",
      iterations: 1,
      upperCostMicros: upper,
      reported: false,
    };
    this.currentBucket = bucket;
    if (this.totalIterations > this.effectiveMaxIterations) {
      this.stopForFailure("iteration limit exceeded");
      return;
    }
    if (
      !this.parentAborted && this.failure === undefined &&
      this.costWouldExceed(upper, this.pendingCompactionBudgetCostMicros())
    ) {
      this.stopForFailure("cost limit exceeded");
    }
  }

  private handleAfterProviderResponse(event: unknown): void {
    if (this.currentBucket === undefined) return;
    if (isRecord(event) && typeof event.status === "number") {
      this.currentBucket.httpStatus = event.status;
    }
  }

  private handleBeforeCompact(event: unknown): { cancel?: boolean } | undefined {
    if (this.shouldStop()) return { cancel: true };
    if (this.elapsedMs() >= this.assignment.limits.maxDurationMs) {
      this.stopForFailure("duration limit exceeded");
      return { cancel: true };
    }
    const preparation = isRecord(event) && isRecord(event.preparation)
      ? event.preparation
      : undefined;
    if (preparation === undefined) return { cancel: true };
    const tokensBefore = typeof preparation.tokensBefore === "number" &&
      Number.isSafeInteger(preparation.tokensBefore) && preparation.tokensBefore >= 0
      ? preparation.tokensBefore
      : undefined;
    if (tokensBefore === undefined) return { cancel: true };
    const messagesToSummarize = Array.isArray(preparation.messagesToSummarize)
      ? preparation.messagesToSummarize
      : [];
    const turnPrefixMessages = Array.isArray(preparation.turnPrefixMessages)
      ? preparation.turnPrefixMessages
      : [];
    const summaryIterations = preparation.isSplitTurn === true &&
      turnPrefixMessages.length > 0 && messagesToSummarize.length > 0
      ? 2
      : 1;
    if (this.totalIterations + summaryIterations > this.effectiveMaxIterations) {
      this.stopForFailure("iteration limit exceeded");
      return { cancel: true };
    }
    const rates = this.rates;
    const perRequestUpper = rates === undefined
      ? Number.MAX_SAFE_INTEGER
      : upperCostMicros(tokensBefore + 1024, this.effectiveMaxOutputTokens, rates);
    const baseUpperCostMicros = safeMultiplyMicros(perRequestUpper, summaryIterations);
    if (
      this.costWouldExceed(
        this.pendingBucketCostMicros(),
        baseUpperCostMicros,
      )
    ) {
      this.stopForFailure("cost limit exceeded");
      return { cancel: true };
    }
    this.totalIterations += summaryIterations;
    this.compactionSeq += 1;
    this.pendingCompaction = {
      id: `cmp-${this.attemptHash}-${this.compactionSeq}`,
      iterations: summaryIterations,
      tokensBefore,
      extraCostMicros: 0,
      baseUpperCostMicros,
      perRequestUpperCostMicros: perRequestUpper,
    };
    return undefined;
  }

  private handleToolCall(): { block: boolean; reason: string; terminate: boolean } | undefined {
    if (this.shouldStop()) {
      return { block: true, reason: "Attempt stopped", terminate: true };
    }
    if (this.totalToolCalls > this.assignment.limits.maxToolCalls) {
      this.stopForFailure("tool call limit exceeded");
      return { block: true, reason: "Tool call limit reached", terminate: true };
    }
    return undefined;
  }

  private estimateNextRequestUpperCost(): number {
    const rates = this.rates;
    if (rates === undefined || this.session === undefined) return Number.MAX_SAFE_INTEGER;
    let messageBytes = 0;
    try {
      messageBytes = Buffer.byteLength(JSON.stringify(this.session.messages), "utf8");
    } catch {
      return Number.MAX_SAFE_INTEGER;
    }
    const systemTokens = this.systemPromptTokens(this.session.systemPrompt);
    const inputTokens = Math.ceil(messageBytes / 3) + systemTokens +
      this.toolSchemaBytesTokenEstimate() + 64;
    return upperCostMicros(inputTokens, this.effectiveMaxOutputTokens, rates);
  }

  private systemPromptTokens(text: string): number {
    const existing = this.systemPromptTokensCache.get(text);
    if (existing !== undefined) return existing;
    const tokens = estimateWorkerTokens(text);
    this.systemPromptTokensCache.set(text, tokens);
    return tokens;
  }

  private toolSchemaBytesTokenEstimate(): number {
    return Math.ceil(this.toolSchemaBytes / 3);
  }

  private pendingBucketCostMicros(): number {
    const bucket = this.currentBucket;
    if (bucket === undefined || bucket.reported) return 0;
    const result = usageFromSnapshot(
      bucket.assistant,
      bucket.upperCostMicros,
      bucket.extraCostMicros ?? 0,
    );
    return result.usage?.costMicros ?? bucket.upperCostMicros;
  }

  private pendingCompactionBudgetCostMicros(): number {
    const pending = this.pendingCompaction;
    if (pending === undefined) return 0;
    return safeAddMicros(pending.baseUpperCostMicros, pending.extraCostMicros);
  }

  private costWouldExceed(...amounts: readonly number[]): boolean {
    let total = BigInt(this.cumulativeCostMicros);
    for (const amount of amounts) {
      const safe = Number.isSafeInteger(amount) && amount > 0
        ? amount
        : amount === 0
          ? 0
          : Number.MAX_SAFE_INTEGER;
      total += BigInt(safe);
    }
    return total > BigInt(this.assignment.limits.maxCostMicros);
  }

  private checkTurnLimits(): void {
    if (this.shouldStop()) return;
    if (this.elapsedMs() >= this.assignment.limits.maxDurationMs) {
      this.stopForFailure("duration limit exceeded");
      return;
    }
    if (this.totalIterations >= this.effectiveMaxIterations) {
      this.stopForFailure("iteration limit exceeded");
      return;
    }
    const upper = this.estimateNextRequestUpperCost();
    const pending = this.pendingBucketCostMicros();
    const compaction = this.pendingCompactionBudgetCostMicros();
    if (
      upper === Number.MAX_SAFE_INTEGER ||
      this.costWouldExceed(pending, compaction, upper)
    ) {
      this.stopForFailure("cost limit exceeded");
    }
  }

  private readonly handleSessionEvent = (event: AgentSessionEvent): void => {
    if (this.disposed) return;
    switch (event.type) {
      case "agent_start": {
        this.checkTurnLimits();
        return;
      }
      case "turn_start": {
        this.checkTurnLimits();
        return;
      }
      case "message_end": {
        this.observeMessageEnd(event.message);
        return;
      }
      case "tool_execution_start": {
        this.totalToolCalls += 1;
        this.pendingToolCalls += 1;
        const tool = TOOL_NAME_PATTERN.test(event.toolName) &&
          Buffer.byteLength(event.toolName, "utf8") <= MAX_TOOL_NAME_BYTES
          ? event.toolName
          : undefined;
        this.observe(
          "tool",
          `tool started: ${tool ?? "unknown"}`,
          {
            ...(tool === undefined ? {} : { tool }),
            includeIteration: true,
          },
        );
        if (this.totalToolCalls > this.assignment.limits.maxToolCalls) {
          this.stopForFailure("tool call limit exceeded");
        }
        return;
      }
      case "tool_execution_end": {
        const tool = TOOL_NAME_PATTERN.test(event.toolName) &&
          Buffer.byteLength(event.toolName, "utf8") <= MAX_TOOL_NAME_BYTES
          ? event.toolName
          : undefined;
        this.observe(
          event.isError ? "error" : "tool",
          `tool ${event.isError ? "failed" : "completed"}: ${tool ?? "unknown"}`,
          {
            ...(tool === undefined ? {} : { tool }),
            includeIteration: true,
          },
        );
        return;
      }
      case "agent_end": {
        this.observe(
          "progress",
          event.willRetry ? "agent_end (retry pending)" : "agent_end",
        );
        return;
      }
      case "agent_settled": {
        this.settledSeen = true;
        this.settledAborted = event.aborted;
        this.observe(
          "progress",
          event.aborted ? "agent_settled (aborted)" : "agent_settled",
        );
        return;
      }
      case "auto_retry_start": {
        this.observe(
          "progress",
          `auto_retry_start attempt ${event.attempt}/${event.maxAttempts}`,
        );
        return;
      }
      case "auto_retry_end": {
        this.observe(
          event.success ? "progress" : "error",
          `auto_retry_end success=${String(event.success)} attempt=${event.attempt}`,
        );
        return;
      }
      case "compaction_start": {
        this.observe("progress", `compaction_start reason=${event.reason}`);
        return;
      }
      case "compaction_end": {
        this.completeCompaction(event);
        const suffix = event.result === undefined
          ? ` error=${this.redactor.safeObservation(event.errorMessage ?? "failed", 200, "failed")}`
          : "";
        this.observe(
          event.result === undefined ? "error" : "progress",
          `compaction_end reason=${event.reason} aborted=${String(event.aborted)}${suffix}`,
        );
        return;
      }
      case "summarization_retry_scheduled": {
        this.observe(
          "progress",
          `summarization_retry_scheduled attempt ${event.attempt}/${event.maxAttempts}`,
        );
        if (this.pendingCompaction !== undefined) {
          const pending = this.pendingCompaction;
          if (this.totalIterations + 1 > this.effectiveMaxIterations) {
            this.stopForFailure("iteration limit exceeded");
            try {
              this.session?.abortCompaction();
            } catch {
              // Best effort cancellation.
            }
            return;
          }
          const nextExtraCostMicros = safeAddMicros(
            pending.extraCostMicros,
            pending.perRequestUpperCostMicros,
          );
          if (
            this.costWouldExceed(
              this.pendingBucketCostMicros(),
              pending.baseUpperCostMicros,
              nextExtraCostMicros,
            )
          ) {
            this.stopForFailure("cost limit exceeded");
            try {
              this.session?.abortCompaction();
            } catch {
              // Best effort cancellation.
            }
            return;
          }
          this.totalIterations += 1;
          this.pendingCompaction = {
            ...pending,
            iterations: pending.iterations + 1,
            extraCostMicros: nextExtraCostMicros,
          };
        }
        return;
      }
      default:
        return;
    }
  };

  private completeCompaction(event: {
    readonly result?: {
      readonly usage?: unknown;
    };
    readonly aborted: boolean;
  }): void {
    const pending = this.pendingCompaction;
    this.pendingCompaction = undefined;
    if (pending === undefined) return;
    const bucket: RequestBucket = {
      id: pending.id,
      kind: "compaction",
      iterations: pending.iterations,
      upperCostMicros: pending.baseUpperCostMicros,
      tokensBefore: pending.tokensBefore,
      extraCostMicros: pending.extraCostMicros,
      assistant: {
        usage: event.result?.usage ?? null,
        hasContent: event.result !== undefined,
        stopReason: event.result === undefined ? "error" : "stop",
      },
      reported: false,
    };
    this.reportBucket(bucket, false, false);
  }

  // Overload helper used by the event switch; the concrete message type is unknown here.
  private observeMessageEnd(message: unknown): void {
    if (!isRecord(message) || message.role !== "assistant") return;
    const content = Array.isArray(message.content) ? message.content : [];
    const textParts: string[] = [];
    let hasToolCalls = false;
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (block.type === "toolCall") {
        hasToolCalls = true;
      }
    }
    const text = textParts.join("");
    this.lastAssistantText = text;
    this.lastAssistantStopReason = typeof message.stopReason === "string"
      ? message.stopReason
      : undefined;
    if (this.currentBucket !== undefined) {
      this.currentBucket.assistant = {
        usage: message.usage,
        hasContent: text.length > 0 || hasToolCalls,
        stopReason: this.lastAssistantStopReason ?? "stop",
      };
    }
    if (text.length > 0) {
      this.observe(
        "message",
        text,
        { includeIteration: true },
      );
    }
    if (
      (message.stopReason === "error" || message.stopReason === "aborted") &&
      typeof message.errorMessage === "string"
    ) {
      this.observe(
        "error",
        `model request ${message.stopReason}: ${message.errorMessage}`,
        { includeIteration: true },
      );
    }
  }

  private sendErrorMessage(message: string): void {
    const summary = this.redactor.safeObservation(
      message,
      WORKER_PREVIEW_BYTES,
      "worker attempt failed",
    );
    this.sendObservation({ type: "error", summary });
  }

  private async createSession(
    modelRuntime: ModelRuntime,
    baseModel: NonNullable<ReturnType<ModelRuntime["getModel"]>>,
  ): Promise<AgentSession> {
    const tools = toolNamesForRole(this.resources, this.assignment.role);
    const definitions = tools.map((name) => this.createBuiltinTool(name));
    const customTools = definitions.map((definition) => this.wrapTool(definition));
    const systemPrompt = buildWorkerSystemPrompt(this.assignment.role);
    const settingsManager = SettingsManager.inMemory({
      defaultTools: [...tools],
      compaction: {
        enabled: this.resources.config.compaction.enabled,
        reserveTokens: this.resources.config.compaction.reserveTokens,
        keepRecentTokens: this.resources.config.compaction.keepRecentTokens,
      },
      retry: {
        enabled: this.resources.config.retry.maxRetries > 0,
        maxRetries: this.resources.config.retry.maxRetries,
        baseDelayMs: this.resources.config.retry.baseDelayMs,
        maxAgentDelayMs: this.resources.config.retry.maxAgentDelayMs,
        provider: {
          maxRetries: 0,
          maxRetryDelayMs: 0,
        },
      },
      cacheWarming: "off",
      defaultProjectTrust: "never",
      transport: "sse",
      httpIdleTimeoutMs: Math.max(1, this.assignment.limits.maxDurationMs),
    });
    const resourceLoader = this.createResourceLoader(systemPrompt, this.createExtension());
    const sessionManager = SessionManager.inMemory(this.assignment.cwd);
    const effectiveModel = {
      ...baseModel,
      maxTokens: this.effectiveMaxOutputTokens,
    };
    const { session } = await createAgentSession({
      cwd: this.assignment.cwd,
      agentDir: this.resources.resourceDir,
      model: effectiveModel,
      thinkingLevel: this.resources.config.thinkingLevel,
      modelRuntime,
      resourceLoader,
      settingsManager,
      sessionManager,
      customTools,
      tools: [...tools],
    });
    return session;
  }

  private validatePromptAndBudget(prompt: string): void {
    const session = this.session;
    if (session === undefined) throw new PreflightError("Pi session is unavailable");
    if (Buffer.byteLength(prompt, "utf8") > this.resources.config.limits.maxPromptBytes) {
      throw new PreflightError("Prompt exceeds the configured byte limit");
    }
    const systemPrompt = session.systemPrompt;
    const activeNames = new Set(session.getActiveToolNames());
    const activeTools = session.getAllTools().filter((tool) => activeNames.has(tool.name));
    const schemaText = JSON.stringify(
      activeTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
    );
    this.systemPromptBytes = Buffer.byteLength(systemPrompt, "utf8");
    this.toolSchemaBytes = Buffer.byteLength(schemaText, "utf8");
    const reserved = estimateWorkerTokens(systemPrompt) +
      estimateWorkerTokens(schemaText) +
      this.resources.config.limits.toolHeadroomTokens +
      this.effectiveMaxOutputTokens +
      this.resources.config.limits.marginTokens;
    const promptTokens = estimateWorkerTokens(prompt);
    if (reserved + promptTokens > this.currentContextWindow()) {
      throw new PreflightError("Prompt and resources exceed the model context window");
    }
    const rates = this.rates;
    if (rates === undefined) throw new PreflightError("Model pricing is unavailable");
    const initialUpper = upperCostMicros(
      estimateWorkerTokens(systemPrompt) + estimateWorkerTokens(schemaText) +
        promptTokens + 64,
      this.effectiveMaxOutputTokens,
      rates,
    );
    if (initialUpper > this.assignment.limits.maxCostMicros) {
      throw new PreflightError("Configured cost cap cannot cover this request");
    }
  }

  private contextWindowValue = 0;

  private currentContextWindow(): number {
    return this.contextWindowValue;
  }

  async execute(): Promise<void> {
    this.timer = setTimeout(() => {
      this.handleDeadline();
    }, this.assignment.limits.maxDurationMs);
    try {
      this.io.signal.addEventListener("abort", this.parentAbortListener, { once: true });
    } catch {
      // AbortSignal listeners are always available on Node 24.
    }
    if (this.io.signal.aborted) this.handleParentAbort();
    try {
      if (this.parentAborted) {
        this.finalizeUsage();
        return;
      }
      const binding = this.assignment.binding;
      if (binding === undefined) {
        throw new PreflightError("Worker authorization binding is unavailable");
      }
      const provider = this.assignment.model.provider;
      const modelId = this.assignment.model.model;
      if (binding.model.provider !== provider || binding.model.id !== modelId) {
        throw new PreflightError("Worker authorization binding does not match the assignment model");
      }
      // Refuse the detached SDK shell before any runtime, session or prompt.
      // Checked against both the authorization binding and the loaded role
      // profile so a forged profile cannot slip bash in by stripping it.
      const requestedTools: readonly string[] = [
        ...binding.resources.tools.worker,
        ...binding.resources.tools.reviewer,
        ...this.resources.config.tools.worker,
        ...this.resources.config.tools.reviewer,
      ];
      if (requestedTools.includes("bash")) {
        throw new PreflightError(
          "bash tool is refused in M1 because its detached process group cannot be contained",
        );
      }
      if (!workerHasCredential(this.resources, provider)) {
        throw new PreflightError("Provider credentials are unavailable");
      }
      const loadedBinding = workerExecutionBindingFor(this.resources, provider, modelId);
      if (loadedBinding === undefined) {
        throw new PreflightError("Model provider or model is unavailable");
      }
      if (!workerExecutionBindingsEqual(loadedBinding, binding)) {
        throw new PreflightError("Worker authorization binding does not match loaded resources");
      }
      let runtime: ModelRuntime;
      try {
        runtime = await createWorkerModelRuntime(this.resources, { provider, modelId });
      } catch {
        throw new PreflightError("Worker model runtime is unavailable");
      }
      this.modelRuntime = runtime;
      this.binding = binding;
      if (this.shouldStop()) {
        if (this.parentAborted) {
          this.finalizeUsage();
          return;
        }
        throw new PreflightError(this.failure ?? "Worker resources are unavailable");
      }
      const baseModel = this.verifyRuntimeBinding(runtime, binding);
      await this.verifyRuntimeAuth(runtime, binding);
      if (isExplicitlyUnpricedModel(this.resources, provider, modelId)) {
        throw new PreflightError("Model pricing is unavailable");
      }
      const rates = extractCostRates(baseModel.cost);
      if (rates === undefined) {
        throw new PreflightError("Model pricing is unavailable");
      }
      this.rates = rates;
      const contextWindow = baseModel.contextWindow;
      const modelMaxTokens = baseModel.maxTokens;
      if (
        typeof contextWindow !== "number" || !Number.isSafeInteger(contextWindow) ||
        contextWindow < 1 || typeof modelMaxTokens !== "number" ||
        !Number.isSafeInteger(modelMaxTokens) || modelMaxTokens < 1
      ) {
        throw new PreflightError("Model context limits are unavailable");
      }
      this.contextWindowValue = contextWindow;
      this.effectiveMaxOutputTokens = Math.min(
        modelMaxTokens,
        this.resources.config.limits.maxOutputTokens,
      );
      if (this.effectiveMaxOutputTokens < 1) {
        throw new PreflightError("Model output limit is unavailable");
      }
      let session: AgentSession;
      try {
        session = await this.createSession(runtime, baseModel);
      } catch (error) {
        if (error instanceof PreflightError) throw error;
        throw new PreflightError("Pi session could not be initialized");
      }
      this.session = session;
      this.unsubscribe = session.subscribe(this.handleSessionEvent);
      try {
        await session.bindExtensions({
          mode: "print",
          onError: () => {
            if (!this.disposed && !this.parentAborted) {
              this.stopForFailure("Pi extension error");
            }
          },
        });
      } catch {
        throw new PreflightError("Pi extension binding failed");
      }
      if (this.shouldStop()) {
        if (this.parentAborted) {
          this.finalizeUsage();
          return;
        }
        throw new PreflightError(this.failure ?? "Pi session stopped before prompt");
      }
      this.verifyRuntimeBinding(runtime, binding);
      const prompt = this.redactor.redact(buildWorkerPrompt(this.assignment));
      this.validatePromptAndBudget(prompt);
      if (this.shouldStop()) {
        if (this.parentAborted) {
          this.finalizeUsage();
          return;
        }
        throw new PreflightError(this.failure ?? "Pi session stopped before prompt");
      }
      const promptPromise = session.prompt(prompt, {
        expandPromptTemplates: false,
        source: "rpc",
      });
      promptPromise.catch(() => undefined);
      await Promise.race([promptPromise, this.interruptPromise]);
      if (this.parentAborted) {
        this.finalizeUsage();
        return;
      }
      if (this.failure !== undefined) {
        this.sendErrorMessage(this.failure);
        this.finalizeUsage();
        throw new Error(this.failure);
      }
      const stopReason = this.lastAssistantStopReason;
      if (stopReason === undefined) {
        this.setFailure("model produced no assistant response");
      } else if (stopReason === "error") {
        this.setFailure("model request failed");
      } else if (stopReason === "aborted") {
        this.setFailure("model request was aborted");
      } else if (stopReason === "length") {
        this.setFailure("model output limit reached");
      } else if (stopReason !== "stop" && stopReason !== "toolUse") {
        this.setFailure("model ended with an unsupported terminal state");
      } else if (!this.settledSeen) {
        this.setFailure("Pi session did not settle");
      } else if (this.settledAborted) {
        this.setFailure("Pi session was aborted");
      }
      if (this.failure !== undefined) {
        this.sendErrorMessage(this.failure);
        this.finalizeUsage();
        throw new Error(this.failure);
      }
      this.finalizeUsage();
      if (this.failure !== undefined) {
        throw new Error(this.failure);
      }
      this.sendHandoff();
    } catch (error) {
      if (this.parentAborted) {
        this.finalizeUsage();
        return;
      }
      if (error instanceof PreflightError) {
        this.setFailure(error.message);
        this.sendErrorMessage(error.message);
        this.finalizeUsage();
        throw error;
      }
      if (this.failure === undefined) {
        this.setFailure("Pi session execution failed");
        this.sendErrorMessage("Pi session execution failed");
      }
      this.finalizeUsage();
      throw new Error(this.failure ?? "Pi session execution failed");
    } finally {
      this.dispose();
    }
  }
}

export interface CreatePiAdapterOptions {
  readonly resources: LoadedWorkerResources;
}

export interface PiAdapter extends WorkerAdapter {
  readonly name: string;
  run(assignment: WorkerAssignment, io: WorkerAdapterIO): Promise<void>;
  abort(reason: WorkerAbortReason): void;
  dispose(): void;
}

/** Builds the production Pi SDK adapter over explicit isolated resources. */
export function createPiAdapter(options: CreatePiAdapterOptions): PiAdapter {
  if (!isRecord(options) || options.resources === undefined) {
    throw new TypeError("Invalid Pi adapter options");
  }
  const resources = options.resources;
  if (
    !isRecord(resources) || typeof resources.resourceDir !== "string" ||
    typeof resources.home !== "string" || !isRecord(resources.config)
  ) {
    throw new TypeError("Invalid Pi adapter resources");
  }
  const redactor = createWorkerRedactor([...resources.auth.values()]);
  let activeRun: PiRun | undefined;
  const adapter: PiAdapter = {
    name: PI_ADAPTER_NAME,
    async run(assignmentInput, io) {
      const assignment = validateWorkerAssignment(assignmentInput);
      if (activeRun !== undefined) {
        throw new Error("Pi adapter is already running an assignment");
      }
      const run = new PiRun(resources, assignment, io, redactor);
      activeRun = run;
      try {
        await run.execute();
      } finally {
        if (activeRun === run) activeRun = undefined;
        run.dispose();
      }
    },
    abort(reason) {
      activeRun?.stopFromParent(reason);
    },
    dispose() {
      activeRun?.dispose();
    },
  };
  return adapter;
}
