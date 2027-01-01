import { z } from "zod";
import { ProtocolError } from "./errors.js";

export const WORKER_BINDING_VERSION = 1 as const;

// M1 deliberately excludes the SDK "bash" tool: Pi 1.12.0 spawns it in a
// detached process group outside the daemon-owned worker group, so Looper
// cannot verify or contain its descendants after worker death. Bindings
// requesting it fail validation instead of being silently altered.
export const WORKER_BINDING_TOOL_NAMES = [
  "read", "edit", "write", "grep", "find", "ls",
] as const;
export type WorkerBindingToolName = (typeof WORKER_BINDING_TOOL_NAMES)[number];

export const WORKER_BINDING_READ_ONLY_TOOLS = [
  "read", "grep", "find", "ls",
] as const;
export type WorkerBindingReadOnlyToolName = (typeof WORKER_BINDING_READ_ONLY_TOOLS)[number];

export const WORKER_BINDING_THINKING_LEVELS = [
  "off", "minimal", "low", "medium", "high", "xhigh", "max",
] as const;
export type WorkerBindingThinkingLevel = (typeof WORKER_BINDING_THINKING_LEVELS)[number];

export type WorkerBindingInputModality = "text";

export const WORKER_BINDING_CHAT_APIS = [
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
  "google-generative-ai",
  "mistral-conversations",
  "pi-messages",
] as const;
export type WorkerBindingChatApi = (typeof WORKER_BINDING_CHAT_APIS)[number];

const MODEL_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const SENSITIVE_TEXT = new RegExp([
  String.raw`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`,
  String.raw`\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b`,
  String.raw`\b(?:authorization|password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|credentials)\b\s*[:=]\s*["']?[^\s"',;]+`,
  String.raw`\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}`,
  String.raw`[a-zA-Z][a-zA-Z0-9+.-]*://[^\s/@:]+:[^\s/@]+@`,
].join("|"), "i");

function safeString(max: number) {
  return z.string().min(1).max(max).refine((value) =>
    !CONTROL.test(value) && !SENSITIVE_TEXT.test(value));
}

function unique<T>(items: readonly T[]): boolean {
  return new Set(items).size === items.length;
}

function nonNegativeFinite() {
  return z.number().refine((value) => Number.isFinite(value) && value >= 0);
}

function supportedBaseUrl(value: string): boolean {
  if (
    value.startsWith("!") || value.startsWith("$") || /\s/.test(value) ||
    value.includes("{") || value.includes("}")
  ) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (url.protocol === "http:" || url.protocol === "https:") &&
    url.username === "" && url.password === "" &&
    url.search === "" && url.hash === "";
}

export const workerBindingResourcesSchema = z.strictObject({
  version: z.literal(1),
  tools: z.strictObject({
    worker: z.array(z.enum(WORKER_BINDING_TOOL_NAMES))
      .min(1).max(WORKER_BINDING_TOOL_NAMES.length).refine(unique),
    reviewer: z.array(z.enum(WORKER_BINDING_READ_ONLY_TOOLS))
      .min(1).max(WORKER_BINDING_READ_ONLY_TOOLS.length).refine(unique),
  }),
  limits: z.strictObject({
    maxOutputTokens: z.int().min(1).max(1_000_000),
    maxPromptBytes: z.int().min(256).max(1024 * 1024),
    maxToolOutputBytes: z.int().min(64).max(16 * 1024 * 1024),
    toolHeadroomTokens: z.int().min(0).max(1_000_000),
    marginTokens: z.int().min(0).max(1_000_000),
  }),
  retry: z.strictObject({
    maxRetries: z.int().min(0).max(20),
    baseDelayMs: z.int().min(0).max(60_000),
    maxAgentDelayMs: z.int().min(0).max(300_000),
  }).refine((value) => value.maxAgentDelayMs >= value.baseDelayMs),
  compaction: z.strictObject({
    enabled: z.boolean(),
    reserveTokens: z.int().min(0).max(1_000_000),
    keepRecentTokens: z.int().min(0).max(1_000_000),
  }),
  thinkingLevel: z.enum(WORKER_BINDING_THINKING_LEVELS),
});
export type WorkerBindingResources = z.infer<typeof workerBindingResourcesSchema>;

export interface WorkerBindingResourcesInput {
  readonly version: 1;
  readonly tools: {
    readonly worker: readonly WorkerBindingToolName[];
    readonly reviewer: readonly WorkerBindingReadOnlyToolName[];
  };
  readonly limits: WorkerBindingResources["limits"];
  readonly retry: WorkerBindingResources["retry"];
  readonly compaction: WorkerBindingResources["compaction"];
  readonly thinkingLevel: WorkerBindingThinkingLevel;
}

export const workerBindingModelSchema = z.strictObject({
  provider: z.string().regex(MODEL_TOKEN),
  providerName: safeString(256).nullable(),
  id: z.string().regex(MODEL_TOKEN),
  type: z.literal("chat"),
  name: safeString(256),
  reasoning: z.boolean(),
  input: z.array(z.literal("text")).length(1),
  baseUrl: safeString(4096).refine(supportedBaseUrl),
  api: z.enum(WORKER_BINDING_CHAT_APIS),
  contextWindow: z.int().min(1).max(10_000_000),
  maxTokens: z.int().min(1).max(10_000_000),
  cost: z.strictObject({
    input: nonNegativeFinite(),
    output: nonNegativeFinite(),
    cacheRead: nonNegativeFinite(),
    cacheWrite: nonNegativeFinite(),
  }),
});
export type WorkerBindingModel = z.infer<typeof workerBindingModelSchema>;

export interface WorkerBindingCostInput {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export interface WorkerBindingModelInput {
  readonly provider: string;
  readonly providerName: string | null;
  readonly id: string;
  readonly type: "chat";
  readonly name: string;
  readonly reasoning: boolean;
  readonly input: readonly WorkerBindingInputModality[];
  readonly baseUrl: string;
  readonly api: string;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly cost: WorkerBindingCostInput;
}

export const workerExecutionBindingSchema = z.strictObject({
  version: z.literal(1),
  resources: workerBindingResourcesSchema,
  model: workerBindingModelSchema,
});
export type WorkerExecutionBinding = z.infer<typeof workerExecutionBindingSchema>;

export interface WorkerExecutionBindingInput {
  readonly resources: WorkerBindingResourcesInput;
  readonly model: WorkerBindingModelInput;
}

/** Validates and returns one strict non-secret worker authorization binding. */
export function validateWorkerExecutionBinding(value: unknown): WorkerExecutionBinding {
  const parsed = workerExecutionBindingSchema.safeParse(value);
  if (!parsed.success) {
    throw new ProtocolError("INVALID_INPUT", "Invalid worker authorization binding");
  }
  return parsed.data;
}

/** Builds one validated binding from normalized resource and model fields. */
export function createWorkerExecutionBinding(
  input: WorkerExecutionBindingInput,
): WorkerExecutionBinding {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ProtocolError("INVALID_INPUT", "Invalid worker authorization binding");
  }
  return validateWorkerExecutionBinding({
    version: WORKER_BINDING_VERSION,
    resources: input.resources,
    model: input.model,
  });
}

function canonicalBindingText(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalBindingText(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalBindingText(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Compares two validated bindings independent of object property order. */
export function workerExecutionBindingsEqual(
  left: WorkerExecutionBinding,
  right: WorkerExecutionBinding,
): boolean {
  return canonicalBindingText(left) === canonicalBindingText(right);
}
