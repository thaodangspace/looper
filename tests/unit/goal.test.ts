import {
  mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  amendGoalContract, ContractError, createGoalContract, initialGoalState, transitionGoal,
  type GoalContract, type GoalContractInput, type GoalEvidence, type GoalEvent, type GoalState,
} from "@looper/core";
import {
  ConfigError, confirmGoalStart, previewGoal, PreviewError, resolveConfig,
  type GoalPreviewFacts,
} from "@looper/daemon";
import {
  LOOP_METHODS, loopCommandSchema, loopContractViewSchema, loopErrorSchema,
  loopFailureReasonSchema, loopPreviewResultSchema, loopResultSchema,
  loopRevisionConflictSchema, MAX_CONTRACT_BYTES, negotiateHello, ProtocolError,
  validateFrame, validateLoopCommand, validateLoopResult,
  type LoopPreviewParams, type LoopStartParams,
} from "@looper/protocol";
import { describe, expect, test } from "vitest";

const PROJECT_ROOT = "/tmp/looper-goal-project";
const BASE_SHA = "a".repeat(40);
const CANDIDATE_DIGEST = "b".repeat(64);
const LIMITS = {
  maxAttempts: 3,
  maxIterations: 10,
  maxToolCalls: 50,
  maxDurationMs: 600_000,
  maxCostMicros: 1_000_000,
} as const;
const FACTS: GoalPreviewFacts = {
  project: { projectId: "proj-1", root: PROJECT_ROOT },
  baseSha: BASE_SHA,
  excludedDirtyPaths: ["notes.md", "src/a.ts"],
};

function contractInput(overrides: Record<string, unknown> = {}): GoalContractInput {
  return {
    goal: "Fix the failing fixture",
    acceptance: [{ id: "A1", statement: "Fixture passes" }],
    checks: [{ id: "unit", argv: ["pnpm", "test"], timeoutMs: 60_000 }],
    review: { path: "independent" },
    policy: { mode: "goal", delivery: "local" },
    limits: { ...LIMITS },
    model: { provider: "test", model: "model-1" },
    project: FACTS.project,
    baseSha: FACTS.baseSha,
    excludedDirtyPaths: FACTS.excludedDirtyPaths,
    ...overrides,
  } as GoalContractInput;
}

function contractReason(input: unknown): string {
  try {
    createGoalContract(input as GoalContractInput);
  } catch (error) {
    if (error instanceof ContractError) return error.reason;
    throw error;
  }
  throw new Error("Expected ContractError");
}

function plainSource(overrides: Record<string, unknown> = {}) {
  return {
    kind: "plain" as const,
    goal: "Fix the failing fixture",
    acceptance: [{ id: "A1", statement: "Fixture passes" }],
    checks: [{ id: "unit", argv: ["pnpm", "test"], timeoutMs: 60_000 }],
    review: { path: "independent" },
    policy: { mode: "goal", delivery: "local" },
    limits: { ...LIMITS },
    model: { provider: "test", model: "model-1" },
    ...overrides,
  };
}

function previewParams(overrides: Record<string, unknown> = {}): LoopPreviewParams {
  return { projectPath: PROJECT_ROOT, source: plainSource(), ...overrides } as LoopPreviewParams;
}

const YAML_CONTRACT = `goal: Fix the failing fixture
acceptance:
  - id: A1
    statement: Fixture passes
checks:
  - id: unit
    argv: [pnpm, test]
    timeout_ms: 60000
review:
  path: independent
policy:
  mode: goal
  delivery: local
model:
  provider: test
  model: model-1
limits:
  max_attempts: 3
  max_iterations: 10
  max_tool_calls: 50
  max_duration_ms: 600000
  max_cost_micros: 1000000
`;

function previewError(action: () => unknown): PreviewError {
  try {
    action();
  } catch (error) {
    if (error instanceof PreviewError) return error;
    throw error;
  }
  throw new Error("Expected PreviewError");
}

function previewReason(action: () => unknown): string {
  return previewError(action).reason;
}

function confirmParams(digest: string, overrides: Record<string, unknown> = {}) {
  return {
    ...previewParams(),
    confirmedDigest: digest,
    confirm: true,
    ...overrides,
  } as LoopStartParams;
}

const contract = createGoalContract(contractInput());
const draft = initialGoalState("loop-1", contract);

function confirmEvent(overrides: Record<string, unknown> = {}): GoalEvent {
  return {
    type: "goal.confirm",
    actor: "user",
    expectedRevision: draft.revision,
    confirmedDigest: contract.contentDigest,
    ...overrides,
  } as GoalEvent;
}

function confirmedState(): GoalState {
  const result = transitionGoal(draft, confirmEvent());
  expect(result.accepted, result.reason).toBe(true);
  return result.state;
}

function accepted(state: GoalState, event: GoalEvent) {
  const result = transitionGoal(state, event);
  expect(result.accepted, result.reason).toBe(true);
  return result;
}

function rejected(state: GoalState, event: GoalEvent): string {
  const result = transitionGoal(state, event);
  expect(result.accepted).toBe(false);
  expect(result.state).toBe(state);
  expect(result.facts).toEqual([]);
  expect(result.effects).toEqual([]);
  expect(result.reason).toBeDefined();
  return result.reason!;
}

function handoff(state: GoalState, overrides: Record<string, unknown> = {}) {
  return accepted(state, {
    type: "worker.handoff",
    expectedRevision: state.revision,
    attemptId: "attempt-1",
    claimedSuccess: true,
    candidateDigest: CANDIDATE_DIGEST,
    ...overrides,
  } as GoalEvent);
}

function evidence(state: GoalState, overrides: Record<string, unknown> = {}): GoalEvidence {
  return {
    id: "ev-1",
    loopId: state.loopId,
    source: "daemon",
    contractRevision: state.contract.revision,
    contentDigest: state.contract.contentDigest,
    baseSha: state.contract.baseSha,
    subjectDigest: CANDIDATE_DIGEST,
    current: true,
    complete: true,
    checks: state.contract.checks.map((check) => ({
      id: check.id,
      status: "passed",
      complete: true,
    })),
    acceptance: state.contract.requiredAcceptanceIds.map((id) => ({
      id,
      passed: true,
      complete: true,
    })),
    review: {
      independent: true,
      reviewerId: "reviewer-1",
      verdict: "approved",
      complete: true,
    },
    ...overrides,
  } as GoalEvidence;
}

function verify(state: GoalState, evidenceValue: unknown, overrides: Record<string, unknown> = {}) {
  return transitionGoal(state, {
    type: "verification.recorded",
    expectedRevision: state.revision,
    evidence: evidenceValue,
    ...overrides,
  } as GoalEvent);
}

function evidenceReason(state: GoalState, overrides: Record<string, unknown>): string {
  return rejected(state, {
    type: "verification.recorded",
    expectedRevision: state.revision,
    evidence: evidence(state, overrides),
  } as GoalEvent);
}

function candidateState(): GoalState {
  return handoff(confirmedState()).state;
}

function command(method: string, params: unknown, extra: Record<string, unknown> = {}) {
  return { v: 1, id: "req-1", kind: "command", method, params, ...extra };
}

function commandError(value: unknown): ProtocolError {
  try {
    validateLoopCommand(value);
  } catch (error) {
    if (error instanceof ProtocolError) return error;
    throw error;
  }
  throw new Error("Expected ProtocolError");
}

describe("goal contract", () => {
  test("builds an immutable content-addressed contract with required IDs and local policy", () => {
    expect(contract.revision).toBe(1);
    expect(contract.source).toBe("plain");
    expect(contract.requiredAcceptanceIds).toEqual(["A1"]);
    expect(contract.excludedDirtyPaths).toEqual(["notes.md", "src/a.ts"]);
    expect(contract.review).toEqual({ path: "independent", required: true });
    expect(contract.policy).toEqual({ mode: "goal", delivery: "local" });
    expect(contract.limits).toEqual(LIMITS);
    expect(contract.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    for (const value of [
      contract, contract.acceptance, contract.requiredAcceptanceIds, contract.checks,
      contract.checks[0].argv, contract.review, contract.policy, contract.limits,
      contract.model, contract.project, contract.excludedDirtyPaths,
    ]) expect(Object.isFrozen(value)).toBe(true);
    expect(createGoalContract(contractInput()).contentDigest).toBe(contract.contentDigest);
    expect(createGoalContract(contractInput({
      excludedDirtyPaths: ["src/a.ts", "notes.md"],
    })).contentDigest).toBe(contract.contentDigest);
    expect(createGoalContract(contractInput({ goal: "Different goal" })).contentDigest)
      .not.toBe(contract.contentDigest);
    const variants = [
      contractInput({ project: { projectId: "proj-2", root: PROJECT_ROOT } }),
      contractInput({ project: { projectId: "proj-1", root: "/tmp/other-project" } }),
      contractInput({ baseSha: "c".repeat(40) }),
      contractInput({ excludedDirtyPaths: ["src/a.ts"] }),
    ];
    for (const variant of variants) {
      expect(createGoalContract(variant).contentDigest).not.toBe(contract.contentDigest);
    }
  });

  test("rejects missing and unsupported contract fields with explicit reasons", () => {
    const cases: Array<[unknown, string]> = [
      [contractInput({ goal: undefined }), "MISSING_GOAL"],
      [contractInput({ goal: "   " }), "MISSING_GOAL"],
      [contractInput({ goal: 42 }), "INVALID_GOAL"],
      [contractInput({ acceptance: [] }), "MISSING_ACCEPTANCE"],
      [contractInput({
        acceptance: [{ id: "A1", statement: "One" }, { id: "A1", statement: "Two" }],
      }), "INVALID_ACCEPTANCE"],
      [contractInput({ checks: [] }), "MISSING_CHECKS"],
      [contractInput({ checks: [{ id: "bad", argv: [], timeoutMs: 1000 }] }), "INVALID_CHECKS"],
      [contractInput({ checks: [{ id: "bad", argv: ["test"], timeoutMs: 0 }] }), "INVALID_CHECKS"],
      [contractInput({ review: undefined }), "MISSING_REVIEW"],
      [contractInput({ review: { path: "none" } }), "UNSUPPORTED_REVIEW"],
      [contractInput({ review: { path: "independent", required: false } }), "UNSUPPORTED_REVIEW"],
      [contractInput({ policy: undefined }), "MISSING_POLICY"],
      [contractInput({ policy: { mode: "scheduled", delivery: "local" } }), "UNSUPPORTED_POLICY"],
      [contractInput({ policy: { mode: "goal", delivery: "pr" } }), "UNSUPPORTED_POLICY"],
      [contractInput({ model: undefined }), "MISSING_MODEL"],
      [contractInput({ model: { provider: "test", model: "bad model" } }), "INVALID_MODEL"],
      [contractInput({ project: undefined }), "UNRESOLVED_SCOPE"],
      [contractInput({ project: { projectId: "proj-1", root: "relative/path" } }),
        "UNRESOLVED_SCOPE"],
      [contractInput({ baseSha: "not-a-sha" }), "INVALID_BASE_SHA"],
      [contractInput({ limits: { ...LIMITS, maxAttempts: 0 } }), "ZERO_ATTEMPTS"],
      [contractInput({ limits: { ...LIMITS, maxAttempts: undefined } }), "INVALID_CAPS"],
      [contractInput({ limits: { ...LIMITS, maxToolCalls: -1 } }), "INVALID_CAPS"],
      [contractInput({ limits: { ...LIMITS, maxDurationMs: 86_400_001 } }), "INVALID_CAPS"],
      [contractInput({ limits: { ...LIMITS, maxCostMicros: 0 } }), "INVALID_CAPS"],
      [contractInput({ excludedDirtyPaths: ["../escape"] }), "INVALID_EXCLUSIONS"],
      [contractInput({ excludedDirtyPaths: ["/absolute"] }), "INVALID_EXCLUSIONS"],
      [{ ...contractInput(), unexpected: "canary" }, "INVALID_CONTRACT"],
      [contractInput({ review: { path: "independent", extra: true } }), "INVALID_CONTRACT"],
    ];
    for (const [input, reason] of cases) {
      expect(contractReason(input), JSON.stringify(input)).toBe(reason);
    }
  });

  test("amends only by user authorization against the current contract revision", () => {
    const agent = () => amendGoalContract(contract, {
      actor: "agent",
      expectedRevision: contract.revision,
      draft: { acceptance: [], review: { path: "none" } },
    });
    expect(agent).toThrow(expect.objectContaining({
      name: "ContractError", reason: "UNAUTHORIZED_CONTRACT_CHANGE",
    }));
    expect(() => amendGoalContract(contract, {
      actor: "user",
      expectedRevision: 0,
      draft: { goal: "stale" },
    })).toThrow(expect.objectContaining({ reason: "REVISION_CONFLICT" }));
    expect(() => amendGoalContract(contract, {
      actor: "user",
      expectedRevision: contract.revision,
      draft: { review: { path: "none" } },
    })).toThrow(expect.objectContaining({ reason: "UNSUPPORTED_REVIEW" }));
    expect(() => amendGoalContract(contract, {
      actor: "user",
      expectedRevision: contract.revision,
      draft: { review: undefined },
    })).toThrow(expect.objectContaining({ reason: "MISSING_REVIEW" }));

    const amended = amendGoalContract(contract, {
      actor: "user",
      expectedRevision: contract.revision,
      draft: { goal: "Updated goal" },
    });
    expect(amended.revision).toBe(2);
    expect(amended.goal).toBe("Updated goal");
    expect(amended.contentDigest).not.toBe(contract.contentDigest);
    expect(contract.revision).toBe(1);
    expect(contract.goal).toBe("Fix the failing fixture");
  });
});

describe("goal lifecycle", () => {
  test("confirms only user-authorized current content and rejects stale confirmation", () => {
    expect(rejected(draft, confirmEvent({ actor: "agent" }))).toBe("UNAUTHORIZED_ACTOR");
    expect(rejected(draft, confirmEvent({ confirmedDigest: "0".repeat(64) })))
      .toBe("STALE_CONFIRMATION");
    expect(rejected(draft, confirmEvent({ expectedRevision: 1 }))).toBe("REVISION_CONFLICT");
    expect(rejected(draft, confirmEvent({ expectedRevision: -1 }))).toBe("INVALID_EVENT");
    expect(rejected(draft, {
      type: "control.pause", actor: "user", expectedRevision: 0,
    })).toBe("NOT_ACTIVE");

    const result = accepted(draft, confirmEvent({ key: "start-1" }));
    expect(result.state).toMatchObject({
      revision: 1,
      desired: "running",
      observed: "active",
      confirmation: { actor: "user", contentDigest: contract.contentDigest, key: "start-1" },
    });
    expect(result.facts).toEqual([expect.objectContaining({
      type: "goal.confirmed", revision: 1, contractRevision: 1,
    })]);
    expect(result.effects).toHaveLength(1);
    expect(result.effects[0]).toMatchObject({
      kind: "admission.activate",
      key: "loop-1.r1.admission.activate",
      payload: {
        loopId: "loop-1",
        contractRevision: 1,
        contentDigest: contract.contentDigest,
      },
    });
    expect(rejected(result.state, confirmEvent({ expectedRevision: 1 }))).toBe("ALREADY_CONFIRMED");
    expect(draft.revision).toBe(0);
    expect(draft.observed).toBe("draft");
  });

  test("enforces pause drain, resume guards and stop over pause", () => {
    const active = confirmedState();
    expect(rejected(active, {
      type: "control.pause", actor: "agent", expectedRevision: active.revision,
    })).toBe("UNAUTHORIZED_ACTOR");
    expect(rejected(active, {
      type: "control.pause", actor: "user", expectedRevision: 0,
    })).toBe("REVISION_CONFLICT");

    const paused = accepted(active, {
      type: "control.pause", actor: "user", expectedRevision: active.revision,
    });
    expect(paused.state).toMatchObject({ desired: "paused", observed: "pausing" });
    expect(paused.effects.map((effect) => effect.kind)).toEqual(["admission.suspend"]);
    expect(rejected(paused.state, {
      type: "control.pause", actor: "user", expectedRevision: paused.state.revision,
    })).toBe("ALREADY_PAUSED");

    const drained = accepted(paused.state, {
      type: "run.drained", expectedRevision: paused.state.revision,
    });
    expect(drained.state).toMatchObject({ desired: "paused", observed: "paused" });
    expect(drained.facts[0].type).toBe("goal.paused");
    const resumed = accepted(drained.state, {
      type: "control.resume", actor: "user", expectedRevision: drained.state.revision,
    });
    expect(resumed.state).toMatchObject({ desired: "running", observed: "active" });
    expect(resumed.effects.map((effect) => effect.kind)).toEqual(["admission.resume"]);
    expect(rejected(resumed.state, {
      type: "control.resume", actor: "user", expectedRevision: resumed.state.revision,
    })).toBe("ALREADY_RUNNING");

    const racing = accepted(active, {
      type: "control.pause", actor: "user", expectedRevision: active.revision,
    });
    const stopped = accepted(racing.state, {
      type: "control.stop", actor: "user", expectedRevision: racing.state.revision,
    });
    expect(stopped.state).toMatchObject({
      desired: "stopped",
      observed: "stopping",
      stop: { emergency: false, requestedBy: "user" },
    });
    expect(stopped.effects.map((effect) => effect.kind)).toEqual(["admission.cancel"]);
    expect(rejected(stopped.state, {
      type: "control.pause", actor: "user", expectedRevision: stopped.state.revision,
    })).toBe("STOP_OVERRIDES_PAUSE");
    expect(rejected(stopped.state, {
      type: "control.resume", actor: "user", expectedRevision: stopped.state.revision,
    })).toBe("RESUME_AFTER_STOP");
    expect(rejected(stopped.state, {
      type: "worker.handoff",
      expectedRevision: stopped.state.revision,
      attemptId: "attempt-1",
      claimedSuccess: true,
      candidateDigest: CANDIDATE_DIGEST,
    })).toBe("STOP_OVERRIDES_COMPLETION");
    expect(verify(stopped.state, evidence(stopped.state), {
      expectedRevision: stopped.state.revision,
    }).reason).toBe("STOP_OVERRIDES_COMPLETION");
    expect(rejected(stopped.state, {
      type: "control.stop", actor: "user", expectedRevision: stopped.state.revision,
    })).toBe("ALREADY_STOPPED");
    const reconciled = accepted(stopped.state, {
      type: "goal.stopReconciled",
      expectedRevision: stopped.state.revision,
      fencedEffects: ["effect-key-1"],
    });
    expect(reconciled.state).toMatchObject({
      observed: "stopped",
      desired: "stopped",
      fencedEffects: ["effect-key-1"],
    });
    expect(rejected(reconciled.state, {
      type: "control.resume", actor: "user", expectedRevision: reconciled.state.revision,
    })).toBe("RESUME_AFTER_STOP");
    expect(rejected(reconciled.state, {
      type: "control.pause", actor: "user", expectedRevision: reconciled.state.revision,
    })).toBe("STOP_OVERRIDES_PAUSE");
  });

  test("rejects resume while pause is still draining without weakening stop precedence", () => {
    const active = confirmedState();
    const pausing = accepted(active, {
      type: "control.pause", actor: "user", expectedRevision: active.revision,
    });
    expect(rejected(pausing.state, {
      type: "control.resume", actor: "user", expectedRevision: pausing.state.revision,
    })).toBe("PAUSE_REQUESTED");
    const stopped = accepted(pausing.state, {
      type: "control.stop", actor: "user", expectedRevision: pausing.state.revision,
    });
    expect(rejected(stopped.state, {
      type: "control.resume", actor: "user", expectedRevision: stopped.state.revision,
    })).toBe("RESUME_AFTER_STOP");
    const drained = accepted(pausing.state, {
      type: "run.drained", expectedRevision: pausing.state.revision,
    });
    const resumed = accepted(drained.state, {
      type: "control.resume", actor: "user", expectedRevision: drained.state.revision,
    });
    expect(resumed.state).toMatchObject({ desired: "running", observed: "active" });
  });

  test("emergency stop revokes leases and interrupts workers", () => {
    const active = confirmedState();
    const stopped = accepted(active, {
      type: "control.stop", actor: "system", expectedRevision: active.revision, emergency: true,
    });
    expect(stopped.state.stop).toEqual({ emergency: true, requestedBy: "system" });
    expect(stopped.effects.map((effect) => effect.kind)).toEqual([
      "admission.cancel", "lease.revoke", "worker.interrupt",
    ]);
    expect(stopped.effects.map((effect) => effect.key)).toEqual([
      "loop-1.r2.admission.cancel",
      "loop-1.r2.lease.revoke",
      "loop-1.r2.worker.interrupt",
    ]);
    expect(stopped.effects[0].payload).toEqual({ loopId: "loop-1", emergency: true });
    expect(stopped.effects[1].payload).toEqual({ loopId: "loop-1", contractRevision: 1 });
    expect(stopped.effects[2].payload).toEqual({ loopId: "loop-1", emergency: true });
    expect(stopped.facts[0]).toMatchObject({ type: "goal.stopRequested", emergency: true });
    expect(rejected(active, {
      type: "control.stop", actor: "agent", expectedRevision: active.revision, emergency: true,
    })).toBe("UNAUTHORIZED_ACTOR");
    expect(rejected(active, {
      type: "control.stop",
      actor: "user",
      expectedRevision: active.revision,
      emergency: "yes",
    } as unknown as GoalEvent)).toBe("INVALID_EVENT");
  });

  test("pause and stop override wakeups and blocks require resolution", () => {
    const active = confirmedState();
    const waiting = accepted(active, {
      type: "goal.wait",
      expectedRevision: active.revision,
      reason: "timer",
      wakeCondition: "at-next-window",
    });
    expect(waiting.state).toMatchObject({
      observed: "waiting",
      waiting: { reason: "timer", wakeCondition: "at-next-window" },
    });
    const woken = accepted(waiting.state, {
      type: "goal.wake", expectedRevision: waiting.state.revision,
    });
    expect(woken.state.observed).toBe("active");
    expect(woken.facts[0].type).toBe("goal.woken");

    const waitingAgain = accepted(woken.state, {
      type: "goal.wait",
      expectedRevision: woken.state.revision,
      reason: "empty_backlog",
      wakeCondition: "new-work",
    });
    const paused = accepted(waitingAgain.state, {
      type: "control.pause", actor: "user", expectedRevision: waitingAgain.state.revision,
    });
    expect(rejected(paused.state, {
      type: "goal.wake", expectedRevision: paused.state.revision,
    })).toBe("PAUSE_OVERRIDES_WAKEUP");
    const stopped = accepted(paused.state, {
      type: "control.stop", actor: "user", expectedRevision: paused.state.revision,
    });
    expect(rejected(stopped.state, {
      type: "goal.wake", expectedRevision: stopped.state.revision,
    })).toBe("STOP_OVERRIDES_WAKEUP");

    const blocked = accepted(active, {
      type: "goal.block",
      actor: "daemon",
      expectedRevision: active.revision,
      reason: "missing-tool",
    });
    expect(blocked.state).toMatchObject({
      observed: "blocked",
      blocked: { reason: "missing-tool" },
    });
    expect(blocked.facts[0].type).toBe("goal.blocked");
    expect(rejected(blocked.state, {
      type: "control.resume", actor: "user", expectedRevision: blocked.state.revision,
    })).toBe("BLOCKED");
    expect(rejected(blocked.state, {
      type: "control.pause", actor: "user", expectedRevision: blocked.state.revision,
    })).toBe("BLOCKED");
    const resolved = accepted(blocked.state, {
      type: "goal.resolve",
      actor: "user",
      expectedRevision: blocked.state.revision,
      resolution: "tool-installed",
    });
    expect(resolved.state).toMatchObject({ observed: "active", blocked: undefined });
    expect(resolved.effects.map((effect) => effect.kind)).toEqual(["admission.resume"]);
  });

  test("never trusts worker success and rejects missing, stale or incomplete evidence", () => {
    expect(verify(draft, null).reason).toBe("NOT_ACTIVE");
    const active = confirmedState();
    expect(verify(active, null).reason).toBe("MISSING_EVIDENCE");
    expect(verify(active, evidence(active)).reason).toBe("MISSING_CANDIDATE");

    const handedOff = handoff(active);
    expect(handedOff.state.observed).toBe("active");
    expect(handedOff.state.completion).toBeUndefined();
    expect(handedOff.state.candidate).toEqual({
      attemptId: "attempt-1",
      candidateDigest: CANDIDATE_DIGEST,
      claimedSuccess: true,
    });
    expect(handedOff.facts[0]).toMatchObject({
      type: "candidate.handoff", attemptId: "attempt-1",
    });
    expect(handedOff.effects.map((effect) => effect.kind)).toEqual(["verification.request"]);
    expect(handedOff.effects[0].payload).toEqual({
      loopId: "loop-1",
      contractRevision: 1,
      contentDigest: contract.contentDigest,
      attemptId: "attempt-1",
      candidateDigest: CANDIDATE_DIGEST,
    });

    const state = handedOff.state;
    expect(evidenceReason(state, { source: "worker" })).toBe("UNTRUSTED_EVIDENCE");
    expect(evidenceReason(state, { current: false })).toBe("STALE_EVIDENCE");
    expect(evidenceReason(state, { baseSha: "c".repeat(40) })).toBe("STALE_EVIDENCE");
    expect(evidenceReason(state, { subjectDigest: "d".repeat(64) })).toBe("STALE_EVIDENCE");
    expect(evidenceReason(state, { contractRevision: 2 })).toBe("CONTRACT_REVISION_MISMATCH");
    expect(evidenceReason(state, { contentDigest: "e".repeat(64) }))
      .toBe("CONTRACT_REVISION_MISMATCH");
    expect(evidenceReason(state, { complete: false })).toBe("INCOMPLETE_EVIDENCE");
    expect(evidenceReason(state, { checks: [] })).toBe("EMPTY_EVIDENCE");
    expect(evidenceReason(state, {
      checks: [{ id: "other", status: "passed", complete: true }],
    })).toBe("MISSING_CHECK_EVIDENCE");
    expect(evidenceReason(state, {
      checks: [{ id: "unit", status: "failed", complete: true }],
    })).toBe("FAILED_CHECK");
    expect(evidenceReason(state, {
      checks: [{ id: "unit", status: "passed", complete: false }],
    })).toBe("INCOMPLETE_EVIDENCE");
    expect(evidenceReason(state, { acceptance: [] })).toBe("MISSING_ACCEPTANCE_EVIDENCE");
    expect(evidenceReason(state, {
      acceptance: [{ id: "A1", passed: false, complete: true }],
    })).toBe("UNMET_ACCEPTANCE");
    expect(evidenceReason(state, { review: null })).toBe("MISSING_REVIEW");
    expect(evidenceReason(state, {
      review: { independent: false, reviewerId: "r", verdict: "approved", complete: true },
    })).toBe("NON_INDEPENDENT_REVIEW");
    expect(evidenceReason(state, {
      review: { independent: true, reviewerId: "r", verdict: "approved", complete: false },
    })).toBe("INCOMPLETE_REVIEW");
    expect(evidenceReason(state, {
      review: { independent: true, reviewerId: "r", verdict: "rejected", complete: true },
    })).toBe("REVIEW_REJECTED");
    expect(evidenceReason(state, {
      review: { independent: true, reviewerId: "r", verdict: "inconclusive", complete: true },
    })).toBe("INCOMPLETE_REVIEW");
    expect(rejected(state, {
      type: "verification.recorded",
      expectedRevision: state.revision - 1,
      evidence: evidence(state),
    })).toBe("REVISION_CONFLICT");
  });

  test("rejects completion when extra checks or acceptance entries fail or are incomplete", () => {
    const ready = candidateState();
    const passingChecks = ready.contract.checks.map((check) => ({
      id: check.id, status: "passed", complete: true,
    }));
    const passingAcceptance = ready.contract.requiredAcceptanceIds.map((id) => ({
      id, passed: true, complete: true,
    }));
    const cases: Array<[Record<string, unknown>, string]> = [
      [{
        checks: [...passingChecks, { id: "second", status: "failed", complete: true }],
      }, "FAILED_CHECK"],
      [{
        checks: [...passingChecks, { id: "second", status: "passed", complete: false }],
      }, "INCOMPLETE_EVIDENCE"],
      [{
        checks: [...passingChecks, { id: "second", status: "timeout", complete: true }],
      }, "FAILED_CHECK"],
      [{
        acceptance: [...passingAcceptance, { id: "A2", passed: false, complete: true }],
      }, "UNMET_ACCEPTANCE"],
      [{
        acceptance: [...passingAcceptance, { id: "A2", passed: true, complete: false }],
      }, "INCOMPLETE_EVIDENCE"],
    ];
    for (const [overrides, reason] of cases) {
      const result = verify(ready, evidence(ready, overrides));
      expect(result.accepted).toBe(false);
      expect(result.reason).toBe(reason);
      expect(result.state).toBe(ready);
      expect(result.facts).toEqual([]);
      expect(result.effects).toEqual([]);
    }
    expect(evidenceReason(ready, {
      checks: [{ id: "second", status: "failed", complete: true }],
    })).toBe("MISSING_CHECK_EVIDENCE");
    expect(evidenceReason(ready, {
      acceptance: [{ id: "A2", passed: false, complete: true }],
    })).toBe("MISSING_ACCEPTANCE_EVIDENCE");
    const completed = verify(ready, evidence(ready));
    expect(completed.accepted).toBe(true);
    expect(completed.state.observed).toBe("completed");
  });

  test("completes once on current complete daemon evidence and rejects duplicates", () => {
    const ready = candidateState();
    const verified = verify(ready, evidence(ready));
    expect(verified.accepted).toBe(true);
    expect(verified.state).toMatchObject({
      desired: "completed",
      observed: "completed",
      completion: {
        evidenceId: "ev-1",
        contractRevision: 1,
        contentDigest: contract.contentDigest,
        subjectDigest: CANDIDATE_DIGEST,
        baseSha: BASE_SHA,
      },
      lastEvidence: {
        id: "ev-1",
        contractRevision: 1,
        subjectDigest: CANDIDATE_DIGEST,
        current: true,
        complete: true,
        decision: "passed",
      },
    });
    expect(verified.facts).toEqual([expect.objectContaining({
      type: "goal.completed", evidenceId: "ev-1", revision: verified.state.revision,
    })]);
    expect(verified.effects).toEqual([]);

    const duplicate = verify(verified.state, evidence(verified.state), {
      expectedRevision: verified.state.revision,
    });
    expect(duplicate.accepted).toBe(false);
    expect(duplicate.reason).toBe("DUPLICATE_COMPLETION");
    expect(duplicate.state).toBe(verified.state);
    expect(duplicate.facts).toEqual([]);
    expect(duplicate.effects).toEqual([]);
    expect(rejected(verified.state, {
      type: "worker.handoff",
      expectedRevision: verified.state.revision,
      attemptId: "attempt-2",
      claimedSuccess: true,
      candidateDigest: CANDIDATE_DIGEST,
    })).toBe("ALREADY_COMPLETED");
    expect(rejected(verified.state, {
      type: "control.stop", actor: "user", expectedRevision: verified.state.revision,
    })).toBe("ALREADY_COMPLETED");
  });

  test("rejects agent and stale contract amendments and invalidates prior evidence", () => {
    const active = confirmedState();
    expect(rejected(active, {
      type: "contract.amend",
      actor: "agent",
      expectedRevision: active.revision,
      expectedContractRevision: 1,
      draft: { goal: "Agent change" },
    })).toBe("UNAUTHORIZED_CONTRACT_CHANGE");
    expect(rejected(active, {
      type: "contract.amend",
      actor: "user",
      expectedRevision: active.revision,
      expectedContractRevision: 0,
      draft: { goal: "Stale change" },
    })).toBe("REVISION_CONFLICT");
    expect(rejected(active, {
      type: "contract.amend",
      actor: "user",
      expectedRevision: active.revision - 1,
      expectedContractRevision: 1,
      draft: { goal: "Stale change" },
    })).toBe("REVISION_CONFLICT");
    const invalid = transitionGoal(active, {
      type: "contract.amend",
      actor: "user",
      expectedRevision: active.revision,
      expectedContractRevision: 1,
      draft: { review: undefined },
    } as unknown as GoalEvent);
    expect(invalid.accepted).toBe(false);
    expect(invalid.reason).toBe("INVALID_CONTRACT_CHANGE");
    expect(invalid.detail).toBe("MISSING_REVIEW");

    const ready = handoff(active).state;
    const oldEvidence = evidence(ready);
    const amended = accepted(ready, {
      type: "contract.amend",
      actor: "user",
      expectedRevision: ready.revision,
      expectedContractRevision: 1,
      draft: { goal: "Raise the coverage requirement" },
    });
    expect(amended.state.contract.revision).toBe(2);
    expect(amended.state.contract.goal).toBe("Raise the coverage requirement");
    expect(amended.state.contract.contentDigest).not.toBe(contract.contentDigest);
    expect(amended.state.candidate).toBeUndefined();
    expect(amended.state.lastEvidence).toBeUndefined();
    expect(amended.facts[0]).toMatchObject({
      type: "contract.amended", contractRevision: 2,
    });
    expect(ready.contract).toBe(contract);
    expect(verify(amended.state, oldEvidence).reason).toBe("CONTRACT_REVISION_MISMATCH");
  });

  test("replays deterministically without mutating input state", () => {
    const run = () => {
      let state = initialGoalState("loop-1", contract);
      const transitions = [];
      const first = transitionGoal(state, confirmEvent());
      transitions.push(first);
      state = first.state;
      const second = transitionGoal(state, {
        type: "worker.handoff",
        expectedRevision: state.revision,
        attemptId: "attempt-1",
        claimedSuccess: true,
        candidateDigest: CANDIDATE_DIGEST,
      });
      transitions.push(second);
      state = second.state;
      const third = transitionGoal(state, {
        type: "verification.recorded",
        expectedRevision: state.revision,
        evidence: evidence(state),
      });
      transitions.push(third);
      return transitions;
    };
    const first = run();
    const second = run();
    expect(first).toStrictEqual(second);
    expect(first.map((item) => item.accepted)).toEqual([true, true, true]);
    expect(first[2].state.observed).toBe("completed");
    expect(first[2].effects).toEqual([]);
    expect(first[0].effects[0].key).toBe("loop-1.r1.admission.activate");
    expect(first[1].effects[0].key).toBe("loop-1.r2.verification.request");
    expect(draft.revision).toBe(0);
    expect(rejected(draft, { type: "unknown.event", expectedRevision: 0 } as unknown as GoalEvent))
      .toBe("INVALID_EVENT");
  });
});

describe("loop protocol DTOs", () => {
  const preview = previewGoal(previewParams(), FACTS);
  const digest = preview.contentDigest;
  const contractView = preview.contract;

  test("validates bounded loop commands separately from active M0 frame unions", () => {
    const commands = [
      command("loop.preview", previewParams()),
      command("loop.start", confirmParams(digest), { key: "start-1" }),
      command("loop.list", {}),
      command("loop.inspect", { loopId: "loop-1" }),
      command("loop.logs", { loopId: "loop-1", cursor: 2 }),
      command("loop.pause", { loopId: "loop-1", expectedRevision: 3 }, { key: "pause-1" }),
      command("loop.resume", { loopId: "loop-1", expectedRevision: 4 }, { key: "resume-1" }),
      command("loop.stop", { loopId: "loop-1", expectedRevision: 5 }, { key: "stop-1" }),
      command("loop.stop", {
        loopId: "loop-1", expectedRevision: 5, emergency: true,
      }, { key: "stop-2" }),
    ];
    for (const value of commands) {
      expect(loopCommandSchema.safeParse(value).success).toBe(true);
      expect(validateLoopCommand(value)).toMatchObject({ method: value.method, id: "req-1" });
    }
    const listed = validateLoopCommand(command("loop.list", {}));
    expect(listed.method === "loop.list" && listed.params.limit).toBe(50);
    const stopped = validateLoopCommand(command("loop.stop", {
      loopId: "loop-1", expectedRevision: 5,
    }, { key: "stop-3" }));
    expect(stopped.method === "loop.stop" && stopped.params.emergency).toBe(false);

    for (const value of [
      command("loop.preview", previewParams(), { key: "not-allowed" }),
      command("loop.start", confirmParams(digest)),
      command("loop.pause", { loopId: "loop-1", expectedRevision: 1 }),
      command("loop.pause", { loopId: "loop-1", expectedRevision: 1 }, { key: "bad key" }),
      command("loop.pause", { loopId: "loop-1", expectedRevision: -1 }, { key: "pause-1" }),
      command("loop.inspect", { loopId: "loop-1" }, { key: "read-only" }),
      command("loop.logs", { loopId: "loop-1", limit: 201 }),
      command("loop.list", { limit: 101 }),
      command("loop.start", { ...confirmParams(digest), confirm: false }, { key: "start-1" }),
      command("loop.start", { ...confirmParams(digest), confirmedDigest: "bad" }, { key: "start-1" }),
      command("loop.start", {
        ...confirmParams(digest),
        source: { kind: "yaml", content: "x".repeat(MAX_CONTRACT_BYTES + 1) },
      }, { key: "start-1" }),
      command("loop.stop", { loopId: "loop-1", expectedRevision: 1, emergency: "yes" },
        { key: "stop-1" }),
      command("loop.preview", { ...previewParams(), extra: "canary" }),
    ]) {
      const error = commandError(value);
      expect(error.code).toBe("INVALID_INPUT");
      expect(error.message).not.toContain("canary");
    }
    expect(commandError({ ...command("loop.list", {}), v: 2 })).toMatchObject({
      code: "INCOMPATIBLE", requestId: "req-1",
    });
    expect(commandError({ ...command("loop.list", {}), id: "" }).code).toBe("INVALID_INPUT");
    expect(commandError({ ...command("loop.list", {}), method: "loop.amend" }).code)
      .toBe("INVALID_INPUT");

    for (const value of [
      command("loop.preview", previewParams()),
      command("loop.stop", { loopId: "loop-1", expectedRevision: 1 }, { key: "stop-1" }),
    ]) {
      expect(() => validateFrame(value, "client")).toThrow(ProtocolError);
    }
    const welcome = negotiateHello({
      majors: [1],
      client: "cli",
      installation: { instance: "dev", installationId: "install-1" },
    }, { instance: "dev", installationId: "install-1" });
    expect(welcome.capabilities).toEqual(["daemon.status", "events.subscribe"]);
    for (const method of LOOP_METHODS) {
      expect(welcome.capabilities).not.toContain(method);
    }
  });

  test("rejects empty or duplicate checks and acceptance IDs in result contract views", () => {
    const preview = previewGoal(previewParams(), FACTS);
    const valid = preview.contract;
    expect(loopContractViewSchema.safeParse(valid).success).toBe(true);
    const duplicatedAcceptance = [...valid.acceptance, { ...valid.acceptance[0] }];
    for (const broken of [
      { ...valid, checks: [] },
      { ...valid, acceptance: [], requiredAcceptanceIds: [] },
      { ...valid, checks: [...valid.checks, { ...valid.checks[0] }] },
      { ...valid, acceptance: duplicatedAcceptance },
      {
        ...valid,
        acceptance: duplicatedAcceptance,
        requiredAcceptanceIds: duplicatedAcceptance.map((item) => item.id),
      },
      { ...valid, requiredAcceptanceIds: [...valid.requiredAcceptanceIds, valid.requiredAcceptanceIds[0]] },
    ]) {
      expect(loopContractViewSchema.safeParse(broken).success).toBe(false);
    }
    expect(() => validateLoopResult({
      v: 1, id: "res-1", kind: "result", method: "loop.preview",
      result: { ...preview, contract: { ...valid, checks: [] } },
    })).toThrow(ProtocolError);
    expect(previewReason(() => previewGoal(previewParams({
      source: plainSource({ checks: [] }),
    }), FACTS))).toBe("MISSING_CHECKS");
    expect(previewReason(() => previewGoal(previewParams({
      source: plainSource({ acceptance: [] }),
    }), FACTS))).toBe("MISSING_ACCEPTANCE");
  });

  test("validates loop results and revision conflict payloads", () => {
    const resultEnvelopes = [
      { v: 1, id: "res-1", kind: "result", method: "loop.preview", result: preview },
      {
        v: 1, id: "res-2", kind: "result", method: "loop.start",
        result: {
          loopId: "loop-1", runId: "run-1", revision: 1, contentDigest: digest,
          desired: "running", observed: "active",
        },
      },
      {
        v: 1, id: "res-3", kind: "result", method: "loop.list",
        result: {
          loops: [{
            loopId: "loop-1",
            projectId: "proj-1",
            projectRoot: PROJECT_ROOT,
            goal: "Fix the failing fixture",
            revision: 4,
            contractRevision: 1,
            contentDigest: digest,
            desired: "running",
            observed: "active",
            lastSequence: 9,
          }],
          lastSequence: 9,
        },
      },
      {
        v: 1, id: "res-4", kind: "result", method: "loop.inspect",
        result: {
          loopId: "loop-1",
          project: { projectId: "proj-1", root: PROJECT_ROOT },
          contract: contractView,
          revision: 4,
          desired: "running",
          observed: "active",
          usage: { attempts: 1, iterations: 2, toolCalls: 3, durationMs: 4, costMicros: 5 },
          latestEvidence: null,
          pendingEffects: ["effect-key-1"],
          stop: null,
          blockedReason: null,
          lastSequence: 9,
        },
      },
      {
        v: 1, id: "res-5", kind: "result", method: "loop.logs",
        result: {
          entries: [{
            sequence: 7,
            type: "goal.confirmed",
            timestamp: "2026-01-02T03:04:05Z",
            correlationId: "op-1",
            summary: "Goal confirmed",
          }],
          nextCursor: 7,
          lastSequence: 9,
        },
      },
      {
        v: 1, id: "res-6", kind: "result", method: "loop.pause",
        result: { loopId: "loop-1", revision: 5, desired: "paused", observed: "pausing" },
      },
      {
        v: 1, id: "res-7", kind: "result", method: "loop.resume",
        result: { loopId: "loop-1", revision: 6, desired: "running", observed: "active" },
      },
      {
        v: 1, id: "res-8", kind: "result", method: "loop.stop",
        result: {
          loopId: "loop-1", revision: 7, desired: "stopped", observed: "stopped",
          emergency: true,
        },
      },
    ];
    for (const value of resultEnvelopes) {
      expect(loopResultSchema.safeParse(value).success).toBe(true);
      expect(validateLoopResult(value)).toMatchObject({ method: value.method, id: value.id });
    }
    for (const value of [
      { ...resultEnvelopes[5], result: {
        loopId: "loop-1", revision: 5, desired: "paused", observed: "active",
      } },
      { ...resultEnvelopes[7], result: {
        loopId: "loop-1", revision: 7, desired: "paused", observed: "stopped", emergency: false,
      } },
      { ...resultEnvelopes[1], result: { loopId: "loop-1", revision: 1 } },
      { ...resultEnvelopes[0], result: { ...preview, executionStarted: true } },
      { ...resultEnvelopes[0], result: { ...preview, contentDigest: "f".repeat(64) } },
    ]) {
      expect(() => validateLoopResult(value)).toThrow(ProtocolError);
    }
    expect(loopPreviewResultSchema.safeParse(preview).success).toBe(true);

    const conflict = {
      code: "CONFLICT",
      reason: "REVISION_CONFLICT",
      message: "Revision conflict",
      retryable: false,
      expectedRevision: 3,
      currentRevision: 4,
    } as const;
    expect(loopRevisionConflictSchema.parse(conflict)).toEqual(conflict);
    expect(loopErrorSchema.safeParse(conflict).success).toBe(true);
    expect(loopErrorSchema.safeParse({
      code: "CONFLICT", reason: "REVISION_CONFLICT", message: "Revision conflict",
      retryable: false,
    }).success).toBe(false);
    expect(loopFailureReasonSchema.safeParse("STALE_CONFIRMATION").success).toBe(true);
    expect(loopFailureReasonSchema.safeParse("CANARY").success).toBe(false);
    expect(loopErrorSchema.safeParse({
      code: "INVALID_INPUT",
      reason: "STALE_CONFIRMATION",
      message: "Confirmation is stale",
      retryable: false,
    }).success).toBe(true);
  });
});

describe("daemon goal preview", () => {
  test("previews plain and explicit bounded YAML contracts without executing", () => {
    const factsCopy = structuredClone(FACTS);
    const plain = previewGoal(previewParams(), FACTS);
    expect(plain).toMatchObject({
      contentDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      confirmationRequired: true,
      executionStarted: false,
      contract: {
        revision: 1,
        source: "plain",
        goal: "Fix the failing fixture",
        requiredAcceptanceIds: ["A1"],
        review: { path: "independent", required: true },
        policy: { mode: "goal", delivery: "local" },
        limits: LIMITS,
        model: { provider: "test", model: "model-1" },
        project: { projectId: "proj-1", root: PROJECT_ROOT },
        baseSha: BASE_SHA,
        excludedDirtyPaths: ["notes.md", "src/a.ts"],
      },
    });
    expect(loopPreviewResultSchema.safeParse(plain).success).toBe(true);
    expect(validateLoopResult({
      v: 1, id: "req-1", kind: "result", method: "loop.preview", result: plain,
    })).toMatchObject({ method: "loop.preview" });

    const yaml = previewGoal({
      projectPath: PROJECT_ROOT,
      source: { kind: "yaml", content: YAML_CONTRACT },
    }, FACTS);
    expect(yaml.executionStarted).toBe(false);
    expect(yaml.contract).toMatchObject({
      source: "yaml",
      goal: "Fix the failing fixture",
      acceptance: [{ id: "A1", statement: "Fixture passes" }],
      requiredAcceptanceIds: ["A1"],
      checks: [{ id: "unit", argv: ["pnpm", "test"], timeoutMs: 60_000 }],
      review: { path: "independent", required: true },
      policy: { mode: "goal", delivery: "local" },
      limits: LIMITS,
      model: { provider: "test", model: "model-1" },
      baseSha: BASE_SHA,
      excludedDirtyPaths: ["notes.md", "src/a.ts"],
    });
    expect(yaml.contentDigest).not.toBe(plain.contentDigest);
    const reordered = previewGoal({
      projectPath: PROJECT_ROOT,
      source: { kind: "yaml", content: YAML_CONTRACT.replace(
        "max_attempts: 3\n  max_iterations: 10",
        "max_iterations: 10\n  max_attempts: 3",
      ) },
    }, { ...FACTS, excludedDirtyPaths: ["src/a.ts", "notes.md"] });
    expect(reordered.contentDigest).toBe(yaml.contentDigest);
    expect(FACTS).toEqual(factsCopy);
  });

  test("rejects unsupported policies, missing fields and invalid caps with explicit reasons", () => {
    const cases: Array<[() => unknown, string]> = [
      [() => previewGoal(previewParams({
        source: plainSource({ policy: { mode: "scheduled", delivery: "local" } }),
      }), FACTS), "UNSUPPORTED_POLICY"],
      [() => previewGoal(previewParams({
        source: plainSource({ policy: { mode: "goal", delivery: "pr" } }),
      }), FACTS), "UNSUPPORTED_POLICY"],
      [() => previewGoal(previewParams({ source: plainSource({ model: undefined }) }), FACTS),
        "MISSING_MODEL"],
      [() => previewGoal(previewParams({
        source: plainSource({ model: { provider: "test", model: "bad model" } }),
      }), FACTS), "INVALID_MODEL"],
      [() => previewGoal(previewParams({ source: plainSource({ checks: undefined }) }), FACTS),
        "MISSING_CHECKS"],
      [() => previewGoal(previewParams({ source: plainSource({ checks: [] }) }), FACTS),
        "MISSING_CHECKS"],
      [() => previewGoal(previewParams({
        source: plainSource({ checks: [{ id: "unit", argv: [], timeoutMs: 1000 }] }),
      }), FACTS), "INVALID_CHECKS"],
      [() => previewGoal(previewParams({ source: plainSource({ review: undefined }) }), FACTS),
        "MISSING_REVIEW"],
      [() => previewGoal(previewParams({
        source: plainSource({ review: { path: "none" } }),
      }), FACTS), "UNSUPPORTED_REVIEW"],
      [() => previewGoal(previewParams({ projectPath: "relative/repo" }), FACTS),
        "UNRESOLVED_SCOPE"],
      [() => previewGoal(previewParams({ projectPath: "/tmp/other-project" }), FACTS),
        "UNRESOLVED_SCOPE"],
      [() => previewGoal(previewParams(), {
        ...FACTS, project: { projectId: "proj-1", root: "relative" },
      }), "UNRESOLVED_SCOPE"],
      [() => previewGoal(previewParams(), { ...FACTS, baseSha: "bad" }),
        "INVALID_BASE_SHA"],
      [() => previewGoal(previewParams({
        source: plainSource({ limits: { ...LIMITS, maxAttempts: 0 } }),
      }), FACTS), "ZERO_ATTEMPTS"],
      [() => previewGoal(previewParams({
        source: plainSource({ limits: { ...LIMITS, maxAttempts: undefined } }),
      }), FACTS), "INVALID_CAPS"],
      [() => previewGoal(previewParams({
        source: plainSource({ limits: { ...LIMITS, maxCostMicros: 0 } }),
      }), FACTS), "INVALID_CAPS"],
      [() => previewGoal(previewParams({ source: plainSource({ goal: undefined }) }), FACTS),
        "MISSING_GOAL"],
      [() => previewGoal(previewParams({ source: plainSource({ acceptance: undefined }) }), FACTS),
        "MISSING_ACCEPTANCE"],
      [() => previewGoal({
        projectPath: PROJECT_ROOT,
        source: {
          kind: "yaml",
          content: YAML_CONTRACT.replace("mode: goal", "mode: scheduled"),
        },
      }, FACTS), "UNSUPPORTED_POLICY"],
      [() => previewGoal({
        projectPath: PROJECT_ROOT,
        source: { kind: "yaml", content: `${YAML_CONTRACT}unexpected: true\n` },
      }, FACTS), "INVALID_CONTRACT"],
    ];
    for (const [action, reason] of cases) {
      expect(previewReason(action), reason).toBe(reason);
    }
  });

  test("bounds YAML and never leaks contract content or parser diagnostics", () => {
    const malformed = previewError(() => previewGoal({
      projectPath: PROJECT_ROOT,
      source: { kind: "yaml", content: "goal: [canary-secret\n" },
    }, FACTS));
    expect(malformed.reason).toBe("INVALID_YAML");
    expect(malformed.message).not.toContain("canary");
    for (const content of [
      "a: &anchor canary-secret\nb: *anchor\n",
      "goal: one\ngoal: canary-secret\n",
      "goal: !!str canary-secret\n",
      "- canary-secret\n",
      "unexpected: canary-secret\n",
    ]) {
      const error = previewError(() => previewGoal({
        projectPath: PROJECT_ROOT,
        source: { kind: "yaml", content },
      }, FACTS));
      expect(["INVALID_YAML", "INVALID_CONTRACT"]).toContain(error.reason);
      expect(error.message).not.toContain("canary");
    }
    const large = previewError(() => previewGoal({
      projectPath: PROJECT_ROOT,
      source: { kind: "yaml", content: `goal: canary-secret\n#${"x".repeat(MAX_CONTRACT_BYTES)}` },
    }, FACTS));
    expect(large.reason).toBe("CONTRACT_TOO_LARGE");
    expect(large.message).not.toContain("canary");
  });

  test("binds confirmation to resolved content and rejects changed facts", () => {
    const preview = previewGoal(previewParams(), FACTS);
    const confirmed = confirmGoalStart(confirmParams(preview.contentDigest), FACTS);
    expect(confirmed.contract.contentDigest).toBe(preview.contentDigest);
    expect(confirmed.preview).toEqual(preview);
    expect(confirmed.confirmedDigest).toBe(preview.contentDigest);

    expect(previewReason(() => confirmGoalStart({
      ...confirmParams(preview.contentDigest),
      confirm: false,
    } as unknown as LoopStartParams, FACTS))).toBe("CONFIRMATION_REQUIRED");
    expect(previewReason(() => confirmGoalStart({
      projectPath: PROJECT_ROOT,
      source: plainSource(),
      confirmedDigest: preview.contentDigest,
    } as unknown as LoopStartParams, FACTS))).toBe("CONFIRMATION_REQUIRED");
    expect(previewReason(() => confirmGoalStart(confirmParams(preview.contentDigest, {
      source: plainSource({ model: undefined }),
    }), FACTS))).toBe("MISSING_MODEL");
    expect(previewReason(() => confirmGoalStart(confirmParams("0".repeat(64)), FACTS)))
      .toBe("STALE_CONFIRMATION");

    for (const changedFacts of [
      { ...FACTS, baseSha: "c".repeat(40) },
      { ...FACTS, excludedDirtyPaths: ["notes.md"] },
      { ...FACTS, excludedDirtyPaths: ["notes.md", "src/a.ts", "src/b.ts"] },
      { ...FACTS, project: { projectId: "proj-2", root: PROJECT_ROOT } },
    ]) {
      expect(previewReason(() => confirmGoalStart(confirmParams(preview.contentDigest), changedFacts)))
        .toBe("STALE_CONFIRMATION");
    }
    expect(previewReason(() => confirmGoalStart(confirmParams(preview.contentDigest, {
      projectPath: "/tmp/other-project",
    }), FACTS))).toBe("UNRESOLVED_SCOPE");
    const movedFacts = {
      ...FACTS,
      project: { projectId: "proj-1", root: "/tmp/moved-project" },
    };
    expect(previewReason(() => confirmGoalStart(confirmParams(preview.contentDigest, {
      projectPath: "/tmp/moved-project",
    }), movedFacts))).toBe("STALE_CONFIRMATION");
    expect(previewReason(() => confirmGoalStart(confirmParams(preview.contentDigest, {
      source: plainSource({ goal: "Changed after preview" }),
    }), FACTS))).toBe("STALE_CONFIRMATION");
    const reordered = confirmGoalStart(confirmParams(preview.contentDigest), {
      ...FACTS,
      excludedDirtyPaths: ["src/a.ts", "notes.md"],
    });
    expect(reordered.contract.contentDigest).toBe(preview.contentDigest);
  });

  test("rejects mixed YAML/plain sources directly without silently dropping inline fields", () => {
    const yamlOnly = previewGoal({
      projectPath: PROJECT_ROOT,
      source: { kind: "yaml", content: YAML_CONTRACT },
    }, FACTS);
    const plainOnly = previewGoal(previewParams(), FACTS);
    expect(confirmGoalStart(confirmParams(yamlOnly.contentDigest, {
      source: { kind: "yaml", content: YAML_CONTRACT },
    }), FACTS).contract.contentDigest).toBe(yamlOnly.contentDigest);
    expect(confirmGoalStart(confirmParams(plainOnly.contentDigest), FACTS)
      .contract.contentDigest).toBe(plainOnly.contentDigest);

    const inlineCanary = "inline-must-not-be-dropped";
    const mixedFields: ReadonlyArray<readonly [string, unknown]> = [
      ["goal", inlineCanary],
      ["model", { provider: "inline", model: "inline-model" }],
      ["checks", [{ id: "inline", argv: ["true"], timeoutMs: 1000 }]],
      ["acceptance", [{ id: "A9", statement: "Inline only" }]],
      ["review", { path: "independent" }],
      ["policy", { mode: "goal", delivery: "local" }],
      ["limits", { ...LIMITS, maxAttempts: 99 }],
      ["maxAttempts", 99],
      ["maxIterations", 99],
      ["maxToolCalls", 99],
      ["maxDurationMs", 99],
      ["maxCostMicros", 99],
      ["max_attempts", 99],
      ["max_iterations", 99],
      ["max_tool_calls", 99],
      ["max_duration_ms", 99],
      ["max_cost_micros", 99],
    ];
    for (const [field, value] of mixedFields) {
      const source = { kind: "yaml", content: YAML_CONTRACT, [field]: value };
      expect(previewReason(() => previewGoal(previewParams({ source }), FACTS)), field)
        .toBe("INVALID_CONTRACT");
      expect(previewReason(() => confirmGoalStart(
        confirmParams(yamlOnly.contentDigest, { source }),
        FACTS,
      )), field).toBe("INVALID_CONTRACT");
    }
    const mixedGoal = previewError(() => previewGoal(previewParams({
      source: { kind: "yaml", content: YAML_CONTRACT, goal: inlineCanary },
    }), FACTS));
    expect(mixedGoal.reason).toBe("INVALID_CONTRACT");
    expect(mixedGoal.message).not.toContain(inlineCanary);

    for (const source of [
      plainSource({ content: YAML_CONTRACT }),
      plainSource({ content: "" }),
      plainSource({ surprise: "x" }),
    ]) {
      expect(previewReason(() => previewGoal(previewParams({ source }), FACTS)))
        .toBe("INVALID_CONTRACT");
      expect(previewReason(() => confirmGoalStart(
        confirmParams(plainOnly.contentDigest, { source }),
        FACTS,
      ))).toBe("INVALID_CONTRACT");
    }
  });
});

describe("M0 configuration compatibility", () => {
  test("allows empty config documents while rejecting explicit null YAML", () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "looper-goal-config-")));
    try {
      const home = join(root, "runtime");
      mkdirSync(home);
      const options = { instance: "test" as const, userHome: root, home, env: {} };
      const file = join(home, "config.yaml");
      for (const contents of ["", "# comment only\n"]) {
        writeFileSync(file, contents);
        expect(resolveConfig(options)).toMatchObject({ schemaVersion: 1, home });
      }
      for (const contents of ["null\n", "null", "~\n", "null # comment\n"]) {
        writeFileSync(file, contents);
        expect(() => resolveConfig(options), JSON.stringify(contents)).toThrow(ConfigError);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
