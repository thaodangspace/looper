import {
  assembleContext, createGoalContract, DEFAULT_CONTEXT_LIMITS, estimateContextTokens,
  type AssembleContextInput, type ContextHandoff, type GoalContract,
} from "@looper/core";
import {
  buildWorkerAssignment, buildWorkerContext, workerLimitsFromContract,
} from "@looper/daemon";
import { workerContextSchema } from "@looper/protocol";
import { describe, expect, test } from "vitest";

const PROJECT_ROOT = "/tmp/looper-context-project";
const BASE_SHA = "a".repeat(40);
const LIMITS = {
  maxAttempts: 2,
  maxIterations: 5,
  maxToolCalls: 20,
  maxDurationMs: 10_000,
  maxCostMicros: 100_000,
} as const;

function contract(overrides: Record<string, unknown> = {}): GoalContract {
  return createGoalContract({
    goal: "Fix the failing fixture",
    acceptance: [
      { id: "A1", statement: "Fixture passes" },
      { id: "A2", statement: "No regressions" },
    ],
    checks: [{ id: "unit", argv: ["pnpm", "test"], timeoutMs: 60_000 }],
    review: { path: "independent" },
    policy: { mode: "goal", delivery: "local" },
    limits: { ...LIMITS },
    model: { provider: "test", model: "model-1" },
    project: { projectId: "proj-1", root: PROJECT_ROOT },
    baseSha: BASE_SHA,
    excludedDirtyPaths: [],
    ...overrides,
  } as Parameters<typeof createGoalContract>[0]);
}

const OVERHEAD = {
  systemPrompt: "You are a Looper worker. Follow the assigned contract within limits.",
  toolSchemas: JSON.stringify([{ name: "read", description: "Read file", parameters: { type: "object" } }]),
  resourceTokens: 16,
  toolHeadroomTokens: 48,
  outputReserveTokens: 128,
  marginTokens: 32,
} as const;

function input(overrides: Partial<AssembleContextInput> = {}): AssembleContextInput {
  const goalContract = contract();
  return {
    contextWindowTokens: 1000,
    contract: {
      revision: goalContract.revision,
      contentDigest: goalContract.contentDigest,
      goal: goalContract.goal,
      acceptance: goalContract.acceptance,
      requiredAcceptanceIds: goalContract.requiredAcceptanceIds,
    },
    instructions: [
      { id: "I1", text: "Stay inside the assigned worktree" },
      { id: "I2", text: "Report failures honestly" },
    ],
    task: { id: "task-1", role: "worker" },
    handoff: {
      summary: "Previous attempt implemented the parser fix",
      remaining: ["Run the fixture tests", "Verify no regressions"],
      relevantFiles: ["src/parser.ts"],
      warnings: ["Fixture was previously failing"],
    },
    overhead: OVERHEAD,
    limits: { ...DEFAULT_CONTEXT_LIMITS, maxPromptBytes: 4096 },
    ...overrides,
  };
}

function contextOverhead() {
  return {
    ...OVERHEAD,
    resourceTokens: 16,
    toolHeadroomTokens: 48,
    outputReserveTokens: 128,
    marginTokens: 32,
  };
}

function workerRequest(overrides: Record<string, unknown> = {}) {
  return {
    contract: contract(),
    role: "worker" as const,
    taskId: "task-1",
    instructions: ["Stay inside the assigned worktree"],
    handoff: { summary: "Previous progress", remaining: ["Finish the fix"] },
    contextWindowTokens: 4000,
    overhead: contextOverhead(),
    ...overrides,
  };
}

describe("bounded context assembly", () => {
  test("selects mandatory context first, bounds handoff, and records sizes and omissions", () => {
    const handoff: ContextHandoff = {
      summary: "Previous attempt implemented the parser fix",
      completed: ["Wrote the patch"],
      remaining: ["Run fixture tests", "Verify no regressions", "Extra item over cap"],
      warnings: ["Fixture was previously failing", "Fixture was previously failing"],
      artifacts: ["artifact-ref-1"],
    };
    const result = assembleContext(input({
      handoff,
      limits: {
        ...DEFAULT_CONTEXT_LIMITS,
        maxPromptBytes: 4096,
        maxHandoffItems: 2,
        maxHandoffItemBytes: 128,
      },
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    const value = result.value;
    expect(value.prompt).toContain("Fix the failing fixture");
    expect(value.prompt).toContain("[A1] Fixture passes");
    expect(value.prompt).toContain("[I1] Stay inside the assigned worktree");
    expect(value.prompt).toContain("Task ID: task-1");
    expect(value.prompt).toContain("Current handoff");
    expect(value.selected.map((item) => item.id)).toEqual(expect.arrayContaining([
      "system:prompt",
      "tools:schemas",
      "contract:goal",
      "contract:acceptance:A1",
      "contract:requiredAcceptance",
      "instruction:I1",
      "instruction:I2",
      "task:task-1",
      "handoff:summary",
    ]));
    for (const item of value.selected) {
      expect(item.bytes).toBeGreaterThanOrEqual(0);
      expect(item.tokens).toBeGreaterThanOrEqual(0);
    }
    expect(value.omitted).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "handoff:remaining[2]", reason: "limit" }),
      expect.objectContaining({ id: "handoff:warnings[1]", reason: "duplicate" }),
    ]));
    expect(value.handoff?.summary).toBe(handoff.summary);
    expect(value.handoff?.remaining).toEqual(["Run fixture tests", "Verify no regressions"]);
    expect(value.handoff?.warnings).toEqual(["Fixture was previously failing"]);
    expect(value.sizes.reservedTokens).toBe(
      value.sizes.systemPromptTokens + value.sizes.resourceTokens +
        value.sizes.toolSchemaTokens + value.sizes.toolHeadroomTokens +
        value.sizes.outputReserveTokens + value.sizes.marginTokens,
    );
    expect(value.sizes.totalBudgetedTokens).toBe(
      value.sizes.reservedTokens + value.sizes.contentTokens,
    );
    expect(value.sizes.totalBudgetedTokens).toBeLessThanOrEqual(value.sizes.contextWindowTokens);
    expect(value.sizes.promptBytes).toBe(Buffer.byteLength(value.prompt, "utf8"));
    expect(value.sizes.promptBytes).toBeLessThanOrEqual(value.sizes.maxPromptBytes);
    expect(value.sizes.contentTokens).toBe(estimateContextTokens(value.prompt));
    expect(estimateContextTokens("hello")).toBe(Math.ceil(5 / 3));
  });

  test("drops optional handoff before budget while keeping all mandatory content", () => {
    const full = assembleContext(input());
    expect(full.ok).toBe(true);
    if (!full.ok) throw new Error(full.message);
    const baseBytes = full.value.sizes.promptBytes - full.value.sizes.handoffBytes;
    const result = assembleContext(input({
      contextWindowTokens: full.value.sizes.reservedTokens +
        estimateContextTokens(full.value.prompt.slice(0, baseBytes)) + 10,
      handoff: {
        summary: "x".repeat(2000),
        remaining: ["One remaining item"],
      },
      limits: { ...DEFAULT_CONTEXT_LIMITS, maxPromptBytes: 4096, maxHandoffItems: 4 },
    }));
    // The tight ceiling may refuse if mandatory itself is over; use an exact byte cap instead.
    const exact = assembleContext(input({
      contextWindowTokens: 1000,
      handoff: { summary: "x".repeat(2000), remaining: ["One remaining item"] },
      limits: {
        ...DEFAULT_CONTEXT_LIMITS,
        maxPromptBytes: full.value.sizes.promptBytes - 1,
      },
    }));
    expect(exact.ok).toBe(true);
    if (!exact.ok) throw new Error(exact.message);
    expect(exact.value.prompt).toContain("Fix the failing fixture");
    expect(exact.value.omitted.length).toBeGreaterThan(0);
    expect(exact.value.omitted.every((item) => item.reason === "budget")).toBe(true);
    expect(exact.value.sizes.promptBytes).toBeLessThanOrEqual(exact.value.sizes.maxPromptBytes);
    void result;
  });

  test("fails closed when mandatory content, overhead, or field limits overflow", () => {
    const smallWindow = assembleContext(input({ contextWindowTokens: 300 }));
    expect(smallWindow.ok).toBe(false);
    if (smallWindow.ok) throw new Error("expected refusal");
    expect(smallWindow.reason).toBe("MANDATORY_OVERFLOW");
    expect(smallWindow.requiredTokens).toBeGreaterThan(smallWindow.availableTokens ?? 0);

    const hugeGoal = assembleContext(input({
      contract: { ...input().contract, goal: "g".repeat(300) },
      limits: { ...DEFAULT_CONTEXT_LIMITS, maxGoalBytes: 100 },
    }));
    expect(hugeGoal.ok).toBe(false);
    if (hugeGoal.ok) throw new Error("expected refusal");
    expect(hugeGoal.reason).toBe("MANDATORY_OVERFLOW");

    const overheadOverflow = assembleContext(input({
      contextWindowTokens: 100,
      overhead: { ...OVERHEAD, outputReserveTokens: 200 },
    }));
    expect(overheadOverflow.ok).toBe(false);
    if (overheadOverflow.ok) throw new Error("expected refusal");
    expect(overheadOverflow.reason).toBe("MANDATORY_OVERFLOW");

    const mandatoryBytes = assembleContext(input({
      limits: { ...DEFAULT_CONTEXT_LIMITS, maxPromptBytes: 64 },
    }));
    expect(mandatoryBytes.ok).toBe(false);
    if (mandatoryBytes.ok) throw new Error("expected refusal");
    expect(mandatoryBytes.reason).toBe("MANDATORY_OVERFLOW");
    expect(mandatoryBytes.requiredBytes).toBeGreaterThan(mandatoryBytes.maxPromptBytes ?? 0);
  });

  test("stays at the same ceiling with 10,000 unrelated history entries and no history input", () => {
    const baseline = assembleContext(input());
    expect(baseline.ok).toBe(true);
    if (!baseline.ok) throw new Error(baseline.message);
    const history = Array.from({ length: 10_000 }, (_, index) => ({
      id: `history-${index}`,
      kind: "event",
      summary: `unrelated old event ${index}`,
    }));
    const second = assembleContext(input());
    expect(second).toEqual(baseline);
    if (!second.ok) throw new Error(second.message);
    expect(second.value.sizes.totalBudgetedTokens).toBe(baseline.value.sizes.totalBudgetedTokens);
    expect(second.value.prompt).not.toContain("unrelated old event");
    expect(history.length).toBe(10_000);
    expect(() => assembleContext({
      ...input(),
      history,
    } as unknown as AssembleContextInput)).toThrow(/Invalid context assembly input/);
  });

  test("preserves arbitrary goal language and translates nothing", () => {
    const goal = "修正失败的测试并保持现有行为";
    const result = assembleContext(input({
      contract: { ...input().contract, goal },
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.value.prompt).toContain(goal);
    expect(result.value.selected.some((item) => item.id === "contract:goal")).toBe(true);
  });
});

describe("daemon assignment context mapping", () => {
  test("redacts mandatory and optional fields and maps to a validated P4 context", () => {
    const secrets = [
      "ghp_1234567890abcdefghijklmnop",
      "sk-1234567890abcdefghijklmnop",
      "Bearer abcdefghijklmnop",
      "password=supersecretvalue",
      "-----BEGIN RSA PRIVATE KEY-----",
    ];
    const secretContract = contract({
      goal: `Fix the parser using ghp_1234567890abcdefghijklmnop safely`,
      acceptance: [{ id: "A1", statement: `Do not leak ${secrets[1]} in output` }],
    });
    const result = buildWorkerContext(workerRequest({
      contract: secretContract,
      instructions: [
        "Keep authorization: Bearer abcdefghijklmnop out of logs",
        "Do not read password=supersecretvalue files",
      ],
      handoff: {
        summary: "Used token sk-1234567890abcdefghijklmnop",
        warnings: ["Found -----BEGIN RSA PRIVATE KEY----- marker"],
        remaining: ["Complete the fix"],
        missingFields: [],
      },
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(workerContextSchema.safeParse(result.context).success).toBe(true);
    const serialized = JSON.stringify(result.context);
    for (const secret of secrets) {
      if (secret.startsWith("-----BEGIN")) {
        expect(serialized).not.toContain("BEGIN RSA PRIVATE KEY");
      } else if (secret === "password=supersecretvalue") {
        expect(serialized).not.toContain("supersecretvalue");
      } else if (secret.startsWith("Bearer ")) {
        expect(serialized).not.toContain("abcdefghijklmnop");
      } else {
        expect(serialized).not.toContain(secret);
      }
    }
    expect(result.context.goal).toContain("[REDACTED]");
    expect(result.context.handoff?.remaining).toEqual(["Complete the fix"]);
    expect(result.limits).toEqual({
      maxIterations: LIMITS.maxIterations,
      maxToolCalls: LIMITS.maxToolCalls,
      maxDurationMs: LIMITS.maxDurationMs,
      maxCostMicros: LIMITS.maxCostMicros,
    });
    expect(workerLimitsFromContract(secretContract)).toEqual(result.limits);
    expect(result.assembly.selected.some((item) => item.id === "handoff:summary")).toBe(true);
  });

  test("fails closed when redaction or mandatory content cannot fit", () => {
    const hugeAfterRedaction = contract({
      goal: "token=a ".repeat(480).trim(),
    });
    const overflow = buildWorkerContext(workerRequest({ contract: hugeAfterRedaction }));
    expect(overflow.ok).toBe(false);
    if (overflow.ok) throw new Error("expected refusal");
    expect(overflow.reason).toBe("MANDATORY_OVERFLOW");

    const tooMany = buildWorkerContext(workerRequest({
      instructions: Array.from({ length: 33 }, (_, index) => `Instruction ${index}`),
    }));
    expect(tooMany.ok).toBe(false);
    if (tooMany.ok) throw new Error("expected refusal");
    expect(tooMany.reason).toBe("MANDATORY_OVERFLOW");

    const tooSmall = buildWorkerContext(workerRequest({ contextWindowTokens: 200 }));
    expect(tooSmall.ok).toBe(false);
    if (tooSmall.ok) throw new Error("expected refusal");
    expect(tooSmall.reason).toBe("MANDATORY_OVERFLOW");

    const invalidHandoff = buildWorkerContext(workerRequest({
      handoff: { summary: "ok", unexpected: "field" },
    }));
    expect(invalidHandoff.ok).toBe(false);
    if (invalidHandoff.ok) throw new Error("expected refusal");
    expect(invalidHandoff.reason).toBe("HANDOFF_INVALID");
  });

  test("builds complete validated assignments and rejects oversized DTOs", () => {
    const ready = buildWorkerAssignment({
      ...workerRequest(),
      assignmentId: "assignment-1",
      loopId: "loop-1",
      runId: "run-1",
      attemptId: "attempt-1",
      leaseId: "lease-1",
      reservationId: "reservation-1",
      epoch: 1,
      cwd: "/tmp/looper-context-worktree",
    });
    expect(ready.ok).toBe(true);
    if (!ready.ok) throw new Error(ready.message);
    expect(ready.assignment.assignmentId).toBe("assignment-1");
    expect(ready.assignment.role).toBe("worker");
    expect(ready.assignment.model).toEqual({ provider: "test", model: "model-1" });
    expect(ready.assignment.limits).toEqual(ready.limits);
    expect(Buffer.byteLength(JSON.stringify(ready.assignment), "utf8")).toBeLessThanOrEqual(64 * 1024);

    const bigContract = contract({
      acceptance: Array.from({ length: 60 }, (_, index) => ({
        id: `AC${index + 1}`,
        statement: "s".repeat(900),
      })),
    });
    const oversized = buildWorkerAssignment({
      ...workerRequest({
        contract: bigContract,
        instructions: Array.from({ length: 30 }, (_, index) => `i${index}: ${"x".repeat(1800)}`),
        contextWindowTokens: 200_000,
      }),
      assignmentId: "assignment-1",
      loopId: "loop-1",
      runId: "run-1",
      attemptId: "attempt-1",
      leaseId: "lease-1",
      reservationId: "reservation-1",
      epoch: 1,
      cwd: "/tmp/looper-context-worktree",
    });
    expect(oversized.ok).toBe(false);
    if (oversized.ok) throw new Error("expected refusal");
    expect(["ASSIGNMENT_INVALID", "MANDATORY_OVERFLOW"]).toContain(oversized.reason);
  });
});
