import { createHash } from "node:crypto";
import type {
  LoopContractView,
  LoopEvidenceSummary,
  LoopFailureReason,
  LoopInspectCommit,
  LoopInspectResult,
  LoopListResult,
  LoopLogEntry,
  LoopLogsResult,
  LoopPauseResult,
  LoopPreviewParams,
  LoopPreviewResult,
  LoopResumeResult,
  LoopStartParams,
  LoopStartResult,
  LoopStopResult,
  LoopSummary,
  LoopUsage,
} from "@looper/protocol";
import {
  confirmGoalStart,
  previewGoal,
  PreviewError,
  toContractView,
} from "./preview.js";
import { readWorkspaceFacts } from "./git/workspace.js";
import { redactBoundedText, redactText } from "./redaction.js";
import { loopStateMetadataKey, type StartGoalResult } from "./admission.js";
import { canonicalJson } from "./storage/receipts.js";
import type { Store } from "./storage/database.js";
import { StoreError } from "./storage/database.js";
import type { StoredEvent } from "./storage/events.js";
import {
  assertLoopConfigBinding,
  computeLoopConfigBinding,
  LoopBindingError,
  LoopModelError,
  LoopSecretError,
  loopBindingMetadataKey,
  parseLoopBinding,
  redactWithWorkerSecrets,
} from "./runner.js";
import type { LoopConfigBinding } from "./runner.js";
import type { GoalContract } from "@looper/core";

const IDENTIFIER = /^[a-zA-Z0-9._:-]{1,128}$/;
const MAX_LOOP_LIST = 100;
const MAX_LOOP_LOGS = 200;

export type LoopErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "CONFLICT"
  | "BLOCKED"
  | "UNAVAILABLE"
  | "INTERNAL";

export class LoopControlError extends Error {
  constructor(
    readonly code: LoopErrorCode,
    readonly reason: LoopFailureReason,
    message: string,
    readonly options: {
      readonly retryable?: boolean;
      readonly expectedRevision?: number;
      readonly currentRevision?: number;
    } = {},
  ) {
    super(message);
    this.name = "LoopControlError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokenize(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 12);
}

function safeMessage(value: unknown, fallback: string, home?: string): string {
  const raw = typeof value === "string" && value.length > 0 ? value : fallback;
  const redacted = home === undefined
    ? redactBoundedText(redactText(raw), { maxBytes: 1024 })
    : redactWithWorkerSecrets(home, raw, { maxBytes: 1024 });
  const cleaned = redacted.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return cleaned.length === 0 ? fallback : cleaned;
}

/**
 * Defense in depth at the daemon boundary: a YAML source must not be
 * combined with inline goal fields (or a plain source with raw content),
 * even for direct callers that bypass wire-schema validation.
 */
function assertLoopSourceShape(source: unknown): void {
  if (!isRecord(source)) return;
  if (source.kind === "yaml") {
    const mixed = Object.keys(source).some((field) => field !== "kind" && field !== "content");
    if (mixed) {
      throw new LoopControlError(
        "INVALID_INPUT",
        "INVALID_CONTRACT",
        "Contract source must use either YAML or inline fields, not both",
      );
    }
  } else if (source.kind === "plain" && Object.hasOwn(source, "content")) {
    throw new LoopControlError(
      "INVALID_INPUT",
      "INVALID_CONTRACT",
      "Contract source must use either YAML or inline fields, not both",
    );
  }
}

function failureMessage(reason: string, detail?: string): string {
  const base = `${reason}${detail === undefined || detail.length === 0 ? "" : `: ${detail}`}`;
  return safeMessage(base, reason);
}

function mapError(error: unknown): LoopControlError {
  if (error instanceof LoopControlError) return error;
  if (error instanceof LoopSecretError) {
    return new LoopControlError(
      "INVALID_INPUT",
      "SECRET_DETECTED",
      "SECRET_DETECTED: Contract contains credential-like content",
    );
  }
  if (error instanceof LoopBindingError) {
    return new LoopControlError(
      "INVALID_INPUT",
      "STALE_CONFIRMATION",
      failureMessage("STALE_CONFIRMATION", error.message),
    );
  }
  if (error instanceof PreviewError) {
    return new LoopControlError(
      "INVALID_INPUT",
      error.reason,
      failureMessage(error.reason, error.message),
    );
  }
  if (error instanceof LoopModelError) {
    return new LoopControlError(
      "INVALID_INPUT",
      "INVALID_MODEL",
      failureMessage("INVALID_MODEL", error.message),
    );
  }
  if (error instanceof StoreError) {
    if (error.code === "CONFLICT") {
      return new LoopControlError(
        "CONFLICT",
        "MUTATION_CONFLICT",
        "Mutation key was already used with a different payload",
      );
    }
    if (error.code === "INVALID_INPUT") {
      return new LoopControlError(
        "INVALID_INPUT",
        "INVALID_CONTRACT",
        safeMessage(error.message, "Invalid loop input"),
      );
    }
    return new LoopControlError("INTERNAL", "INTERNAL_ERROR", "Storage operation failed");
  }
  if (error instanceof Error && error.name === "WorkspaceError") {
    const reason = (error as Error & { reason?: string }).reason;
    if (reason === "COMMIT_NOT_FOUND" || reason === "INVALID_INPUT") {
      return new LoopControlError("INVALID_INPUT", "INVALID_BASE_SHA", "Selected base commit is invalid");
    }
    if (reason === "TOO_MANY_PATHS") {
      return new LoopControlError("INVALID_INPUT", "INVALID_EXCLUSIONS", "Too many dirty paths for preview");
    }
    return new LoopControlError(
      "INVALID_INPUT",
      "UNRESOLVED_SCOPE",
      safeMessage(error.message, "Project scope is unresolved"),
    );
  }
  return new LoopControlError("INTERNAL", "INTERNAL_ERROR", "Loop command failed");
}

function toLoopStartResult(result: StartGoalResult): LoopStartResult {
  return {
    loopId: result.loopId,
    runId: result.runId,
    revision: result.revision,
    contentDigest: result.contentDigest,
    desired: result.desired,
    observed: result.observed,
  };
}

interface StoredStartOutcome {
  readonly created: boolean;
  readonly result: StartGoalResult;
}

function unwrapStoredStart(value: unknown): StoredStartOutcome {
  if (isRecord(value) && isRecord(value.result) && typeof value.created === "boolean") {
    return value as unknown as StoredStartOutcome;
  }
  return { created: true, result: value as StartGoalResult };
}

export interface StartLoopOutcome {
  readonly result: LoopStartResult;
  readonly replayed: boolean;
  readonly created: boolean;
}

/** Resolves and validates a preview bound to fresh facts and current config. */
export async function previewLoopCommand(
  params: LoopPreviewParams,
  home: string,
  daemonConfigDigest: string,
): Promise<LoopPreviewResult> {
  try {
    if (typeof daemonConfigDigest !== "string" || !/^[0-9a-f]{64}$/.test(daemonConfigDigest)) {
      throw new LoopControlError(
        "INTERNAL",
        "INTERNAL_ERROR",
        "Daemon configuration binding is unavailable",
      );
    }
    assertLoopSourceShape(params.source);
    const facts = await readWorkspaceFacts(params.projectPath);
    const preview = previewGoal(params, facts);
    const binding = computeLoopConfigBinding(home, preview.contract, daemonConfigDigest);
    return { ...preview, configDigest: binding.configDigest };
  } catch (error) {
    throw mapError(error);
  }
}

/** Confirms a previewed goal and persists one logical run before any work. */
export async function startLoopCommand(
  store: Store,
  home: string,
  params: LoopStartParams,
  key: string,
  daemonConfigDigest: string,
): Promise<StartLoopOutcome> {
  const payload = { method: "loop.start", params };
  // Receipt-first: replay/conflict never runs mutable Git or resource checks.
  let existingReceipt;
  try {
    existingReceipt = store.readReceipt("loop.mutation", key);
  } catch (error) {
    throw mapError(error);
  }
  if (existingReceipt !== undefined) {
    let applied;
    try {
      applied = store.applyOnce("loop.mutation", key, payload, () => {
        throw new Error("Receipt replay must not execute start transition");
      });
    } catch (error) {
      throw mapError(error);
    }
    const stored = unwrapStoredStart(applied.result);
    return {
      result: toLoopStartResult(stored.result),
      replayed: true,
      created: false,
    };
  }
  assertLoopSourceShape(params.source);
  if (typeof daemonConfigDigest !== "string" || !/^[0-9a-f]{64}$/.test(daemonConfigDigest)) {
    throw new LoopControlError(
      "INTERNAL",
      "INTERNAL_ERROR",
      "Daemon configuration binding is unavailable",
    );
  }
  if (typeof params.configDigest !== "string" || !/^[0-9a-f]{64}$/.test(params.configDigest)) {
    throw new LoopControlError(
      "INVALID_INPUT",
      "STALE_CONFIRMATION",
      "STALE_CONFIRMATION: Explicit configuration confirmation is required",
    );
  }
  let contract: GoalContract;
  let binding: LoopConfigBinding;
  try {
    const facts = await readWorkspaceFacts(params.projectPath);
    contract = confirmGoalStart(params, facts).contract;
    binding = computeLoopConfigBinding(home, contract, daemonConfigDigest);
  } catch (error) {
    throw mapError(error);
  }
  if (params.configDigest !== binding.configDigest) {
    throw new LoopControlError(
      "INVALID_INPUT",
      "STALE_CONFIRMATION",
      "STALE_CONFIRMATION: Configuration changed since preview",
    );
  }
  const token = tokenize(`${key}\0${contract.contentDigest}`);
  const loopId = `loop-${token}`;
  const runId = `run-${token}`;
  const taskId = `task-${token}`;
  let applied;
  try {
    applied = store.applyOnce(
      "loop.mutation",
      key,
      payload,
      (ctx) => {
        const existing = ctx.getLoopByContract(
          contract.project.projectId,
          contract.contentDigest,
        );
        if (existing !== undefined) {
          const storedBinding = parseLoopBinding(
            ctx.getMetadata(loopBindingMetadataKey(existing.loopId)),
          );
          if (storedBinding === null || storedBinding.configDigest !== binding.configDigest) {
            throw new LoopControlError(
              "INVALID_INPUT",
              "STALE_CONFIRMATION",
              "STALE_CONFIRMATION: Configuration binding conflicts with the existing loop",
            );
          }
          const task = ctx.getTaskForLoop(existing.loopId);
          const run = task === undefined ? undefined : ctx.getRun(task.runId);
          if (task === undefined || run === undefined) {
            throw new Error("Existing loop run is missing");
          }
          const existingResult: StartGoalResult = {
            loopId: existing.loopId,
            runId: run.runId,
            taskId: task.taskId,
            revision: existing.revision,
            contentDigest: existing.contentDigest,
            desired: existing.desired,
            observed: existing.observed,
            loop: existing,
            run,
            task,
          };
          return { created: false, result: existingResult } satisfies StoredStartOutcome;
        }
        const started = ctx.startGoal({
          loopId,
          runId,
          taskId,
          actor: "user",
          contract,
          confirmedDigest: params.confirmedDigest,
          key,
        });
        ctx.setMetadata(
          loopBindingMetadataKey(started.loopId),
          canonicalJson({
            version: 1,
            configDigest: binding.configDigest,
            workerConfigDigest: binding.workerConfigDigest,
            daemonConfigDigest: binding.daemonConfigDigest,
          }),
        );
        return { created: true, result: started } satisfies StoredStartOutcome;
      },
    );
  } catch (error) {
    throw mapError(error);
  }
  const stored = unwrapStoredStart(applied.result);
  return {
    result: toLoopStartResult(stored.result),
    replayed: applied.replayed,
    created: applied.replayed ? false : stored.created,
  };
}

/** Rejects resume before mutation when execution config drifted after consent. */
export function assertLoopResumeBinding(
  store: Store,
  home: string,
  loopId: string,
  daemonConfigDigest: string,
): void {
  const loop = store.getLoop(loopId);
  if (loop === undefined) return;
  const contract = store.getContract(loopId, loop.contractRevision);
  if (contract === undefined) {
    throw new LoopControlError("INTERNAL", "INVALID_CONTRACT", "Loop contract is missing");
  }
  try {
    assertLoopConfigBinding(store, home, loopId, contract.contract, daemonConfigDigest);
  } catch (error) {
    throw mapError(error);
  }
}

export interface LoopControlCommand {
  readonly method: "pause" | "resume" | "stop";
  readonly loopId: string;
  readonly expectedRevision: number;
  readonly emergency?: boolean;
}

/** Result of one idempotent control mutation, including receipt replay state. */
export interface ControlLoopOutcome<
  R extends LoopPauseResult | LoopResumeResult | LoopStopResult =
    LoopPauseResult | LoopResumeResult | LoopStopResult,
> {
  readonly result: R;
  readonly replayed: boolean;
  readonly created: boolean;
}

export interface ControlLoopOptions {
  /** Runs only for a new mutation, after receipt replay/conflict checks. */
  readonly beforeNew?: () => void;
}

/** Persists one idempotent control mutation and returns the original receipt state. */
export function controlLoopCommandWithOutcome(
  store: Store,
  command: { readonly method: "pause"; readonly loopId: string; readonly expectedRevision: number },
  key: string,
  options?: ControlLoopOptions,
): ControlLoopOutcome<LoopPauseResult>;
export function controlLoopCommandWithOutcome(
  store: Store,
  command: { readonly method: "resume"; readonly loopId: string; readonly expectedRevision: number },
  key: string,
  options?: ControlLoopOptions,
): ControlLoopOutcome<LoopResumeResult>;
export function controlLoopCommandWithOutcome(
  store: Store,
  command: {
    readonly method: "stop";
    readonly loopId: string;
    readonly expectedRevision: number;
    readonly emergency?: boolean;
  },
  key: string,
  options?: ControlLoopOptions,
): ControlLoopOutcome<LoopStopResult>;
export function controlLoopCommandWithOutcome(
  store: Store,
  command: LoopControlCommand,
  key: string,
  options?: ControlLoopOptions,
): ControlLoopOutcome;
export function controlLoopCommandWithOutcome(
  store: Store,
  command: LoopControlCommand,
  key: string,
  options: ControlLoopOptions = {},
): ControlLoopOutcome {
  const emergency = command.method === "stop" ? command.emergency === true : false;
  const payload = {
    method: `loop.${command.method}`,
    params: {
      loopId: command.loopId,
      expectedRevision: command.expectedRevision,
      ...(command.method === "stop" ? { emergency } : {}),
    },
  };
  let existingReceipt;
  try {
    existingReceipt = store.readReceipt("loop.mutation", key);
  } catch (error) {
    throw mapError(error);
  }
  if (existingReceipt !== undefined) {
    let applied;
    try {
      applied = store.applyOnce("loop.mutation", key, payload, () => {
        throw new Error("Receipt replay must not execute control transition");
      });
    } catch (error) {
      throw mapError(error);
    }
    return {
      result: applied.result as LoopPauseResult | LoopResumeResult | LoopStopResult,
      replayed: true,
      created: false,
    };
  }
  try {
    options.beforeNew?.();
  } catch (error) {
    throw mapError(error);
  }
  let applied;
  try {
    applied = store.applyOnce(
      "loop.mutation",
      key,
      payload,
      (ctx) => {
        const current = ctx.getLoop(command.loopId);
        if (current === undefined) {
          throw new LoopControlError("NOT_FOUND", "LOOP_NOT_FOUND", "Loop was not found");
        }
        if (current.revision !== command.expectedRevision) {
          throw new LoopControlError(
            "CONFLICT",
            "REVISION_CONFLICT",
            `REVISION_CONFLICT: expected ${command.expectedRevision}, current ${current.revision}`,
            {
              expectedRevision: command.expectedRevision,
              currentRevision: current.revision,
            },
          );
        }
        const event = command.method === "pause"
          ? {
            type: "control.pause" as const,
            actor: "user" as const,
            expectedRevision: command.expectedRevision,
          }
          : command.method === "resume"
            ? {
              type: "control.resume" as const,
              actor: "user" as const,
              expectedRevision: command.expectedRevision,
            }
            : {
              type: "control.stop" as const,
              actor: "user" as const,
              expectedRevision: command.expectedRevision,
              emergency,
            };
        const transition = ctx.transitionLoop({ loopId: command.loopId, event });
        if (!transition.accepted) {
          const reason = transition.reason;
          if (reason === "REVISION_CONFLICT") {
            throw new LoopControlError(
              "CONFLICT",
              reason,
              `REVISION_CONFLICT: expected ${command.expectedRevision}, current ${transition.currentRevision}`,
              {
                expectedRevision: command.expectedRevision,
                currentRevision: transition.currentRevision,
              },
            );
          }
          const code: LoopErrorCode = reason === "BLOCKED"
            ? "BLOCKED"
            : reason.startsWith("ALREADY_") || reason === "STOP_OVERRIDES_PAUSE" ||
                reason === "RESUME_AFTER_STOP" || reason === "PAUSE_REQUESTED"
              ? "CONFLICT"
              : "INVALID_INPUT";
          throw new LoopControlError(
            code,
            reason,
            failureMessage(reason, transition.detail),
            { currentRevision: transition.currentRevision },
          );
        }
        if (command.method === "stop" && emergency) {
          ctx.revokeActiveLease(command.loopId);
        }
        return {
          loopId: command.loopId,
          revision: transition.loop.revision,
          desired: transition.loop.desired,
          observed: transition.loop.observed,
          ...(command.method === "stop" ? { emergency } : {}),
        };
      },
    );
  } catch (error) {
    throw mapError(error);
  }
  const result = applied.result as LoopPauseResult | LoopResumeResult | LoopStopResult;
  return {
    result,
    replayed: applied.replayed,
    created: applied.replayed ? false : true,
  };
}

/** Persists one idempotent control mutation and returns the accepted state. */
export function controlLoopCommand(
  store: Store,
  command: { readonly method: "pause"; readonly loopId: string; readonly expectedRevision: number },
  key: string,
): LoopPauseResult;
export function controlLoopCommand(
  store: Store,
  command: { readonly method: "resume"; readonly loopId: string; readonly expectedRevision: number },
  key: string,
): LoopResumeResult;
export function controlLoopCommand(
  store: Store,
  command: {
    readonly method: "stop";
    readonly loopId: string;
    readonly expectedRevision: number;
    readonly emergency?: boolean;
  },
  key: string,
): LoopStopResult;
export function controlLoopCommand(
  store: Store,
  command: LoopControlCommand,
  key: string,
): LoopPauseResult | LoopResumeResult | LoopStopResult;
export function controlLoopCommand(
  store: Store,
  command: LoopControlCommand,
  key: string,
): LoopPauseResult | LoopResumeResult | LoopStopResult {
  const outcome = controlLoopCommandWithOutcome(store, command, key);
  if (command.method === "pause") return outcome.result as LoopPauseResult;
  if (command.method === "resume") return outcome.result as LoopResumeResult;
  return outcome.result as LoopStopResult;
}

function loopExtras(store: Store, loopId: string): Record<string, unknown> {
  const raw = store.getMetadata(loopStateMetadataKey(loopId));
  if (raw === undefined) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function loopStopView(
  extras: Record<string, unknown>,
  home?: string,
): { readonly emergency: boolean; readonly reason?: string } | null {
  if (!isRecord(extras.stop) || typeof extras.stop.emergency !== "boolean") return null;
  return {
    emergency: extras.stop.emergency,
    ...(typeof extras.stop.reason === "string" && extras.stop.reason.length > 0
      ? { reason: safeMessage(extras.stop.reason, "Stop requested", home) }
      : {}),
  };
}

function loopBlockedReason(extras: Record<string, unknown>, home?: string): string | null {
  if (!isRecord(extras.blocked) || typeof extras.blocked.reason !== "string") return null;
  return safeMessage(extras.blocked.reason, "Blocked", home);
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function redactObservation(home: string | undefined, value: string, maxBytes: number): string {
  const redacted = home === undefined
    ? redactBoundedText(redactText(value), { maxBytes })
    : redactWithWorkerSecrets(home, value, { maxBytes });
  return redacted.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ").slice(0, maxBytes);
}

function redactContractView(view: LoopContractView, home?: string): LoopContractView {
  const secretError = (): LoopControlError => new LoopControlError(
    "INVALID_INPUT",
    "SECRET_DETECTED",
    "Stored contract contains credential-like content",
  );
  const strict = (value: string): string => {
    const redacted = home === undefined
      ? redactText(value)
      : redactWithWorkerSecrets(home, value, { maxBytes: 4096 });
    if (redacted !== value) throw secretError();
    return value;
  };
  const textual = (value: string, maxBytes: number): string => {
    const redacted = home === undefined
      ? redactText(value)
      : redactWithWorkerSecrets(home, value, { maxBytes: maxBytes * 2 + 64 });
    if (redacted === value) return value;
    const cleaned = redacted.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ").slice(0, maxBytes);
    return cleaned.length === 0 ? "redacted" : cleaned;
  };
  return {
    revision: view.revision,
    source: view.source,
    goal: textual(view.goal, 4096),
    acceptance: view.acceptance.map((item) => ({
      id: strict(item.id),
      statement: textual(item.statement, 1024),
    })),
    requiredAcceptanceIds: view.requiredAcceptanceIds.map((id) => strict(id)),
    checks: view.checks.map((check) => ({
      id: strict(check.id),
      argv: check.argv.map((arg) => textual(arg, 1024)),
      timeoutMs: check.timeoutMs,
    })),
    review: {
      path: strict(view.review.path) as "independent",
      required: view.review.required,
    },
    policy: {
      mode: strict(view.policy.mode) as "goal",
      delivery: strict(view.policy.delivery) as "local",
    },
    limits: view.limits,
    model: {
      provider: strict(view.model.provider),
      model: strict(view.model.model),
    },
    project: {
      projectId: strict(view.project.projectId),
      root: textual(view.project.root, 4096),
    },
    baseSha: strict(view.baseSha),
    excludedDirtyPaths: view.excludedDirtyPaths.map((path) => textual(path, 1024)),
    contentDigest: strict(view.contentDigest),
  };
}

/** Lists persisted loops with explicit wire truncation. */
export function listLoopCommand(
  store: Store,
  params: { readonly projectId?: string; readonly limit?: number },
  home?: string,
): LoopListResult {
  const limit = params.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LOOP_LIST) {
    throw new LoopControlError("INVALID_INPUT", "INVALID_CONTRACT", "Invalid list limit");
  }
  const page = store.listLoopsForWire(params.projectId, limit);
  const loops: LoopSummary[] = [];
  for (const loop of page.loops) {
    const contract = store.getContract(loop.loopId, loop.contractRevision);
    if (contract === undefined) {
      throw new LoopControlError("INTERNAL", "INTERNAL_ERROR", "Loop contract is missing");
    }
    loops.push({
      loopId: loop.loopId,
      projectId: loop.projectId,
      projectRoot: redactObservation(home, loop.projectRoot, 4096),
      goal: redactObservation(home, contract.contract.goal, 4096),
      revision: loop.revision,
      contractRevision: loop.contractRevision,
      contentDigest: loop.contentDigest,
      desired: loop.desired,
      observed: loop.observed,
      lastSequence: store.health().lastSequence,
    });
  }
  return {
    loops,
    lastSequence: store.health().lastSequence,
    truncated: page.truncated,
  };
}

function evidenceSummary(record: {
  readonly evidenceId: string;
  readonly contractRevision: number;
  readonly contentDigest: string;
  readonly subjectDigest: string;
  readonly current: boolean;
  readonly complete: boolean;
  readonly decision: "passed" | "failed";
}): LoopEvidenceSummary {
  return {
    id: record.evidenceId,
    contractRevision: record.contractRevision,
    contentDigest: record.contentDigest,
    subjectDigest: record.subjectDigest,
    current: record.current,
    complete: record.complete,
    decision: record.decision,
  };
}

/** Returns the current durable observation of one loop. */
export function inspectLoopCommand(
  store: Store,
  params: { readonly loopId: string },
  home?: string,
): LoopInspectResult {
  const loop = store.getLoop(params.loopId);
  if (loop === undefined) {
    throw new LoopControlError("NOT_FOUND", "LOOP_NOT_FOUND", "Loop was not found");
  }
  const contractRecord = store.getContract(loop.loopId, loop.contractRevision);
  if (contractRecord === undefined) {
    throw new LoopControlError("INTERNAL", "INTERNAL_ERROR", "Loop contract is missing");
  }
  const extras = loopExtras(store, loop.loopId);
  const workspace = store.getLatestWorkspaceForLoop(loop.loopId);
  const checkpoint = workspace === undefined
    ? undefined
    : store.getActiveCheckpoint(workspace.workspaceId);
  const outboxPage = store.listOutboxForLoop(loop.loopId, {
    limit: 65,
    includeReconciled: false,
  });
  const fencedEffects = Array.isArray(extras.fencedEffects)
    ? extras.fencedEffects.filter((item): item is string => typeof item === "string")
    : [];
  const combinedPending = uniqueSorted([
    ...outboxPage.intents.map((intent) => intent.key),
    ...(checkpoint?.pendingEffects ?? []),
    ...fencedEffects,
  ]);
  const pendingEffectsTruncated = outboxPage.hasMore ||
    outboxPage.intents.length > 64 || combinedPending.length > 64;
  const pendingEffects = combinedPending.slice(0, 64);
  const evidenceList = store.listEvidence({ loopId: loop.loopId }, 500);
  const latest = evidenceList.length === 0 ? undefined : evidenceList[evidenceList.length - 1];
  const commits = store.listCommitOperations({ loopId: loop.loopId }, 500);
  const latestCommit = commits.length === 0 ? undefined : commits[commits.length - 1];
  const totals = store.getLedgerTotals({ loopId: loop.loopId });
  const usage: LoopUsage = {
    attempts: totals.spent.attempts,
    iterations: totals.spent.iterations,
    toolCalls: totals.spent.toolCalls,
    durationMs: totals.spent.durationMs,
    costMicros: totals.spent.costMicros,
  };
  const commit: LoopInspectCommit | null = latestCommit === undefined
    ? null
    : {
      operationId: latestCommit.operationId,
      status: latestCommit.status,
      branchRef: latestCommit.branchRef,
      ...(latestCommit.commitSha === undefined ? {} : { commitSha: latestCommit.commitSha }),
      ...(latestCommit.status === "committed"
        ? { changed: true }
        : latestCommit.status === "unchanged"
          ? { changed: false }
          : {}),
    };
  return {
    loopId: loop.loopId,
    project: {
      projectId: loop.projectId,
      root: redactObservation(home, loop.projectRoot, 4096),
    },
    contract: redactContractView(toContractView(contractRecord.contract), home),
    revision: loop.revision,
    desired: loop.desired,
    observed: loop.observed,
    usage,
    latestEvidence: latest === undefined ? null : evidenceSummary(latest),
    pendingEffects,
    pendingEffectsTruncated,
    stop: loopStopView(extras, home),
    blockedReason: loopBlockedReason(extras, home),
    lastSequence: store.health().lastSequence,
    workspace: workspace === undefined
      ? null
      : {
        workspaceId: workspace.workspaceId,
        branchRef: workspace.branchRef,
        status: workspace.status,
      },
    commit,
  };
}

function eventSummary(event: StoredEvent): string {
  const data = isRecord(event.data) ? event.data : {};
  const field = (key: string): string | undefined =>
    typeof data[key] === "string" ? data[key] as string : undefined;
  const flag = (key: string): boolean => data[key] === true;
  switch (event.type) {
    case "goal.confirmed":
      return `Goal confirmed (loop ${field("loopId") ?? event.causationId ?? "unknown"}, base ${(field("baseSha") ?? "").slice(0, 12)})`;
    case "attempt.reserved":
      return `Attempt ${field("role") ?? "worker"} ${field("attemptId") ?? "unknown"} reserved at epoch ${String(data.epoch ?? "")}`;
    case "attempt.cancelled":
      return `Attempt ${field("attemptId") ?? "unknown"} cancelled`;
    case "worker.handoff":
      return `Worker handoff recorded for ${field("attemptId") ?? "unknown"} (candidate ${(field("candidateDigest") ?? "").slice(0, 12)})`;
    case "checkpoint.committed":
      return `Checkpoint ${field("kind") ?? "checkpoint"} ${field("checkpointId") ?? "unknown"} committed`;
    case "evidence.recorded":
      return `Evidence ${field("evidenceId") ?? "unknown"} ${field("decision") ?? "recorded"}${field("reason") ? ` (${field("reason")})` : ""}`;
    case "commit.journaled":
      return `Commit operation ${field("operationId") ?? "unknown"} journaled`;
    case "commit.committed":
      return `Committed ${field("commitSha") ?? "change"} on ${field("branchRef") ?? "local branch"}`;
    case "commit.unchanged":
      return `Verified unchanged tree for ${field("evidenceId") ?? "candidate"}; no empty commit`;
    case "commit.blocked":
    case "commit.uncertain":
      return `Commit ${event.type.slice("commit.".length)}: ${field("reason") ?? "blocked"}`;
    case "goal.pauseRequested":
      return "Pause requested";
    case "goal.paused":
      return "Pause effective";
    case "goal.resumed":
      return "Loop resumed";
    case "goal.stopRequested":
      return `Stop requested${flag("emergency") ? " (emergency)" : ""}`;
    case "goal.stopped":
      return "Stop reconciled";
    case "goal.blocked":
    case "loop.interrupted":
      return `Blocked: ${field("reason") ?? "reconciliation required"}`;
    case "goal.completed":
      return `Goal completed with evidence ${field("evidenceId") ?? "unknown"}`;
    case "lease.released":
      return `Lease ${field("leaseId") ?? "unknown"} released`;
    case "lease.revoked":
      return `Lease ${field("leaseId") ?? "unknown"} revoked`;
    case "usage.settled":
    case "usage.reconciled":
      return `Usage ${event.type.slice("usage.".length)} for ${field("attemptId") ?? "attempt"}`;
    default:
      return `Event ${event.type}`;
  }
}

/** Reads bounded, redacted event entries attributed to one loop. */
export function readLoopLogsCommand(
  store: Store,
  params: { readonly loopId: string; readonly cursor?: number; readonly limit?: number },
  home?: string,
): LoopLogsResult {
  const loop = store.getLoop(params.loopId);
  if (loop === undefined) {
    throw new LoopControlError("NOT_FOUND", "LOOP_NOT_FOUND", "Loop was not found");
  }
  const limit = params.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LOOP_LOGS) {
    throw new LoopControlError("INVALID_INPUT", "INVALID_EVENT", "Invalid logs limit");
  }
  const cursor = params.cursor ?? 0;
  if (!Number.isSafeInteger(cursor) || cursor < 0) {
    throw new LoopControlError("INVALID_INPUT", "INVALID_EVENT", "Invalid logs cursor");
  }
  const page = store.readEvents(cursor, limit);
  const entries: LoopLogEntry[] = [];
  for (const event of page.events) {
    const dataLoop = isRecord(event.data) && typeof event.data.loopId === "string"
      ? event.data.loopId
      : undefined;
    if (dataLoop !== loop.loopId && event.correlationId !== loop.loopId &&
        event.causationId !== loop.loopId) {
      continue;
    }
    if (!IDENTIFIER.test(event.type) || !IDENTIFIER.test(event.correlationId)) continue;
    const summary = safeMessage(eventSummary(event), "Loop event", home).slice(0, 512);
    const type = redactObservation(home, event.type, 128);
    const correlationId = redactObservation(home, event.correlationId, 128);
    const causationId = event.causationId === undefined
      ? undefined
      : redactObservation(home, event.causationId, 128);
    entries.push({
      sequence: event.sequence,
      type: IDENTIFIER.test(type) ? type : "redacted",
      timestamp: event.timestamp,
      correlationId: IDENTIFIER.test(correlationId) ? correlationId : "redacted",
      ...(causationId === undefined
        ? {}
        : { causationId: IDENTIFIER.test(causationId) ? causationId : "redacted" }),
      summary,
    });
    if (entries.length >= limit) break;
  }
  return {
    entries,
    nextCursor: page.nextCursor,
    lastSequence: page.lastSequence,
  };
}
