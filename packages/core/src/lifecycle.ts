import type { EffectDescription } from "./effects.js";
import { describeEffect } from "./effects.js";
import {
  amendGoalContract,
  ContractError,
  type GoalContract,
  type GoalContractInput,
} from "./contract.js";

const IDENTIFIER = /^[a-zA-Z0-9._:-]{1,128}$/;
const LOOP_ID = /^[a-zA-Z0-9._:-]{1,96}$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const CONTENT_DIGEST = /^[0-9a-f]{64}$/;
const CONTROL_TEXT = /[\x00-\x1f\x7f]/;
const EVIDENCE_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

export const GOAL_DESIRED_STATES = [
  "pending", "running", "paused", "stopped", "completed",
] as const;
export type GoalDesiredState = (typeof GOAL_DESIRED_STATES)[number];

export const GOAL_OBSERVED_STATES = [
  "draft", "active", "waiting", "pausing", "paused", "blocked", "stopping", "stopped", "completed",
] as const;
export type GoalObservedState = (typeof GOAL_OBSERVED_STATES)[number];

export type GoalActor = "user" | "agent" | "system";
export type GoalWaitReason = "timer" | "empty_backlog" | "budget_window";

export interface GoalWaiting {
  readonly reason: GoalWaitReason;
  readonly wakeCondition: string;
}

export interface GoalConfirmation {
  readonly actor: "user";
  readonly contentDigest: string;
  readonly key?: string;
}

export interface GoalCandidate {
  readonly attemptId: string;
  readonly candidateDigest: string;
  readonly claimedSuccess: boolean;
}

export interface GoalCompletion {
  readonly evidenceId: string;
  readonly contractRevision: number;
  readonly contentDigest: string;
  readonly subjectDigest: string;
  readonly baseSha: string;
}

export interface GoalState {
  readonly loopId: string;
  readonly revision: number;
  readonly contract: GoalContract;
  readonly desired: GoalDesiredState;
  readonly observed: GoalObservedState;
  readonly confirmation?: GoalConfirmation;
  readonly waiting?: GoalWaiting;
  readonly blocked?: { readonly reason: string };
  readonly stop?: { readonly emergency: boolean; readonly requestedBy: GoalActor };
  readonly candidate?: GoalCandidate;
  readonly lastEvidence?: GoalEvidenceSummary;
  readonly completion?: GoalCompletion;
  readonly fencedEffects: readonly string[];
}

export interface GoalEvidenceSummary {
  readonly id: string;
  readonly contractRevision: number;
  readonly contentDigest: string;
  readonly subjectDigest: string;
  readonly current: boolean;
  readonly complete: boolean;
  readonly decision: "passed" | "failed";
}

export interface GoalCheckEvidence {
  readonly id: string;
  readonly status: "passed" | "failed" | "timeout" | "missing" | "skipped";
  readonly complete: boolean;
}

export interface GoalAcceptanceEvidence {
  readonly id: string;
  readonly passed: boolean;
  readonly complete?: boolean;
}

export interface GoalReviewEvidence {
  readonly independent: boolean;
  readonly reviewerId: string;
  readonly verdict: "approved" | "rejected" | "inconclusive";
  readonly complete: boolean;
}

export interface GoalEvidence {
  readonly id: string;
  readonly loopId: string;
  readonly source: "daemon" | "worker" | "agent" | "user";
  readonly contractRevision: number;
  readonly contentDigest: string;
  readonly baseSha: string;
  readonly subjectDigest: string;
  readonly current: boolean;
  readonly complete: boolean;
  readonly checks: readonly GoalCheckEvidence[];
  readonly acceptance: readonly GoalAcceptanceEvidence[];
  readonly review?: GoalReviewEvidence | null;
}

export interface GoalConfirmEvent {
  readonly type: "goal.confirm";
  readonly actor: GoalActor;
  readonly expectedRevision: number;
  readonly confirmedDigest: string;
  readonly key?: string;
}

export interface GoalAmendEvent {
  readonly type: "contract.amend";
  readonly actor: GoalActor;
  readonly expectedRevision: number;
  readonly expectedContractRevision: number;
  readonly draft: GoalContractInput;
}

export interface GoalPauseEvent {
  readonly type: "control.pause";
  readonly actor: GoalActor;
  readonly expectedRevision: number;
}

export interface GoalResumeEvent {
  readonly type: "control.resume";
  readonly actor: GoalActor;
  readonly expectedRevision: number;
}

export interface GoalStopEvent {
  readonly type: "control.stop";
  readonly actor: GoalActor;
  readonly expectedRevision: number;
  readonly emergency?: boolean;
}

export interface GoalDrainedEvent {
  readonly type: "run.drained";
  readonly expectedRevision: number;
}

export interface GoalStopReconciledEvent {
  readonly type: "goal.stopReconciled";
  readonly expectedRevision: number;
  readonly fencedEffects?: readonly string[];
}

export interface GoalWaitEvent {
  readonly type: "goal.wait";
  readonly expectedRevision: number;
  readonly reason: GoalWaitReason;
  readonly wakeCondition: string;
}

export interface GoalWakeEvent {
  readonly type: "goal.wake";
  readonly expectedRevision: number;
}

export interface GoalBlockEvent {
  readonly type: "goal.block";
  readonly actor: "daemon" | "system";
  readonly expectedRevision: number;
  readonly reason: string;
}

export interface GoalResolveEvent {
  readonly type: "goal.resolve";
  readonly actor: "user" | "system";
  readonly expectedRevision: number;
  readonly resolution?: string;
}

export interface GoalHandoffEvent {
  readonly type: "worker.handoff";
  readonly expectedRevision: number;
  readonly attemptId: string;
  readonly claimedSuccess: boolean;
  readonly candidateDigest: string;
}

export interface GoalVerificationEvent {
  readonly type: "verification.recorded";
  readonly expectedRevision: number;
  readonly evidence?: GoalEvidence | null;
}

export type GoalEvent =
  | GoalConfirmEvent
  | GoalAmendEvent
  | GoalPauseEvent
  | GoalResumeEvent
  | GoalStopEvent
  | GoalDrainedEvent
  | GoalStopReconciledEvent
  | GoalWaitEvent
  | GoalWakeEvent
  | GoalBlockEvent
  | GoalResolveEvent
  | GoalHandoffEvent
  | GoalVerificationEvent;

export type GoalFactType =
  | "goal.confirmed"
  | "contract.amended"
  | "goal.pauseRequested"
  | "goal.resumed"
  | "goal.stopRequested"
  | "goal.paused"
  | "goal.stopped"
  | "goal.waiting"
  | "goal.woken"
  | "goal.blocked"
  | "goal.resolved"
  | "candidate.handoff"
  | "goal.completed";

export interface GoalFact {
  readonly type: GoalFactType;
  readonly loopId: string;
  readonly revision: number;
  readonly contractRevision: number;
  readonly contentDigest: string;
  readonly evidenceId?: string;
  readonly attemptId?: string;
  readonly emergency?: boolean;
}

export type GoalEffectKind =
  | "admission.activate"
  | "admission.suspend"
  | "admission.resume"
  | "admission.cancel"
  | "lease.revoke"
  | "worker.interrupt"
  | "verification.request";

export type GoalRejectionReason =
  | "INVALID_EVENT"
  | "UNAUTHORIZED_ACTOR"
  | "UNAUTHORIZED_CONTRACT_CHANGE"
  | "INVALID_CONTRACT_CHANGE"
  | "REVISION_CONFLICT"
  | "STALE_CONFIRMATION"
  | "ALREADY_CONFIRMED"
  | "NOT_ACTIVE"
  | "INVALID_TRANSITION"
  | "STOP_OVERRIDES_PAUSE"
  | "STOP_OVERRIDES_COMPLETION"
  | "STOP_OVERRIDES_WAKEUP"
  | "PAUSE_OVERRIDES_WAKEUP"
  | "PAUSE_REQUESTED"
  | "RESUME_AFTER_STOP"
  | "ALREADY_PAUSED"
  | "ALREADY_RUNNING"
  | "ALREADY_STOPPED"
  | "ALREADY_COMPLETED"
  | "BLOCKED"
  | "DUPLICATE_COMPLETION"
  | "MISSING_EVIDENCE"
  | "INVALID_EVIDENCE"
  | "UNTRUSTED_EVIDENCE"
  | "MISSING_CANDIDATE"
  | "CONTRACT_REVISION_MISMATCH"
  | "STALE_EVIDENCE"
  | "INCOMPLETE_EVIDENCE"
  | "EMPTY_EVIDENCE"
  | "MISSING_CHECK_EVIDENCE"
  | "FAILED_CHECK"
  | "MISSING_ACCEPTANCE_EVIDENCE"
  | "UNMET_ACCEPTANCE"
  | "MISSING_REVIEW"
  | "NON_INDEPENDENT_REVIEW"
  | "INCOMPLETE_REVIEW"
  | "REVIEW_REJECTED";

export interface GoalTransition {
  readonly accepted: boolean;
  readonly state: GoalState;
  readonly reason?: GoalRejectionReason;
  readonly detail?: string;
  readonly facts: readonly GoalFact[];
  readonly effects: readonly EffectDescription[];
}

const EMPTY_FACTS: readonly GoalFact[] = Object.freeze([]);
const EMPTY_EFFECTS: readonly EffectDescription[] = Object.freeze([]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER.test(value);
}

function isSafeText(value: unknown, max: number, pattern = CONTROL_TEXT): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !pattern.test(value);
}

function reject(
  state: GoalState,
  reason: GoalRejectionReason,
  detail?: string,
): GoalTransition {
  return Object.freeze({
    accepted: false,
    state,
    reason,
    ...(detail === undefined ? {} : { detail }),
    facts: EMPTY_FACTS,
    effects: EMPTY_EFFECTS,
  });
}

function checkExpectedRevision(
  state: GoalState,
  event: Record<string, unknown>,
): GoalTransition | undefined {
  if (
    !Number.isSafeInteger(event.expectedRevision) || (event.expectedRevision as number) < 0
  ) {
    return reject(state, "INVALID_EVENT");
  }
  if (event.expectedRevision !== state.revision) return reject(state, "REVISION_CONFLICT");
  return undefined;
}

function makeEffect(
  state: GoalState,
  kind: GoalEffectKind,
  payload: Record<string, unknown>,
): EffectDescription {
  const revision = state.revision + 1;
  return describeEffect({
    key: `${state.loopId}.r${revision}.${kind}`,
    kind,
    payload: Object.freeze(payload),
  });
}

function commit(
  state: GoalState,
  patch: Partial<GoalState>,
  type: GoalFactType,
  extra: Partial<GoalFact>,
  effects: readonly EffectDescription[],
): GoalTransition {
  const revision = state.revision + 1;
  const next = Object.freeze({
    ...state,
    ...patch,
    revision,
  }) as GoalState;
  const fact = Object.freeze({
    type,
    loopId: state.loopId,
    revision,
    contractRevision: next.contract.revision,
    contentDigest: next.contract.contentDigest,
    ...extra,
  }) as GoalFact;
  return Object.freeze({
    accepted: true,
    state: next,
    facts: Object.freeze([fact]),
    effects: Object.freeze([...effects]),
  });
}

function precedenceReject(
  state: GoalState,
  verification: boolean,
): GoalRejectionReason | undefined {
  if (state.observed === "completed") {
    return verification ? "DUPLICATE_COMPLETION" : "ALREADY_COMPLETED";
  }
  if (state.desired === "stopped" || state.observed === "stopping" || state.observed === "stopped") {
    return "STOP_OVERRIDES_COMPLETION";
  }
  if (state.desired === "paused" || state.observed === "pausing" || state.observed === "paused") {
    return "PAUSE_REQUESTED";
  }
  if (state.observed === "draft") return "NOT_ACTIVE";
  if (state.observed === "blocked") return "BLOCKED";
  return undefined;
}

function validateFencedEffects(value: unknown): readonly string[] | undefined {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > 64) return undefined;
  const keys: string[] = [];
  for (const item of value) {
    if (!isIdentifier(item)) return undefined;
    if (!keys.includes(item)) keys.push(item);
  }
  return Object.freeze(keys);
}

function validateEvidenceShape(
  state: GoalState,
  value: unknown,
): { ok: true; evidence: GoalEvidence } | { ok: false; reason: GoalRejectionReason } {
  if (value === undefined || value === null) return { ok: false, reason: "MISSING_EVIDENCE" };
  if (!isRecord(value)) return { ok: false, reason: "INVALID_EVIDENCE" };
  if (value.source !== "daemon" && value.source !== "worker" &&
      value.source !== "agent" && value.source !== "user") {
    return { ok: false, reason: "INVALID_EVIDENCE" };
  }
  if (value.source !== "daemon") return { ok: false, reason: "UNTRUSTED_EVIDENCE" };
  if (!isIdentifier(value.id) || value.loopId !== state.loopId) {
    return { ok: false, reason: "INVALID_EVIDENCE" };
  }
  if (!Number.isSafeInteger(value.contractRevision) ||
      typeof value.contentDigest !== "string" ||
      value.contractRevision !== state.contract.revision ||
      value.contentDigest !== state.contract.contentDigest) {
    return { ok: false, reason: "CONTRACT_REVISION_MISMATCH" };
  }
  if (typeof value.baseSha !== "string" || !OBJECT_ID.test(value.baseSha) ||
      typeof value.subjectDigest !== "string" || !OBJECT_ID.test(value.subjectDigest) ||
      typeof value.current !== "boolean" || typeof value.complete !== "boolean") {
    return { ok: false, reason: "INVALID_EVIDENCE" };
  }
  if (!value.current) return { ok: false, reason: "STALE_EVIDENCE" };
  if (value.baseSha !== state.contract.baseSha) return { ok: false, reason: "STALE_EVIDENCE" };
  if (state.candidate === undefined) return { ok: false, reason: "MISSING_CANDIDATE" };
  if (value.subjectDigest !== state.candidate.candidateDigest) {
    return { ok: false, reason: "STALE_EVIDENCE" };
  }
  if (!value.complete) return { ok: false, reason: "INCOMPLETE_EVIDENCE" };
  if (!Array.isArray(value.checks)) return { ok: false, reason: "INVALID_EVIDENCE" };
  if (!Array.isArray(value.acceptance)) return { ok: false, reason: "INVALID_EVIDENCE" };

  const checks = new Map<string, GoalCheckEvidence>();
  for (const item of value.checks) {
    if (!isRecord(item) || !isIdentifier(item.id) || typeof item.complete !== "boolean") {
      return { ok: false, reason: "INVALID_EVIDENCE" };
    }
    if (!["passed", "failed", "timeout", "missing", "skipped"].includes(item.status as string)) {
      return { ok: false, reason: "INVALID_EVIDENCE" };
    }
    if (checks.has(item.id)) return { ok: false, reason: "INVALID_EVIDENCE" };
    checks.set(item.id, {
      id: item.id,
      status: item.status as GoalCheckEvidence["status"],
      complete: item.complete,
    });
  }
  if (value.checks.length === 0) return { ok: false, reason: "EMPTY_EVIDENCE" };
  for (const required of state.contract.checks) {
    const check = checks.get(required.id);
    if (check === undefined) return { ok: false, reason: "MISSING_CHECK_EVIDENCE" };
    if (check.status !== "passed") return { ok: false, reason: "FAILED_CHECK" };
    if (!check.complete) return { ok: false, reason: "INCOMPLETE_EVIDENCE" };
  }
  for (const check of checks.values()) {
    if (check.status !== "passed") return { ok: false, reason: "FAILED_CHECK" };
    if (!check.complete) return { ok: false, reason: "INCOMPLETE_EVIDENCE" };
  }

  const acceptance = new Map<string, GoalAcceptanceEvidence>();
  for (const item of value.acceptance) {
    if (!isRecord(item) || !isIdentifier(item.id) || typeof item.passed !== "boolean") {
      return { ok: false, reason: "INVALID_EVIDENCE" };
    }
    if (item.complete !== undefined && typeof item.complete !== "boolean") {
      return { ok: false, reason: "INVALID_EVIDENCE" };
    }
    if (acceptance.has(item.id)) return { ok: false, reason: "INVALID_EVIDENCE" };
    acceptance.set(item.id, {
      id: item.id,
      passed: item.passed,
      ...(item.complete === undefined ? {} : { complete: item.complete }),
    });
  }
  for (const required of state.contract.requiredAcceptanceIds) {
    const item = acceptance.get(required);
    if (item === undefined) return { ok: false, reason: "MISSING_ACCEPTANCE_EVIDENCE" };
    if (!item.passed) return { ok: false, reason: "UNMET_ACCEPTANCE" };
    if (item.complete === false) return { ok: false, reason: "INCOMPLETE_EVIDENCE" };
  }
  for (const item of acceptance.values()) {
    if (!item.passed) return { ok: false, reason: "UNMET_ACCEPTANCE" };
    if (item.complete === false) return { ok: false, reason: "INCOMPLETE_EVIDENCE" };
  }

  const review = value.review;
  if (review === undefined || review === null) return { ok: false, reason: "MISSING_REVIEW" };
  if (!isRecord(review) ||
      typeof review.independent !== "boolean" ||
      !isSafeText(review.reviewerId, 128, EVIDENCE_TEXT) ||
      typeof review.complete !== "boolean" ||
      !["approved", "rejected", "inconclusive"].includes(review.verdict as string)) {
    return { ok: false, reason: "INVALID_EVIDENCE" };
  }
  if (review.independent !== true) return { ok: false, reason: "NON_INDEPENDENT_REVIEW" };
  if (!review.complete) return { ok: false, reason: "INCOMPLETE_REVIEW" };
  if (review.verdict === "rejected") return { ok: false, reason: "REVIEW_REJECTED" };
  if (review.verdict !== "approved") return { ok: false, reason: "INCOMPLETE_REVIEW" };

  return {
    ok: true,
    evidence: {
      id: value.id,
      loopId: value.loopId,
      source: "daemon",
      contractRevision: value.contractRevision,
      contentDigest: value.contentDigest,
      baseSha: value.baseSha,
      subjectDigest: value.subjectDigest,
      current: value.current,
      complete: value.complete,
      checks: Object.freeze([...checks.values()]),
      acceptance: Object.freeze([...acceptance.values()]),
      review: {
        independent: true,
        reviewerId: review.reviewerId,
        verdict: review.verdict as GoalReviewEvidence["verdict"],
        complete: true,
      },
    },
  };
}

/** Creates the initial draft aggregate state for one confirmed goal loop. */
export function initialGoalState(loopId: string, contract: GoalContract): GoalState {
  if (typeof loopId !== "string" || !LOOP_ID.test(loopId)) {
    throw new RangeError("Invalid loop identifier");
  }
  if (!isRecord(contract) || typeof contract.contentDigest !== "string" ||
      !CONTENT_DIGEST.test(contract.contentDigest)) {
    throw new RangeError("Invalid goal contract");
  }
  return Object.freeze({
    loopId,
    revision: 0,
    contract,
    desired: "pending",
    observed: "draft",
    fencedEffects: Object.freeze([]),
  });
}

/**
 * Pure goal lifecycle reducer. It validates confirmation, control precedence,
 * current contract revision and daemon-owned evidence, and emits declarative
 * facts and effect requests without performing I/O.
 */
export function transitionGoal(state: GoalState, event: GoalEvent): GoalTransition {
  if (!isRecord(event) || typeof event.type !== "string") {
    return reject(state, "INVALID_EVENT");
  }
  const raw = event as unknown as Record<string, unknown>;
  const revisionReject = checkExpectedRevision(state, raw);
  if (revisionReject) return revisionReject;

  switch (event.type) {
    case "goal.confirm": {
      const actor = raw.actor;
      if (actor !== "user" && actor !== "agent" && actor !== "system") {
        return reject(state, "INVALID_EVENT");
      }
      if (typeof raw.confirmedDigest !== "string" || !CONTENT_DIGEST.test(raw.confirmedDigest)) {
        return reject(state, "INVALID_EVENT");
      }
      if (raw.key !== undefined && !isIdentifier(raw.key)) return reject(state, "INVALID_EVENT");
      if (actor !== "user") return reject(state, "UNAUTHORIZED_ACTOR");
      if (state.confirmation !== undefined || state.observed !== "draft" ||
          state.desired !== "pending") {
        if (state.confirmation !== undefined) return reject(state, "ALREADY_CONFIRMED");
        return reject(state, "INVALID_TRANSITION");
      }
      if (raw.confirmedDigest !== state.contract.contentDigest) {
        return reject(state, "STALE_CONFIRMATION");
      }
      const effect = makeEffect(state, "admission.activate", {
        loopId: state.loopId,
        contractRevision: state.contract.revision,
        contentDigest: state.contract.contentDigest,
      });
      return commit(state, {
        desired: "running",
        observed: "active",
        confirmation: Object.freeze({
          actor: "user",
          contentDigest: raw.confirmedDigest,
          ...(raw.key === undefined ? {} : { key: raw.key }),
        }),
        waiting: undefined,
        blocked: undefined,
        candidate: undefined,
        lastEvidence: undefined,
      }, "goal.confirmed", {}, [effect]);
    }

    case "contract.amend": {
      const actor = raw.actor;
      if (actor !== "user" && actor !== "agent" && actor !== "system") {
        return reject(state, "INVALID_EVENT");
      }
      if (!Number.isSafeInteger(raw.expectedContractRevision) ||
          (raw.expectedContractRevision as number) < 0) {
        return reject(state, "INVALID_EVENT");
      }
      if (!isRecord(raw.draft)) return reject(state, "INVALID_EVENT");
      if (actor !== "user") return reject(state, "UNAUTHORIZED_CONTRACT_CHANGE");
      if (raw.expectedContractRevision !== state.contract.revision) {
        return reject(state, "REVISION_CONFLICT");
      }
      if (state.observed === "completed") return reject(state, "ALREADY_COMPLETED");
      if (state.desired === "stopped" || state.observed === "stopping" ||
          state.observed === "stopped") {
        return reject(state, "INVALID_TRANSITION");
      }
      let contract: GoalContract;
      try {
        contract = amendGoalContract(state.contract, {
          actor,
          expectedRevision: raw.expectedContractRevision as number,
          draft: raw.draft as GoalContractInput,
        });
      } catch (error) {
        if (error instanceof ContractError) {
          if (error.reason === "UNAUTHORIZED_CONTRACT_CHANGE" ||
              error.reason === "REVISION_CONFLICT") {
            return reject(state, error.reason);
          }
          return reject(state, "INVALID_CONTRACT_CHANGE", error.reason);
        }
        throw error;
      }
      return commit(state, {
        contract,
        candidate: undefined,
        lastEvidence: undefined,
      }, "contract.amended", {}, []);
    }

    case "control.pause": {
      const actor = raw.actor;
      if (actor !== "user" && actor !== "agent" && actor !== "system") {
        return reject(state, "INVALID_EVENT");
      }
      if (actor === "agent") return reject(state, "UNAUTHORIZED_ACTOR");
      if (state.observed === "completed") return reject(state, "ALREADY_COMPLETED");
      if (state.desired === "stopped" || state.observed === "stopping" ||
          state.observed === "stopped") {
        return reject(state, "STOP_OVERRIDES_PAUSE");
      }
      if (state.desired === "paused" || state.observed === "pausing" ||
          state.observed === "paused") {
        return reject(state, "ALREADY_PAUSED");
      }
      if (state.observed === "draft" || state.desired === "pending") {
        return reject(state, "NOT_ACTIVE");
      }
      if (state.observed === "blocked") return reject(state, "BLOCKED");
      if ((state.observed !== "active" && state.observed !== "waiting") ||
          state.desired !== "running") {
        return reject(state, "INVALID_TRANSITION");
      }
      const effect = makeEffect(state, "admission.suspend", {
        loopId: state.loopId,
        reason: "pause",
      });
      return commit(state, {
        desired: "paused",
        observed: "pausing",
        waiting: undefined,
      }, "goal.pauseRequested", {}, [effect]);
    }

    case "control.resume": {
      const actor = raw.actor;
      if (actor !== "user" && actor !== "agent" && actor !== "system") {
        return reject(state, "INVALID_EVENT");
      }
      if (actor === "agent") return reject(state, "UNAUTHORIZED_ACTOR");
      if (state.observed === "completed") return reject(state, "ALREADY_COMPLETED");
      if (state.desired === "stopped" || state.observed === "stopping" ||
          state.observed === "stopped") {
        return reject(state, "RESUME_AFTER_STOP");
      }
      if (state.observed === "blocked") return reject(state, "BLOCKED");
      if (state.observed === "draft" || state.desired === "pending") {
        return reject(state, "NOT_ACTIVE");
      }
      if ((state.observed === "active" || state.observed === "waiting") &&
          state.desired === "running") {
        return reject(state, "ALREADY_RUNNING");
      }
      if (state.observed === "pausing") return reject(state, "PAUSE_REQUESTED");
      if (state.observed === "paused" && state.desired === "paused") {
        const effect = makeEffect(state, "admission.resume", { loopId: state.loopId });
        return commit(state, {
          desired: "running",
          observed: "active",
          waiting: undefined,
          blocked: undefined,
        }, "goal.resumed", {}, [effect]);
      }
      return reject(state, "INVALID_TRANSITION");
    }

    case "control.stop": {
      const actor = raw.actor;
      if (actor !== "user" && actor !== "agent" && actor !== "system") {
        return reject(state, "INVALID_EVENT");
      }
      const emergency = raw.emergency ?? false;
      if (typeof emergency !== "boolean") return reject(state, "INVALID_EVENT");
      if (actor === "agent") return reject(state, "UNAUTHORIZED_ACTOR");
      if (state.observed === "completed") return reject(state, "ALREADY_COMPLETED");
      if (state.desired === "stopped" || state.observed === "stopping" ||
          state.observed === "stopped") {
        return reject(state, "ALREADY_STOPPED");
      }
      if (state.observed === "draft" || state.desired === "pending") {
        return reject(state, "NOT_ACTIVE");
      }
      const effects: EffectDescription[] = [
        makeEffect(state, "admission.cancel", { loopId: state.loopId, emergency }),
      ];
      if (emergency) {
        effects.push(
          makeEffect(state, "lease.revoke", {
            loopId: state.loopId,
            contractRevision: state.contract.revision,
          }),
          makeEffect(state, "worker.interrupt", { loopId: state.loopId, emergency: true }),
        );
      }
      return commit(state, {
        desired: "stopped",
        observed: "stopping",
        waiting: undefined,
        blocked: undefined,
        stop: Object.freeze({ emergency, requestedBy: actor }),
      }, "goal.stopRequested", { emergency }, effects);
    }

    case "run.drained": {
      if (state.observed !== "pausing" || state.desired !== "paused") {
        return reject(state, "INVALID_TRANSITION");
      }
      return commit(state, {
        observed: "paused",
        waiting: undefined,
      }, "goal.paused", {}, []);
    }

    case "goal.stopReconciled": {
      const fencedEffects = validateFencedEffects(raw.fencedEffects);
      if (fencedEffects === undefined) return reject(state, "INVALID_EVENT");
      if (state.observed !== "stopping" || state.desired !== "stopped") {
        return reject(state, "INVALID_TRANSITION");
      }
      return commit(state, {
        observed: "stopped",
        fencedEffects,
      }, "goal.stopped", {
        ...(state.stop === undefined ? {} : { emergency: state.stop.emergency }),
      }, []);
    }

    case "goal.wait": {
      const reason = raw.reason;
      if (reason !== "timer" && reason !== "empty_backlog" && reason !== "budget_window") {
        return reject(state, "INVALID_EVENT");
      }
      if (!isSafeText(raw.wakeCondition, 512, EVIDENCE_TEXT)) {
        return reject(state, "INVALID_EVENT");
      }
      if (state.observed !== "active" || state.desired !== "running") {
        return reject(state, "INVALID_TRANSITION");
      }
      return commit(state, {
        observed: "waiting",
        waiting: Object.freeze({ reason, wakeCondition: raw.wakeCondition }),
      }, "goal.waiting", {}, []);
    }

    case "goal.wake": {
      if (state.desired === "stopped" || state.observed === "stopping" ||
          state.observed === "stopped") {
        return reject(state, "STOP_OVERRIDES_WAKEUP");
      }
      if (state.desired === "paused" || state.observed === "pausing" ||
          state.observed === "paused") {
        return reject(state, "PAUSE_OVERRIDES_WAKEUP");
      }
      if (state.observed !== "waiting" || state.desired !== "running") {
        return reject(state, "INVALID_TRANSITION");
      }
      return commit(state, {
        observed: "active",
        waiting: undefined,
      }, "goal.woken", {}, []);
    }

    case "goal.block": {
      if (raw.actor !== "daemon" && raw.actor !== "system") {
        if (raw.actor === "user" || raw.actor === "agent") return reject(state, "UNAUTHORIZED_ACTOR");
        return reject(state, "INVALID_EVENT");
      }
      if (!isSafeText(raw.reason, 1024, EVIDENCE_TEXT)) return reject(state, "INVALID_EVENT");
      if (state.observed === "completed") return reject(state, "ALREADY_COMPLETED");
      if (state.desired === "stopped" || state.observed === "stopping" ||
          state.observed === "stopped") {
        return reject(state, "INVALID_TRANSITION");
      }
      if (state.observed === "draft") return reject(state, "NOT_ACTIVE");
      if (state.observed !== "active" && state.observed !== "waiting") {
        return reject(state, "INVALID_TRANSITION");
      }
      return commit(state, {
        observed: "blocked",
        waiting: undefined,
        blocked: Object.freeze({ reason: raw.reason }),
      }, "goal.blocked", {}, []);
    }

    case "goal.resolve": {
      if (raw.actor !== "user" && raw.actor !== "system") {
        if (raw.actor === "agent") return reject(state, "UNAUTHORIZED_ACTOR");
        return reject(state, "INVALID_EVENT");
      }
      if (raw.resolution !== undefined && !isSafeText(raw.resolution, 1024, EVIDENCE_TEXT)) {
        return reject(state, "INVALID_EVENT");
      }
      if (state.observed === "completed") return reject(state, "ALREADY_COMPLETED");
      if (state.desired === "stopped" || state.observed === "stopping" ||
          state.observed === "stopped") {
        return reject(state, "INVALID_TRANSITION");
      }
      if (state.observed !== "blocked") return reject(state, "INVALID_TRANSITION");
      if (state.desired !== "running") return reject(state, "PAUSE_REQUESTED");
      const effect = makeEffect(state, "admission.resume", { loopId: state.loopId });
      return commit(state, {
        observed: "active",
        blocked: undefined,
      }, "goal.resolved", {}, [effect]);
    }

    case "worker.handoff": {
      if (!isIdentifier(raw.attemptId) || typeof raw.claimedSuccess !== "boolean" ||
          typeof raw.candidateDigest !== "string" || !OBJECT_ID.test(raw.candidateDigest)) {
        return reject(state, "INVALID_EVENT");
      }
      const precedence = precedenceReject(state, false);
      if (precedence !== undefined) return reject(state, precedence);
      if (state.desired !== "running" ||
          (state.observed !== "active" && state.observed !== "waiting")) {
        return reject(state, "INVALID_TRANSITION");
      }
      const effect = makeEffect(state, "verification.request", {
        loopId: state.loopId,
        contractRevision: state.contract.revision,
        contentDigest: state.contract.contentDigest,
        attemptId: raw.attemptId,
        candidateDigest: raw.candidateDigest,
      });
      return commit(state, {
        candidate: Object.freeze({
          attemptId: raw.attemptId,
          candidateDigest: raw.candidateDigest,
          claimedSuccess: raw.claimedSuccess,
        }),
        lastEvidence: undefined,
      }, "candidate.handoff", { attemptId: raw.attemptId }, [effect]);
    }

    case "verification.recorded": {
      const precedence = precedenceReject(state, true);
      if (precedence !== undefined) return reject(state, precedence);
      if (state.desired !== "running" ||
          (state.observed !== "active" && state.observed !== "waiting")) {
        return reject(state, "INVALID_TRANSITION");
      }
      const validated = validateEvidenceShape(state, raw.evidence);
      if (!validated.ok) return reject(state, validated.reason);
      const evidence = validated.evidence;
      const summary: GoalEvidenceSummary = Object.freeze({
        id: evidence.id,
        contractRevision: evidence.contractRevision,
        contentDigest: evidence.contentDigest,
        subjectDigest: evidence.subjectDigest,
        current: true,
        complete: true,
        decision: "passed",
      });
      return commit(state, {
        desired: "completed",
        observed: "completed",
        waiting: undefined,
        blocked: undefined,
        lastEvidence: summary,
        completion: Object.freeze({
          evidenceId: evidence.id,
          contractRevision: evidence.contractRevision,
          contentDigest: evidence.contentDigest,
          subjectDigest: evidence.subjectDigest,
          baseSha: evidence.baseSha,
        }),
      }, "goal.completed", { evidenceId: evidence.id }, []);
    }

    default:
      return reject(state, "INVALID_EVENT");
  }
}
