import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkInputDigest, createGoalContract, initialGoalState, transitionGoal,
  verificationInputDigest,
  type AttemptLimits, type CheckCommand, type GoalContract, type GoalContractInput,
} from "@looper/core";
import type { WorkerUsageMessage } from "@looper/protocol";
import {
  STORE_MIGRATIONS, STORE_SCHEMA_VERSION, captureCandidateState, commitVerifiedTree,
  ensureWorkspace, executeVerificationCheck, openStore, readWorkspaceFacts,
  recheckVerifiedCommit, redactText, runGit,
  verifyCandidate,
  type Store, type StoreFaults,
  type ReviewerExecutorRequest, type VerifyCandidateInput,
  type VerificationSuccess, type WorkerSettlement,
} from "@looper/daemon";
import { afterEach, describe, expect, test } from "vitest";
import { createTestHome, type TestHome } from "../support/home.js";
import {
  createGitRepoFixture, type GitRepoFixture,
} from "../support/repo.js";

const LIMITS: AttemptLimits = {
  maxAttempts: 4,
  maxIterations: 10,
  maxToolCalls: 100,
  maxDurationMs: 10_000,
  maxCostMicros: 100_000,
};

const NODE = process.execPath;
const fixtures: GitRepoFixture[] = [];
const homes: TestHome[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // Keep teardown going after a failed assertion.
    }
  }
  for (const home of homes.splice(0)) home.dispose();
  for (const fixture of fixtures.splice(0)) fixture.dispose();
});

function makeFixture(
  options: Parameters<typeof createGitRepoFixture>[0] = {},
): GitRepoFixture {
  const fixture = createGitRepoFixture(options);
  fixtures.push(fixture);
  return fixture;
}

function makeHome(): TestHome {
  const home = createTestHome("looper-verification-");
  homes.push(home);
  return home;
}

function open(
  home: TestHome,
  options: Parameters<typeof openStore>[1] = {
    clock: () => new Date(Date.UTC(2026, 4, 1)),
  },
): Store {
  const store = openStore(home.home, options);
  stores.push(store);
  return store;
}

function check(
  id: string,
  script: string,
  timeoutMs = 5_000,
): { readonly id: string; readonly argv: readonly string[]; readonly timeoutMs: number } {
  return { id, argv: [NODE, "-e", script], timeoutMs };
}

function makeContract(
  fixture: GitRepoFixture,
  facts: Awaited<ReturnType<typeof readWorkspaceFacts>>,
  checks: readonly CheckCommand[],
  limits: AttemptLimits = LIMITS,
): GoalContract {
  const input: GoalContractInput = {
    goal: "Fix the failing fixture",
    acceptance: [{ id: "A1", statement: "Fixture passes" }],
    checks,
    review: { path: "independent" },
    policy: { mode: "goal", delivery: "local" },
    limits,
    model: { provider: "test", model: "review-model" },
    project: facts.project,
    baseSha: facts.baseSha,
    excludedDirtyPaths: facts.excludedDirtyPaths,
  };
  return createGoalContract(input);
}

function worktreeWrite(root: string, relative: string, content: string): void {
  const target = join(root, relative);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
}

async function worktreeGit(root: string, args: readonly string[]): Promise<void> {
  const result = await runGit({ cwd: root, args });
  if (result.exitCode !== 0) {
    throw new Error(`worktree git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

interface Prepared {
  readonly fixture: GitRepoFixture;
  readonly home: TestHome;
  readonly store: Store;
  readonly contract: GoalContract;
  readonly workspaceId: string;
  readonly worktreePath: string;
}

interface PrepareOptions {
  readonly checks?: readonly CheckCommand[];
  readonly limits?: AttemptLimits;
  readonly dirtyPrimary?: (fixture: GitRepoFixture) => void;
  readonly edits?: (worktreePath: string) => Promise<void> | void;
  readonly releaseWorker?: boolean;
  readonly faults?: StoreFaults;
  readonly initialFiles?: Readonly<Record<string, string | Buffer>>;
  readonly workerUsage?: {
    readonly iterations: number;
    readonly toolCalls: number;
    readonly durationMs: number;
    readonly costMicros: number;
  };
}

async function prepare(options: PrepareOptions = {}): Promise<Prepared> {
  const fixture = makeFixture({
    initialFiles: options.initialFiles ?? { "README.md": "initial\n", "a.txt": "base a\n" },
  });
  if (options.dirtyPrimary) options.dirtyPrimary(fixture);
  const facts = await readWorkspaceFacts(fixture.projectRoot);
  const home = makeHome();
  const store = open(home, {
    clock: () => new Date(Date.UTC(2026, 4, 1)),
    ...(options.faults === undefined ? {} : { faults: options.faults }),
  });
  const checks = options.checks ?? [check("unit", "process.exit(0)")];
  const contract = makeContract(fixture, facts, checks, options.limits);
  store.applyOnce("loop", "start:loop-1", {
    loopId: "loop-1",
    digest: contract.contentDigest,
  }, (ctx) => ctx.startGoal({
    loopId: "loop-1",
    runId: "run-1",
    taskId: "task-1",
    actor: "user",
    contract,
    confirmedDigest: contract.contentDigest,
  }));
  const reserved = store.applyOnce("admission", "reserve:worker-attempt-1", {
    attemptId: "worker-attempt-1",
  }, (ctx) => ctx.reserveAttempt({
    loopId: "loop-1",
    expectedRevision: 1,
    expectedEpoch: 0,
    role: "worker",
    attemptId: "worker-attempt-1",
    leaseId: "lease-worker-1",
    reservationId: "res-worker-1",
    requested: { iterations: 1, toolCalls: 2, durationMs: 1_000, costMicros: 100 },
    pricing: { kind: "priced" },
  })).result;
  if (!reserved.accepted) throw new Error("worker reservation rejected");
  // The workspace is created with the normal Phase 3 path.
  const ensured = await ensureWorkspace(
    store,
    home.home,
    { workspaceId: "ws-1", loopId: "loop-1", runId: "run-1" },
  );
  if (options.edits) await options.edits(ensured.worktreePath);
  if (options.releaseWorker !== false) {
    const settled = store.applyOnce("usage", "worker-settle", {
      providerAttemptId: "worker-provider-1",
    }, (ctx) => ctx.settleUsage({
      loopId: "loop-1",
      attemptId: "worker-attempt-1",
      providerAttemptId: "worker-provider-1",
      epoch: reserved.lease.epoch,
      usage: options.workerUsage ?? { iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0 },
      certainty: "exact",
      final: true,
      decision: "release",
    })).result;
    if (!settled.accepted) throw new Error("worker settlement rejected");
  }
  return {
    fixture,
    home,
    store,
    contract,
    workspaceId: "ws-1",
    worktreePath: ensured.worktreePath,
  };
}

function reviewerInput(
  prepared: Prepared,
  overrides: Partial<VerifyCandidateInput["reviewer"]> = {},
  top: Partial<VerifyCandidateInput> = {},
): VerifyCandidateInput {
  return {
    evidenceId: "evidence-1",
    loopId: "loop-1",
    workspaceId: prepared.workspaceId,
    workerAttemptId: "worker-attempt-1",
    workerId: "worker-1",
    reviewer: {
      workerId: "reviewer-1",
      assignmentId: "assignment-review-1",
      attemptId: "reviewer-attempt-1",
      leaseId: "lease-reviewer-1",
      reservationId: "res-reviewer-1",
      contextWindowTokens: 12_000,
      overhead: {
        systemPrompt: "independent reviewer system prompt",
        toolSchemas: "[]",
        resourceTokens: 32,
        toolHeadroomTokens: 64,
        outputReserveTokens: 512,
        marginTokens: 64,
      },
      pricing: { kind: "priced" },
      environment: {
        home: prepared.fixture.homeDir,
        tmpdir: "/tmp",
        path: "/usr/bin:/bin",
        lang: "C",
      },
      ...overrides,
    },
    ...top,
  };
}

interface ReviewBinding {
  readonly contract: GoalContract;
  readonly baseSha: string;
  readonly subjectDigest: string;
  readonly snapshotDigest: string;
}

async function bindingFor(prepared: Prepared): Promise<ReviewBinding> {
  const workspace = prepared.store.getWorkspace(prepared.workspaceId)!;
  const state = await captureCandidateState(prepared.home.home, workspace);
  return {
    contract: prepared.contract,
    baseSha: prepared.contract.baseSha,
    subjectDigest: state.subjectDigest,
    snapshotDigest: state.snapshotDigest,
  };
}

function fixtureProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function killFixtureProcess(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

async function waitForFixtureDead(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!fixtureProcessAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !fixtureProcessAlive(pid);
}

function approvedSummary(
  binding: ReviewBinding,
  options: {
    readonly verdict?: "approved" | "rejected" | "inconclusive";
    readonly passed?: boolean;
    readonly criterionOverrides?: readonly { id: string; passed: boolean; complete: boolean }[];
    readonly subjectDigest?: string;
    readonly inputDigest?: string;
  } = {},
): string {
  const inputDigest = verificationInputDigest(binding);
  const criteria = options.criterionOverrides ?? binding.contract.acceptance.map((item) => ({
    id: item.id,
    passed: options.passed ?? true,
    complete: true,
  }));
  return JSON.stringify({
    version: 1,
    contractRevision: binding.contract.revision,
    contentDigest: binding.contract.contentDigest,
    baseSha: binding.baseSha,
    subjectDigest: options.subjectDigest ?? binding.subjectDigest,
    inputDigest: options.inputDigest ?? inputDigest,
    verdict: options.verdict ?? "approved",
    criteria,
  });
}

function usageMessage(
  request: ReviewerExecutorRequest,
  overrides: Partial<WorkerUsageMessage> & {
    readonly providerAttemptId: string;
    readonly usage: WorkerUsageMessage["usage"];
  } = { providerAttemptId: "review-provider-1", usage: { iterations: 1, toolCalls: 1, durationMs: 25, costMicros: 50 } },
): WorkerUsageMessage {
  return {
    v: 1,
    workerId: request.workerId,
    assignmentId: request.assignment.assignmentId,
    attemptId: request.assignment.attemptId,
    epoch: request.assignment.epoch,
    sequence: 2,
    kind: "usage",
    certainty: "exact",
    final: true,
    ...overrides,
  } as unknown as WorkerUsageMessage;
}

function settlement(
  request: ReviewerExecutorRequest,
  options: {
    readonly summary?: string | null;
    readonly usage?: readonly WorkerUsageMessage[];
    readonly safeForNextWriter?: boolean;
    readonly containment?: "confirmed" | "fenced_quarantine";
    readonly exitConfirmed?: boolean;
    readonly exit?: { readonly code: number | null; readonly signal: string | null } | null;
    readonly claim?: "completed" | "failed" | "aborted";
    readonly reason?: WorkerSettlement["reason"];
    readonly lateHandoffs?: readonly unknown[];
    readonly pendingEffects?: readonly string[];
    readonly handoffBinding?: {
      readonly workerId?: string;
      readonly assignmentId?: string;
      readonly attemptId?: string;
      readonly epoch?: number;
    };
  } = {},
): WorkerSettlement {
  const summary = options.summary ?? null;
  const handoffOut = summary === null
    ? null
    : {
      v: 1,
      workerId: options.handoffBinding?.workerId ?? request.workerId,
      assignmentId: options.handoffBinding?.assignmentId ?? request.assignment.assignmentId,
      attemptId: options.handoffBinding?.attemptId ?? request.assignment.attemptId,
      epoch: options.handoffBinding?.epoch ?? request.assignment.epoch,
      sequence: 3,
      kind: "handoff",
      handoff: { summary },
      ...(options.pendingEffects === undefined
        ? {}
        : { pendingEffects: [...options.pendingEffects] }),
    };
  const usage = options.usage ?? [usageMessage(request)];
  return {
    workerId: request.workerId,
    assignmentId: request.assignment.assignmentId,
    attemptId: request.assignment.attemptId,
    epoch: request.assignment.epoch,
    reason: options.reason ?? "worker_settled",
    adapter: "offline-reviewer",
    spawned: true,
    exitConfirmed: options.exitConfirmed ?? true,
    exit: options.exit === undefined ? { code: 0, signal: null } : options.exit,
    containment: options.containment ?? "confirmed",
    safeForNextWriter: options.safeForNextWriter ?? true,
    claim: options.claim ?? "completed",
    observations: [],
    usage,
    handoff: handoffOut,
    heartbeatCount: 1,
    duplicatesIgnored: 0,
    lateMessagesIgnored: 0,
    duplicateSettlementsIgnored: 0,
    lateUsage: [],
    lateHandoffs: options.lateHandoffs ?? [],
    lateCompletionsIgnored: 0,
  } as unknown as WorkerSettlement;
}

function reviewerExecutor(handler: (request: ReviewerExecutorRequest) => WorkerSettlement | Promise<WorkerSettlement>) {
  return async (request: ReviewerExecutorRequest): Promise<WorkerSettlement> => await handler(request);
}

function approve(binding: ReviewBinding, summaryOptions: Parameters<typeof approvedSummary>[1] = {}) {
  const summary = approvedSummary(binding, summaryOptions);
  return reviewerExecutor((request) => settlement(request, { summary }));
}

function expectSuccess(result: Awaited<ReturnType<typeof verifyCandidate>>): VerificationSuccess {
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error("verification failed");
  return result;
}

describe("independent verification evidence gate", () => {
  test("verifies changed worktree bytes, dispatches a fresh reviewer once, and commits the exact tree locally", async () => {
    const prepared = await prepare({
      dirtyPrimary: (fixture) => {
        fixture.write("README.md", "dirty user\n");
        fixture.write("user-untracked.txt", "keep me\n");
      },
      edits: async (worktreePath) => {
        worktreeWrite(worktreePath, "README.md", "worker change\n");
        worktreeWrite(worktreePath, "staged.txt", "staged by worker\n");
        await worktreeGit(worktreePath, ["add", "--", "staged.txt"]);
        worktreeWrite(worktreePath, "untracked.txt", "untracked by worker\n");
      },
    });
    const primaryBefore = prepared.fixture.snapshotSource();
    const binding = await bindingFor(prepared);
    const result = expectSuccess(await verifyCandidate(
      prepared.store,
      prepared.home.home,
      reviewerInput(prepared),
      { reviewerExecutor: approve(binding) },
    ));
    expect(result).toMatchObject({
      ok: true,
      decision: "passed",
      evidenceId: "evidence-1",
      subjectDigest: binding.subjectDigest,
      snapshotDigest: binding.snapshotDigest,
      baseSha: prepared.contract.baseSha,
      contractRevision: 1,
      contentDigest: prepared.contract.contentDigest,
      changed: true,
      reviewerAttemptId: "reviewer-attempt-1",
      reviewerId: "reviewer-attempt-1",
      replayed: false,
    });
    expect(result.evidence).toMatchObject({
      source: "daemon",
      current: true,
      complete: true,
      subjectDigest: binding.subjectDigest,
      checks: [{ id: "unit", status: "passed", complete: true }],
      acceptance: [{ id: "A1", passed: true, complete: true }],
      review: {
        independent: true,
        reviewerId: "reviewer-attempt-1",
        verdict: "approved",
        complete: true,
      },
    });
    const record = prepared.store.getEvidence("evidence-1");
    expect(record).toMatchObject({
      decision: "passed",
      current: true,
      complete: true,
      workerAttemptId: "worker-attempt-1",
      reviewerAttemptId: "reviewer-attempt-1",
      checks: [
        { id: "unit", scope: "targeted", status: "passed", complete: true },
        { id: "unit", scope: "full", status: "passed", complete: true },
      ],
    });
    expect(record?.checks.every((item) => item.inputDigest === checkInputDigest(
      binding,
      prepared.contract.checks[0]!,
      item.scope,
    ))).toBe(true);
    let state = initialGoalState("loop-1", prepared.contract);
    const confirmed = transitionGoal(state, {
      type: "goal.confirm",
      actor: "user",
      expectedRevision: state.revision,
      confirmedDigest: prepared.contract.contentDigest,
    });
    expect(confirmed.accepted).toBe(true);
    state = confirmed.state;
    const handoff = transitionGoal(state, {
      type: "worker.handoff",
      expectedRevision: state.revision,
      attemptId: "worker-attempt-1",
      claimedSuccess: true,
      candidateDigest: result.subjectDigest,
    });
    expect(handoff.accepted).toBe(true);
    state = handoff.state;
    const recorded = transitionGoal(state, {
      type: "verification.recorded",
      expectedRevision: state.revision,
      evidence: result.evidence,
    });
    expect(recorded.accepted, JSON.stringify(recorded)).toBe(true);
    expect(recorded.state.observed).toBe("completed");
    expect(prepared.store.getAttempt("reviewer-attempt-1")).toMatchObject({
      role: "reviewer",
      ordinal: 2,
    });
    expect(prepared.store.getLease("lease-reviewer-1")).toMatchObject({ status: "released" });
    expect(prepared.store.getReservation("res-reviewer-1")).toMatchObject({
      status: "settled",
      outstanding: { attempts: 0, iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0 },
    });
    expect(prepared.store.getUsageReceipt("review-provider-1")).toMatchObject({
      status: "settled",
      certainty: "exact",
      final: true,
      decisionApplied: true,
      charged: true,
      usage: { iterations: 1, toolCalls: 1, durationMs: 25, costMicros: 50 },
    });
    expect(prepared.store.getLedgerTotals({ loopId: "loop-1" }).spent).toMatchObject({
      attempts: 2,
      costMicros: 50,
    });

    const committed = await commitVerifiedTree(prepared.store, prepared.home.home, {
      operationId: "commit-op-1",
      workspaceId: "ws-1",
      evidenceId: result.evidenceId,
    });
    expect(committed.status, JSON.stringify(committed)).toBe("committed");
    if (committed.status !== "committed") throw new Error("commit failed");
    expect(committed).toMatchObject({
      status: "committed",
      changed: true,
      branchRef: "refs/heads/looper/ws-1",
      baseSha: prepared.contract.baseSha,
      parentSha: prepared.contract.baseSha,
      treeSha: binding.subjectDigest,
      replayed: false,
      reconciled: false,
    });
    expect(committed.commitSha).toMatch(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
    const head = await runGit({ cwd: prepared.worktreePath, args: ["rev-parse", "HEAD"] });
    const tree = await runGit({ cwd: prepared.worktreePath, args: ["rev-parse", "HEAD^{tree}"] });
    const parent = await runGit({ cwd: prepared.worktreePath, args: ["rev-parse", "HEAD^"] });
    const branch = await runGit({ cwd: prepared.worktreePath, args: ["symbolic-ref", "-q", "HEAD"] });
    expect(head.stdout.trim()).toBe(committed.commitSha);
    expect(tree.stdout.trim()).toBe(committed.treeSha);
    expect(parent.stdout.trim()).toBe(prepared.contract.baseSha);
    expect(branch.stdout.trim()).toBe("refs/heads/looper/ws-1");
    expect(prepared.store.getCommitOperation("commit-op-1")).toMatchObject({
      status: "committed",
      commitSha: committed.commitSha,
      treeSha: binding.subjectDigest,
    });
    const eventTypes = prepared.store.readEvents(0, 100).events.map((event) => event.type);
    expect(eventTypes).toContain("evidence.recorded");
    expect(eventTypes).toContain("commit.journaled");
    expect(eventTypes).toContain("commit.committed");
    expect(eventTypes.indexOf("commit.journaled")).toBeLessThan(eventTypes.indexOf("commit.committed"));

    const replay = await commitVerifiedTree(prepared.store, prepared.home.home, {
      operationId: "commit-op-1",
      workspaceId: "ws-1",
      evidenceId: result.evidenceId,
    });
    expect(replay).toMatchObject({
      status: "committed",
      changed: true,
      commitSha: committed.commitSha,
      replayed: true,
    });
    const count = await runGit({ cwd: prepared.worktreePath, args: ["rev-list", "--count", "HEAD"] });
    expect(count.stdout.trim()).toBe("2");
    expect(committed.postCommitVerified).toBe(true);
    expect(prepared.store.getLoop("loop-1")).toMatchObject({
      desired: "running",
      observed: "active",
    });
    const recheck = await recheckVerifiedCommit(prepared.store, prepared.home.home, {
      operationId: "commit-op-1",
      workspaceId: "ws-1",
      evidenceId: result.evidenceId,
    });
    expect(recheck).toMatchObject({
      ok: true,
      exact: true,
      status: "committed",
      changed: true,
      commitSha: committed.commitSha,
      treeSha: binding.subjectDigest,
    });
    expect(prepared.fixture.snapshotSource()).toEqual(primaryBefore);
    expect(prepared.fixture.readText("README.md")).toBe("dirty user\n");
    worktreeWrite(prepared.worktreePath, "a.txt", "post-commit change\n");
    const staleRecheck = await recheckVerifiedCommit(prepared.store, prepared.home.home, {
      operationId: "commit-op-1",
      workspaceId: "ws-1",
      evidenceId: result.evidenceId,
    });
    expect(staleRecheck).toMatchObject({ ok: false, exact: false, reason: "CONTENT_MISMATCH" });
    expect(readFileSync(join(prepared.worktreePath, "a.txt"), "utf8")).toBe("post-commit change\n");
  }, 20_000);

  test("skips empty commits for verified unchanged work", async () => {
    const prepared = await prepare();
    const binding = await bindingFor(prepared);
    const result = expectSuccess(await verifyCandidate(
      prepared.store,
      prepared.home.home,
      reviewerInput(prepared),
      { reviewerExecutor: approve(binding) },
    ));
    expect(result.changed).toBe(false);
    const unchanged = await commitVerifiedTree(prepared.store, prepared.home.home, {
      operationId: "commit-op-unchanged",
      workspaceId: "ws-1",
      evidenceId: result.evidenceId,
    });
    expect(unchanged).toMatchObject({
      status: "unchanged",
      changed: false,
      headSha: prepared.contract.baseSha,
      treeSha: binding.subjectDigest,
      postCommitVerified: true,
      replayed: false,
    });
    const unchangedRecheck = await recheckVerifiedCommit(prepared.store, prepared.home.home, {
      operationId: "commit-op-unchanged",
      workspaceId: "ws-1",
      evidenceId: result.evidenceId,
    });
    expect(unchangedRecheck).toMatchObject({
      ok: true,
      exact: true,
      status: "unchanged",
      changed: false,
    });
    const head = await runGit({ cwd: prepared.worktreePath, args: ["rev-parse", "HEAD"] });
    expect(head.stdout.trim()).toBe(prepared.contract.baseSha);
    const count = await runGit({ cwd: prepared.worktreePath, args: ["rev-list", "--count", "HEAD"] });
    expect(count.stdout.trim()).toBe("1");
    expect(prepared.store.getCommitOperation("commit-op-unchanged")).toMatchObject({
      status: "unchanged",
      treeSha: binding.subjectDigest,
    });
    expect(prepared.store.getCommitOperation("commit-op-unchanged")?.commitSha).toBeUndefined();
    const replay = await commitVerifiedTree(prepared.store, prepared.home.home, {
      operationId: "commit-op-unchanged",
      workspaceId: "ws-1",
      evidenceId: result.evidenceId,
    });
    expect(replay).toMatchObject({ status: "unchanged", changed: false, replayed: true });
  }, 20_000);

  test("fails closed for failing checks, missing binaries and captured secrets without dispatching a reviewer", async () => {
    const canary = "sk-verificationcanary1234567890";
    const failing = await prepare({
      checks: [{
        id: "unit",
        argv: [NODE, "-e", `process.stdout.write("${canary}"); process.exit(3)`],
        timeoutMs: 5_000,
      }],
    });
    const failResult = await verifyCandidate(
      failing.store,
      failing.home.home,
      reviewerInput(failing),
      { reviewerExecutor: unreachableExecutor() },
    );
    expect(failResult).toMatchObject({
      ok: false,
      decision: "failed",
      reason: "CHECK_FAILED",
      evidenceId: "evidence-1",
    });
    const failRecord = failing.store.getEvidence("evidence-1");
    expect(failRecord).toMatchObject({ decision: "failed", reason: "CHECK_FAILED" });
    expect(failRecord?.checks[0]).toMatchObject({ status: "failed", complete: true, exitCode: 3 });
    expect(JSON.stringify(failRecord)).not.toContain(canary);
    expect(JSON.stringify(failRecord)).toContain("[REDACTED]");
    expect(failing.store.getAttempt("reviewer-attempt-1")).toBeUndefined();
    expect(await commitVerifiedTree(failing.store, failing.home.home, {
      operationId: "commit-failed-evidence",
      workspaceId: "ws-1",
      evidenceId: "evidence-1",
    })).toMatchObject({ status: "blocked", reason: "EVIDENCE_NOT_PASSED" });
    const head = await runGit({ cwd: failing.worktreePath, args: ["rev-parse", "HEAD"] });
    expect(head.stdout.trim()).toBe(failing.contract.baseSha);

    const missing = await prepare({
      checks: [{ id: "unit", argv: ["looper-no-such-binary-verification"], timeoutMs: 5_000 }],
    });
    const missingResult = await verifyCandidate(
      missing.store,
      missing.home.home,
      reviewerInput(missing),
      { reviewerExecutor: unreachableExecutor() },
    );
    expect(missingResult).toMatchObject({
      ok: false,
      reason: "CHECK_MISSING",
      evidenceId: "evidence-1",
    });
    expect(missing.store.getEvidence("evidence-1")).toMatchObject({
      decision: "failed",
      reason: "CHECK_MISSING",
    });
    expect(missing.store.getAttempt("reviewer-attempt-1")).toBeUndefined();
  }, 20_000);

  test("fails closed on check timeouts and contains owned descendants", async () => {
    const fixture = makeFixture({ initialFiles: { "README.md": "initial\n" } });
    const scriptPath = join(fixture.root, "check-timeout.cjs");
    const pidFile = join(fixture.root, "child.pid");
    writeFileSync(scriptPath, [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "writeFileSync(process.argv[2], String(child.pid));",
      "setInterval(() => {}, 1000);",
    ].join("\n"));
    const prepared = await prepare({
      checks: [{ id: "unit", argv: [NODE, scriptPath, pidFile], timeoutMs: 150 }],
    });
    const started = Date.now();
    const result = await verifyCandidate(
      prepared.store,
      prepared.home.home,
      reviewerInput(prepared),
      { reviewerExecutor: unreachableExecutor() },
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result).toMatchObject({ ok: false, reason: "CHECK_TIMEOUT", evidenceId: "evidence-1" });
    const record = prepared.store.getEvidence("evidence-1");
    expect(record?.checks[0]).toMatchObject({ status: "timeout", timedOut: true });
    expect(record?.decision).toBe("failed");
    expect(prepared.store.getAttempt("reviewer-attempt-1")).toBeUndefined();
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(Number.isSafeInteger(pid)).toBe(true);
    let alive = true;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        process.kill(pid, 0);
        await new Promise((resolve) => setTimeout(resolve, 20));
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
  }, 20_000);

  test("direct check execution bounds normal, short-lived, missing and timed-out commands", async () => {
    const prepared = await prepare();
    const binding = await bindingFor(prepared);
    const runCheck = (argv: readonly string[], timeoutMs = 5_000) =>
      executeVerificationCheck({
        check: { id: "unit", argv, timeoutMs },
        scope: "targeted",
        binding,
        cwd: prepared.worktreePath,
      });

    const normal = await runCheck([NODE, "-e", "process.stdout.write('check-ok\\n'); process.exit(0)"]);
    expect(normal).toMatchObject({ status: "passed", complete: true, exitCode: 0 });
    expect(normal.stdout).toContain("check-ok");

    // /usr/bin/true can exit before the first process-table capture
    // finishes; the empty-group scan after exit confirms containment.
    const shortLived = await runCheck(["/usr/bin/true"]);
    expect(shortLived).toMatchObject({ status: "passed", complete: true, exitCode: 0 });

    const missing = await runCheck(["looper-no-such-binary-verification-direct"]);
    expect(missing).toMatchObject({
      status: "missing",
      complete: true,
      missingBinary: true,
    });
    expect(missing.stderr).toBe("check binary is missing");

    // Safe timeout with escalation: leader alive at the deadline, so the
    // verified owned group (leader + descendant) is hard-terminated.
    const fixture = makeFixture({ initialFiles: { "README.md": "initial\n" } });
    const scriptPath = join(fixture.root, "check-escalation.cjs");
    const pidFile = join(fixture.root, "escalation-child.pid");
    writeFileSync(scriptPath, [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "writeFileSync(process.argv[2], String(child.pid));",
      "setInterval(() => {}, 1000);",
    ].join("\n"));
    let descendantPid: number | undefined;
    try {
      const started = Date.now();
      const timed = await runCheck([NODE, scriptPath, pidFile], 250);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(timed).toMatchObject({ status: "timeout", timedOut: true, complete: true });
      expect(existsSync(pidFile)).toBe(true);
      descendantPid = Number(readFileSync(pidFile, "utf8"));
      expect(Number.isSafeInteger(descendantPid)).toBe(true);
      expect(await waitForFixtureDead(descendantPid)).toBe(true);
    } finally {
      if (descendantPid !== undefined && Number.isSafeInteger(descendantPid)) {
        killFixtureProcess(descendantPid);
      }
    }
  }, 20_000);

  test("bounds inherited pipes after leader exit and blocks verification as quarantined incomplete evidence", async () => {
    const fixture = makeFixture({ initialFiles: { "README.md": "initial\n" } });
    const scriptPath = join(fixture.root, "check-inherited-pipe.cjs");
    const pidFile = join(fixture.root, "inherited-pipe-child.pid");
    const runsFile = join(fixture.root, "inherited-pipe-runs.txt");
    writeFileSync(scriptPath, [
      "const { spawn } = require('node:child_process');",
      "const { appendFileSync, writeFileSync } = require('node:fs');",
      `appendFileSync(${JSON.stringify(runsFile)}, 'run\\n');`,
      "const descendantCode = 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 8000);';",
      "const child = spawn(process.execPath, ['-e', descendantCode], { stdio: 'inherit' });",
      "writeFileSync(process.argv[2], String(child.pid));",
      "process.exit(0);",
    ].join("\n"));
    const prepared = await prepare({
      checks: [{ id: "unit", argv: [NODE, scriptPath, pidFile], timeoutMs: 5_000 }],
    });
    let descendantPid: number | undefined;
    try {
      const started = Date.now();
      const result = await verifyCandidate(
        prepared.store,
        prepared.home.home,
        reviewerInput(prepared),
        { reviewerExecutor: unreachableExecutor() },
      );
      // Drain is bounded independently of the 5s check lifetime and of
      // the leader, which already exited successfully.
      expect(Date.now() - started).toBeLessThan(4_500);
      expect(result).toMatchObject({
        ok: false,
        decision: "blocked",
        reason: "INCOMPLETE_EVIDENCE",
        evidenceId: "evidence-1",
      });
      const record = prepared.store.getEvidence("evidence-1");
      expect(record?.decision).toBe("failed");
      expect(record?.checks[0]).toMatchObject({
        status: "timeout",
        timedOut: true,
        complete: false,
        exitCode: 0,
      });
      expect(prepared.store.getAttempt("reviewer-attempt-1")).toBeUndefined();
      expect(await commitVerifiedTree(prepared.store, prepared.home.home, {
        operationId: "commit-inherited-pipe",
        workspaceId: "ws-1",
        evidenceId: "evidence-1",
      })).toMatchObject({ status: "blocked", reason: "EVIDENCE_NOT_PASSED" });
      // The descendant was not signaled by unverified identity; it is
      // still live and quarantined, which is exactly why the decision
      // blocks instead of retrying. Clean up only this fixture pid.
      expect(existsSync(pidFile)).toBe(true);
      descendantPid = Number(readFileSync(pidFile, "utf8"));
      expect(Number.isSafeInteger(descendantPid)).toBe(true);
      expect(fixtureProcessAlive(descendantPid)).toBe(true);
      // Replaying the stored evidence preserves the blocked decision and
      // does not re-run the check or dispatch a reviewer.
      const replay = await verifyCandidate(
        prepared.store,
        prepared.home.home,
        reviewerInput(prepared),
        { reviewerExecutor: unreachableExecutor() },
      );
      expect(replay).toMatchObject({
        ok: false,
        decision: "blocked",
        reason: "INCOMPLETE_EVIDENCE",
      });
      expect(readFileSync(runsFile, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(1);
      expect(prepared.store.getAttempt("reviewer-attempt-1")).toBeUndefined();
    } finally {
      if (descendantPid !== undefined && Number.isSafeInteger(descendantPid)) {
        killFixtureProcess(descendantPid);
        await waitForFixtureDead(descendantPid);
      }
    }
  }, 20_000);

  test("quarantines a check whose leader exits leaving a descendant in its group", async () => {
    const prepared = await prepare();
    const binding = await bindingFor(prepared);
    const fixture = makeFixture({ initialFiles: { "README.md": "initial\n" } });
    const scriptPath = join(fixture.root, "check-lingering-descendant.cjs");
    const pidFile = join(fixture.root, "lingering-descendant.pid");
    writeFileSync(scriptPath, [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const descendantCode = 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 8000);';",
      "const child = spawn(process.execPath, ['-e', descendantCode], { stdio: 'ignore' });",
      "writeFileSync(process.argv[2], String(child.pid));",
      "process.exit(0);",
    ].join("\n"));
    let descendantPid: number | undefined;
    try {
      const started = Date.now();
      const record = await executeVerificationCheck({
        check: { id: "unit", argv: [NODE, scriptPath, pidFile], timeoutMs: 5_000 },
        scope: "targeted",
        binding,
        cwd: prepared.worktreePath,
      });
      expect(Date.now() - started).toBeLessThan(4_000);
      // Whether ownership was captured before the leader vanished or the
      // capture was missed entirely, a surviving group member means
      // containment is unconfirmed: passed exit, incomplete evidence.
      expect(record).toMatchObject({ status: "passed", complete: false, exitCode: 0 });
      expect(existsSync(pidFile)).toBe(true);
      descendantPid = Number(readFileSync(pidFile, "utf8"));
      expect(Number.isSafeInteger(descendantPid)).toBe(true);
      expect(fixtureProcessAlive(descendantPid)).toBe(true);
    } finally {
      if (descendantPid !== undefined && Number.isSafeInteger(descendantPid)) {
        killFixtureProcess(descendantPid);
        await waitForFixtureDead(descendantPid);
      }
    }
  }, 20_000);

  test("rejects missing reviewer responses, reviewer admission rejection and self-review", async () => {
    const missing = await prepare();
    const missingBinding = await bindingFor(missing);
    const missingResult = await verifyCandidate(
      missing.store,
      missing.home.home,
      reviewerInput(missing),
      {
        reviewerExecutor: reviewerExecutor((request) => settlement(request, { summary: null })),
      },
    );
    expect(missingResult).toMatchObject({
      ok: false,
      reason: "INVALID_REVIEW",
      evidenceId: "evidence-1",
      reviewerAttemptId: "reviewer-attempt-1",
    });
    expect(missing.store.getEvidence("evidence-1")).toMatchObject({
      decision: "failed",
      reason: "MISSING_REVIEW",
    });
    // The reviewer settled safely with exact usage, so its lease is released.
    expect(missing.store.getLease("lease-reviewer-1")).toMatchObject({ status: "released" });

    const busy = await prepare({ releaseWorker: false });
    const busyResult = await verifyCandidate(
      busy.store,
      busy.home.home,
      reviewerInput(busy),
      { reviewerExecutor: unreachableExecutor() },
    );
    expect(busyResult).toMatchObject({
      ok: false,
      decision: "blocked",
      reason: "REVIEWER_ADMISSION_REJECTED",
      detail: "SLOT_BUSY",
    });
    expect(busy.store.getAttempt("reviewer-attempt-1")).toBeUndefined();
    expect(busy.store.getLease("lease-worker-1")).toMatchObject({ status: "active" });
    expect(busy.store.getEvidence("evidence-1")).toBeUndefined();

    const self = await prepare();
    const selfResult = await verifyCandidate(
      self.store,
      self.home.home,
      reviewerInput(self, { attemptId: "worker-attempt-1" }),
      { reviewerExecutor: unreachableExecutor() },
    );
    expect(selfResult).toMatchObject({ ok: false, reason: "REVIEWER_SELF_REVIEW" });
    expect(self.store.listEvidence()).toEqual([]);
    void missingBinding;
  }, 15_000);

  test("blocks stale worker authority after a newer release and verifies only the latest worker", async () => {
    const markerRoot = mkdtempSync(join(tmpdir(), "looper-stale-worker-"));
    const marker = join(markerRoot, "check-runs.txt");
    try {
      const prepared = await prepare({
        edits: (worktreePath) => {
          worktreeWrite(worktreePath, "a.txt", "first worker\n");
        },
        checks: [{
          id: "unit",
          argv: [
            NODE,
            "-e",
            `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "run\\n")`,
          ],
          timeoutMs: 5_000,
        }],
      });
      const current = prepared.store.getLoop("loop-1")!;
      const reserved = prepared.store.applyOnce("admission", "reserve:worker-attempt-2", {
        attemptId: "worker-attempt-2",
      }, (ctx) => ctx.reserveAttempt({
        loopId: "loop-1",
        expectedRevision: current.revision,
        expectedEpoch: current.epoch,
        role: "worker",
        attemptId: "worker-attempt-2",
        leaseId: "lease-worker-2",
        reservationId: "res-worker-2",
        requested: { iterations: 1, toolCalls: 2, durationMs: 1_000, costMicros: 100 },
        pricing: { kind: "priced" },
      })).result;
      if (!reserved.accepted) throw new Error(`second worker reservation rejected: ${reserved.reason}`);
      worktreeWrite(prepared.worktreePath, "a.txt", "second worker\n");
      const settled = prepared.store.applyOnce("usage", "worker-2-settle", {
        providerAttemptId: "worker-provider-2",
      }, (ctx) => ctx.settleUsage({
        loopId: "loop-1",
        attemptId: "worker-attempt-2",
        providerAttemptId: "worker-provider-2",
        epoch: reserved.lease.epoch,
        usage: { iterations: 1, toolCalls: 1, durationMs: 100, costMicros: 50 },
        certainty: "exact",
        final: true,
        decision: "release",
      })).result;
      if (!settled.accepted) throw new Error(`second worker settlement rejected: ${settled.reason}`);
      const binding = await bindingFor(prepared);
      let dispatches = 0;
      const executor = reviewerExecutor((request) => {
        dispatches += 1;
        return settlement(request, { summary: approvedSummary(binding) });
      });
      const stale = await verifyCandidate(
        prepared.store,
        prepared.home.home,
        reviewerInput(prepared, {}, { evidenceId: "evidence-stale" }),
        { reviewerExecutor: executor },
      );
      expect(stale).toMatchObject({
        ok: false,
        decision: "blocked",
        reason: "STALE_PRIOR_ATTEMPT",
      });
      expect(dispatches).toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(prepared.store.getEvidence("evidence-stale")).toBeUndefined();
      expect(prepared.store.getAttempt("reviewer-attempt-1")).toBeUndefined();
      expect(prepared.store.getLease("lease-reviewer-1")).toBeUndefined();
      expect(prepared.store.getReservation("res-reviewer-1")).toBeUndefined();

      const latestInput = reviewerInput(prepared, {}, {
        evidenceId: "evidence-latest",
        workerAttemptId: "worker-attempt-2",
        workerId: "worker-2",
      });
      const latest = expectSuccess(await verifyCandidate(
        prepared.store,
        prepared.home.home,
        latestInput,
        { reviewerExecutor: executor },
      ));
      expect(latest.record.workerAttemptId).toBe("worker-attempt-2");
      expect(prepared.store.getEvidence("evidence-latest")).toMatchObject({
        decision: "passed",
        current: true,
        complete: true,
        workerAttemptId: "worker-attempt-2",
        reviewerAttemptId: "reviewer-attempt-1",
      });
      expect(dispatches).toBe(1);
      expect(readFileSync(marker, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(2);
      const replay = expectSuccess(await verifyCandidate(
        prepared.store,
        prepared.home.home,
        latestInput,
        { reviewerExecutor: executor },
      ));
      expect(replay.replayed).toBe(true);
      expect(dispatches).toBe(1);
      expect(readFileSync(marker, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(2);
    } finally {
      rmSync(markerRoot, { recursive: true, force: true });
    }
  }, 20_000);

  test("blocks verification of an unaccounted worker after mere lease release", async () => {
    const prepared = await prepare({ releaseWorker: false });
    const loop = prepared.store.getLoop("loop-1")!;
    const released = prepared.store.applyOnce("admission", "release:worker-attempt-1", {
      attemptId: "worker-attempt-1",
    }, (ctx) => ctx.releaseLease({
      loopId: "loop-1",
      attemptId: "worker-attempt-1",
      expectedEpoch: loop.epoch,
    })).result;
    if (!released.accepted) throw new Error(`worker lease release rejected: ${released.reason}`);
    let dispatches = 0;
    const result = await verifyCandidate(
      prepared.store,
      prepared.home.home,
      reviewerInput(prepared),
      {
        reviewerExecutor: async () => {
          dispatches += 1;
          throw new Error("unaccounted worker must not dispatch a reviewer");
        },
      },
    );
    expect(result).toMatchObject({
      ok: false,
      decision: "blocked",
      reason: "STALE_PRIOR_ATTEMPT",
    });
    expect(dispatches).toBe(0);
    expect(prepared.store.getEvidence("evidence-1")).toBeUndefined();
    expect(prepared.store.getAttempt("reviewer-attempt-1")).toBeUndefined();
  }, 15_000);

  test("bounds worker authority to the authoritative latest attempt beyond 500 attempts", async () => {
    const prepared = await prepare({
      limits: { ...LIMITS, maxAttempts: 510 },
    });
    for (let n = 2; n <= 501; n += 1) {
      const id = `z-${String(n).padStart(3, "0")}`;
      const loop = prepared.store.getLoop("loop-1")!;
      const reserved = prepared.store.applyOnce("admission", `reserve:${id}`, {
        attemptId: id,
      }, (ctx) => ctx.reserveAttempt({
        loopId: "loop-1",
        expectedRevision: loop.revision,
        expectedEpoch: loop.epoch,
        role: "worker",
        attemptId: id,
        leaseId: `lease-${id}`,
        reservationId: `res-${id}`,
        requested: { iterations: 1, toolCalls: 1, durationMs: 1_000, costMicros: 0 },
        pricing: { kind: "priced" },
      })).result;
      if (!reserved.accepted) throw new Error(`reservation ${id} rejected: ${reserved.reason}`);
      const settled = prepared.store.applyOnce("usage", `settle:${id}`, {
        providerAttemptId: `provider-${id}`,
      }, (ctx) => ctx.settleUsage({
        loopId: "loop-1",
        attemptId: id,
        providerAttemptId: `provider-${id}`,
        epoch: reserved.lease.epoch,
        usage: { iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 0 },
        certainty: "exact",
        final: true,
        decision: "release",
      })).result;
      if (!settled.accepted) throw new Error(`settlement ${id} rejected: ${settled.reason}`);
    }
    worktreeWrite(prepared.worktreePath, "late.txt", "latest worker change\n");
    const firstPage = prepared.store.listAttempts({ taskId: "task-1" }, 500);
    expect(firstPage).toHaveLength(500);
    expect(firstPage.at(-1)?.attemptId).toBe("z-500");
    expect(prepared.store.getLatestWorkerAttempt("task-1")?.attemptId).toBe("z-501");
    const binding = await bindingFor(prepared);
    let dispatches = 0;
    const executor = reviewerExecutor((request) => {
      dispatches += 1;
      return settlement(request, { summary: approvedSummary(binding) });
    });
    const stale = await verifyCandidate(
      prepared.store,
      prepared.home.home,
      reviewerInput(prepared, {}, {
        evidenceId: "evidence-page-stale",
        workerAttemptId: "z-500",
        workerId: "worker-page-stale",
      }),
      { reviewerExecutor: executor },
    );
    expect(stale).toMatchObject({
      ok: false,
      decision: "blocked",
      reason: "STALE_PRIOR_ATTEMPT",
      detail: "z-501",
    });
    expect(dispatches).toBe(0);
    expect(prepared.store.getEvidence("evidence-page-stale")).toBeUndefined();
    expect(prepared.store.getAttempt("reviewer-attempt-1")).toBeUndefined();
    const latest = expectSuccess(await verifyCandidate(
      prepared.store,
      prepared.home.home,
      reviewerInput(prepared, {}, {
        evidenceId: "evidence-page-latest",
        workerAttemptId: "z-501",
        workerId: "worker-page-latest",
      }),
      { reviewerExecutor: executor },
    ));
    expect(latest.record.workerAttemptId).toBe("z-501");
    expect(dispatches).toBe(1);
    expect(prepared.store.getEvidence("evidence-page-latest")).toMatchObject({
      decision: "passed",
      current: true,
      complete: true,
      workerAttemptId: "z-501",
    });
  }, 30_000);

  test("rejects stale reviewer bindings and detects candidate changes during checks", async () => {
    const stale = await prepare({
      edits: (worktreePath) => {
        worktreeWrite(worktreePath, "a.txt", "worker edit\n");
      },
    });
    const staleEpoch = await verifyCandidate(
      stale.store,
      stale.home.home,
      reviewerInput(stale, {}, { expectedEpoch: 99 }),
      { reviewerExecutor: unreachableExecutor() },
    );
    expect(staleEpoch).toMatchObject({ ok: false, decision: "blocked", reason: "STALE_EPOCH" });
    expect(stale.store.listEvidence()).toEqual([]);
    expect(stale.store.getAttempt("reviewer-attempt-1")).toBeUndefined();
    const staleBinding = await bindingFor(stale);
    const staleResult = await verifyCandidate(
      stale.store,
      stale.home.home,
      reviewerInput(stale),
      {
        reviewerExecutor: approve(staleBinding, {
          subjectDigest: "b".repeat(40),
        }),
      },
    );
    expect(staleResult).toMatchObject({
      ok: false,
      decision: "failed",
      reason: "STALE_EVIDENCE",
      evidenceId: "evidence-1",
    });
    expect(stale.store.getEvidence("evidence-1")).toMatchObject({
      decision: "failed",
      reason: "STALE_EVIDENCE",
    });
    expect(stale.store.getLease("lease-reviewer-1")).toMatchObject({ status: "released" });

    const changed = await prepare({
      checks: [{
        id: "unit",
        argv: [NODE, "-e", "require('node:fs').writeFileSync('mutated.txt', 'mutated during check\\n')"],
        timeoutMs: 5_000,
      }],
    });
    const changedResult = await verifyCandidate(
      changed.store,
      changed.home.home,
      reviewerInput(changed),
      { reviewerExecutor: unreachableExecutor() },
    );
    expect(changedResult).toMatchObject({
      ok: false,
      decision: "blocked",
      reason: "CANDIDATE_CHANGED",
      evidenceId: "evidence-1",
    });
    expect(changed.store.getEvidence("evidence-1")).toMatchObject({
      decision: "failed",
      reason: "STALE_EVIDENCE",
      current: false,
    });
    expect(changed.store.getAttempt("reviewer-attempt-1")).toBeUndefined();
    // The mutation landed in the isolated check copy and was detected there;
    // the deliverable worktree itself was never modified by the check.
    expect(existsSync(join(changed.worktreePath, "mutated.txt"))).toBe(false);
  }, 15_000);

  test("rejects reviewer rejection and unmet acceptance criteria without success", async () => {
    const rejected = await prepare();
    const rejectedBinding = await bindingFor(rejected);
    const rejectedResult = await verifyCandidate(
      rejected.store,
      rejected.home.home,
      reviewerInput(rejected),
      {
        reviewerExecutor: approve(rejectedBinding, { verdict: "rejected" }),
      },
    );
    expect(rejectedResult).toMatchObject({
      ok: false,
      decision: "failed",
      reason: "REVIEW_REJECTED",
      evidenceId: "evidence-1",
    });
    expect(rejected.store.getEvidence("evidence-1")).toMatchObject({
      decision: "failed",
      reason: "REVIEW_REJECTED",
    });
    expect(await commitVerifiedTree(rejected.store, rejected.home.home, {
      operationId: "commit-rejected",
      workspaceId: "ws-1",
      evidenceId: "evidence-1",
    })).toMatchObject({ status: "blocked", reason: "EVIDENCE_NOT_PASSED" });

    const unmet = await prepare();
    const unmetBinding = await bindingFor(unmet);
    const unmetResult = await verifyCandidate(
      unmet.store,
      unmet.home.home,
      reviewerInput(unmet),
      {
        reviewerExecutor: approve(unmetBinding, {
          passed: false,
        }),
      },
    );
    expect(unmetResult).toMatchObject({
      ok: false,
      reason: "UNMET_ACCEPTANCE",
      evidenceId: "evidence-1",
    });
    expect(unmet.store.getEvidence("evidence-1")).toMatchObject({
      decision: "failed",
      reason: "UNMET_ACCEPTANCE",
    });
  }, 15_000);

  test("rejects unknown reviewer outcomes and never releases an unsafe lease", async () => {
    const unsafe = await prepare();
    const unsafeBinding = await bindingFor(unsafe);
    const summary = approvedSummary(unsafeBinding);
    const unsafeResult = await verifyCandidate(
      unsafe.store,
      unsafe.home.home,
      reviewerInput(unsafe),
      {
        reviewerExecutor: reviewerExecutor((request) => settlement(request, {
          summary,
          safeForNextWriter: false,
          containment: "fenced_quarantine",
          exitConfirmed: false,
        })),
      },
    );
    expect(unsafeResult).toMatchObject({
      ok: false,
      decision: "blocked",
      reason: "REVIEWER_UNKNOWN_OUTCOME",
      evidenceId: "evidence-1",
      reviewerAttemptId: "reviewer-attempt-1",
    });
    expect(unsafe.store.getEvidence("evidence-1")).toMatchObject({ decision: "failed" });
    expect(unsafe.store.getLease("lease-reviewer-1")).toMatchObject({ status: "active" });
    expect(await commitVerifiedTree(unsafe.store, unsafe.home.home, {
      operationId: "commit-unsafe-review",
      workspaceId: "ws-1",
      evidenceId: "evidence-1",
    })).toMatchObject({ status: "blocked", reason: "EVIDENCE_NOT_PASSED" });

    const late = await prepare();
    const lateBinding = await bindingFor(late);
    const lateSummary = approvedSummary(lateBinding);
    const lateResult = await verifyCandidate(
      late.store,
      late.home.home,
      reviewerInput(late),
      {
        reviewerExecutor: reviewerExecutor((request) => settlement(request, {
          summary: lateSummary,
          lateHandoffs: [{
            v: 1,
            workerId: request.workerId,
            assignmentId: request.assignment.assignmentId,
            attemptId: request.assignment.attemptId,
            epoch: request.assignment.epoch,
            sequence: 9,
            kind: "handoff",
            handoff: { summary: lateSummary },
          }],
        })),
      },
    );
    expect(lateResult).toMatchObject({
      ok: false,
      decision: "blocked",
      reason: "REVIEWER_UNKNOWN_OUTCOME",
    });
    expect(late.store.getLease("lease-reviewer-1")).toMatchObject({ status: "released" });

    const pending = await prepare();
    const pendingBinding = await bindingFor(pending);
    const pendingSummary = approvedSummary(pendingBinding);
    const pendingResult = await verifyCandidate(
      pending.store,
      pending.home.home,
      reviewerInput(pending),
      {
        reviewerExecutor: reviewerExecutor((request) => settlement(request, {
          summary: pendingSummary,
          pendingEffects: ["effect-pending"],
        })),
      },
    );
    expect(pendingResult).toMatchObject({
      ok: false,
      decision: "blocked",
      reason: "REVIEWER_UNKNOWN_OUTCOME",
      detail: "Reviewer reported pending effects",
    });
    expect(pending.store.getEvidence("evidence-1")).toMatchObject({ decision: "failed" });
    expect(pending.store.getLease("lease-reviewer-1")).toMatchObject({ status: "released" });
  }, 15_000);

  test("fails closed on nonclean reviewer exit and stale handoff binding even if approved", async () => {
    const dirtyExit = await prepare();
    const dirtyBinding = await bindingFor(dirtyExit);
    const dirtySummary = approvedSummary(dirtyBinding);
    const dirtyResult = await verifyCandidate(
      dirtyExit.store,
      dirtyExit.home.home,
      reviewerInput(dirtyExit),
      {
        reviewerExecutor: reviewerExecutor((request) => settlement(request, {
          summary: dirtySummary,
          exit: { code: 1, signal: null },
        })),
      },
    );
    expect(dirtyResult).toMatchObject({
      ok: false,
      decision: "blocked",
      reason: "REVIEWER_UNKNOWN_OUTCOME",
      detail: "Reviewer exit was not clean",
    });
    expect(dirtyExit.store.getEvidence("evidence-1")).toMatchObject({ decision: "failed" });
    expect(dirtyExit.store.getLease("lease-reviewer-1")).toMatchObject({ status: "active" });

    const staleHandoff = await prepare();
    const staleBinding = await bindingFor(staleHandoff);
    const staleSummary = approvedSummary(staleBinding);
    const staleResult = await verifyCandidate(
      staleHandoff.store,
      staleHandoff.home.home,
      reviewerInput(staleHandoff),
      {
        reviewerExecutor: reviewerExecutor((request) => settlement(request, {
          summary: staleSummary,
          handoffBinding: { attemptId: "another-attempt" },
        })),
      },
    );
    expect(staleResult).toMatchObject({
      ok: false,
      decision: "blocked",
      reason: "REVIEWER_UNKNOWN_OUTCOME",
      detail: "Reviewer handoff binding does not match the assignment",
    });
    expect(staleHandoff.store.getEvidence("evidence-1")).toMatchObject({ decision: "failed" });
    expect(staleHandoff.store.getLease("lease-reviewer-1")).toMatchObject({ status: "active" });
  }, 20_000);

  test("reserves a bounded remaining reviewer slice and binds assignment limits and timeouts to it", async () => {
    const prepared = await prepare({
      workerUsage: { iterations: 1, toolCalls: 1, durationMs: 100, costMicros: 50 },
      edits: (worktreePath) => {
        worktreeWrite(worktreePath, "a.txt", "worker edit\n");
      },
    });
    const binding = await bindingFor(prepared);
    let seen: ReviewerExecutorRequest | undefined;
    const executor = reviewerExecutor((request) => {
      seen = request;
      return settlement(request, { summary: approvedSummary(binding) });
    });
    const first = expectSuccess(await verifyCandidate(
      prepared.store,
      prepared.home.home,
      reviewerInput(prepared, {
        timeouts: {
          deadlineMs: 50_000,
          heartbeatIntervalMs: 20,
          heartbeatTimeoutMs: 2_000,
        },
      }),
      { reviewerExecutor: executor },
    ));
    expect(first.ok).toBe(true);
    const reservation = prepared.store.getReservation("res-reviewer-1")!;
    expect(reservation.requested).toMatchObject({
      attempts: 1,
      iterations: 9,
      toolCalls: 99,
      durationMs: 9_900,
      costMicros: 99_950,
    });
    expect(seen).toBeDefined();
    expect(seen!.reserved).toEqual({
      iterations: 9,
      toolCalls: 99,
      durationMs: 9_900,
      costMicros: 99_950,
    });
    expect(seen!.assignment.limits).toMatchObject({
      maxIterations: 9,
      maxToolCalls: 99,
      maxDurationMs: 9_900,
      maxCostMicros: 99_950,
    });
    expect(seen!.assignment.limits.maxIterations)
      .toBeLessThanOrEqual(reservation.requested.iterations);
    expect(seen!.assignment.limits.maxToolCalls)
      .toBeLessThanOrEqual(reservation.requested.toolCalls);
    expect(seen!.assignment.limits.maxDurationMs)
      .toBeLessThanOrEqual(reservation.requested.durationMs);
    expect(seen!.assignment.limits.maxCostMicros)
      .toBeLessThanOrEqual(reservation.requested.costMicros);
    expect(seen!.timeouts?.deadlineMs).toBe(9_900);

    let secondSeen: ReviewerExecutorRequest | undefined;
    const secondExecutor = reviewerExecutor((request) => {
      secondSeen = request;
      return settlement(request, {
        summary: approvedSummary(binding),
        usage: [usageMessage(request, {
          providerAttemptId: "review-provider-2",
          usage: { iterations: 1, toolCalls: 1, durationMs: 25, costMicros: 50 },
        })],
      });
    });
    const second = expectSuccess(await verifyCandidate(
      prepared.store,
      prepared.home.home,
      reviewerInput(prepared, {
        assignmentId: "assignment-review-2",
        attemptId: "reviewer-attempt-2",
        leaseId: "lease-reviewer-2",
        reservationId: "res-reviewer-2",
        budget: { iterations: 2, toolCalls: 1, durationMs: 500, costMicros: 100 },
        timeouts: { deadlineMs: 99_999 },
      }, { evidenceId: "evidence-2" }),
      { reviewerExecutor: secondExecutor },
    ));
    expect(second.ok).toBe(true);
    expect(prepared.store.getReservation("res-reviewer-2")!.requested).toMatchObject({
      attempts: 1,
      iterations: 2,
      toolCalls: 1,
      durationMs: 500,
      costMicros: 100,
    });
    expect(secondSeen!.reserved).toEqual({
      iterations: 2,
      toolCalls: 1,
      durationMs: 500,
      costMicros: 100,
    });
    expect(secondSeen!.assignment.limits).toMatchObject({
      maxIterations: 2,
      maxToolCalls: 1,
      maxDurationMs: 500,
      maxCostMicros: 100,
    });
    expect(secondSeen!.timeouts?.deadlineMs).toBe(500);
  }, 15_000);

  test("blocks reviewer admission when the remaining budget slice is exhausted", async () => {
    const prepared = await prepare({
      limits: { ...LIMITS, maxIterations: 1 },
      workerUsage: { iterations: 1, toolCalls: 0, durationMs: 10, costMicros: 0 },
    });
    const result = await verifyCandidate(
      prepared.store,
      prepared.home.home,
      reviewerInput(prepared),
      { reviewerExecutor: unreachableExecutor() },
    );
    expect(result).toMatchObject({
      ok: false,
      decision: "blocked",
      reason: "REVIEWER_ADMISSION_REJECTED",
      detail: "LIMIT_EXCEEDED",
    });
    expect(prepared.store.getAttempt("reviewer-attempt-1")).toBeUndefined();
    expect(prepared.store.listAttempts({ taskId: "task-1" }).filter((item) =>
      item.role === "reviewer")).toEqual([]);
    expect(prepared.store.getActiveLease()).toBeUndefined();
    expect(prepared.store.getEvidence("evidence-1")).toMatchObject({
      decision: "failed",
      reason: "MISSING_REVIEW",
    });
  }, 20_000);

  test("dispatches checks and reviewer exactly once and replays or blocks duplicate requests", async () => {
    const barrierRoot = mkdtempSync(join(tmpdir(), "looper-verify-duplicate-"));
    try {
      const startedFile = join(barrierRoot, "started.txt");
      const releaseFile = join(barrierRoot, "release.txt");
      const script = [
        "const fs=require('node:fs');",
        `fs.appendFileSync(${JSON.stringify(startedFile)}, 'run\\n');`,
        "const t=setInterval(()=>{",
        `if(fs.existsSync(${JSON.stringify(releaseFile)})){clearInterval(t);process.exit(0);}`,
        "},5);",
      ].join("");
      const prepared = await prepare({
        checks: [{ id: "unit", argv: [NODE, "-e", script], timeoutMs: 5_000 }],
      });
      const binding = await bindingFor(prepared);
      let dispatches = 0;
      const executor = reviewerExecutor((request) => {
        dispatches += 1;
        return settlement(request, { summary: approvedSummary(binding) });
      });
      const input = reviewerInput(prepared);
      const firstPromise = verifyCandidate(
        prepared.store,
        prepared.home.home,
        input,
        { reviewerExecutor: executor },
      );
      for (let attempt = 0; attempt < 500 && !existsSync(startedFile); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(existsSync(startedFile)).toBe(true);
      expect(readFileSync(startedFile, "utf8").trim().split("\n").filter(Boolean))
        .toHaveLength(1);
      const duplicate = await verifyCandidate(
        prepared.store,
        prepared.home.home,
        input,
        { reviewerExecutor: executor },
      );
      expect(duplicate).toMatchObject({
        ok: false,
        decision: "blocked",
        reason: "VERIFICATION_IN_PROGRESS",
      });
      expect(dispatches).toBe(0);
      writeFileSync(releaseFile, "release");
      const first = expectSuccess(await firstPromise);
      expect(first.ok).toBe(true);
      expect(dispatches).toBe(1);
      expect(readFileSync(startedFile, "utf8").trim().split("\n").filter(Boolean))
        .toHaveLength(2);
      const replay = await verifyCandidate(
        prepared.store,
        prepared.home.home,
        input,
        { reviewerExecutor: executor },
      );
      expect(replay).toMatchObject({ ok: true, decision: "passed", replayed: true });
      expect(dispatches).toBe(1);
      expect(readFileSync(startedFile, "utf8").trim().split("\n").filter(Boolean))
        .toHaveLength(2);
      const conflict = await verifyCandidate(
        prepared.store,
        prepared.home.home,
        reviewerInput(prepared, { attemptId: "other-reviewer-attempt" }),
        { reviewerExecutor: executor },
      );
      expect(conflict).toMatchObject({
        ok: false,
        decision: "blocked",
        reason: "EVIDENCE_CONFLICT",
      });
      const reusedReviewer = await verifyCandidate(
        prepared.store,
        prepared.home.home,
        reviewerInput(prepared, {}, { evidenceId: "evidence-2" }),
        { reviewerExecutor: executor },
      );
      expect(reusedReviewer).toMatchObject({
        ok: false,
        decision: "blocked",
        reason: "REVIEWER_ALREADY_RESERVED",
      });
      expect(dispatches).toBe(1);
      expect(readFileSync(startedFile, "utf8").trim().split("\n").filter(Boolean))
        .toHaveLength(2);
    } finally {
      rmSync(barrierRoot, { recursive: true, force: true });
    }
  }, 20_000);

  test("rejects an intervening reservation and release during targeted checks without reviewer dispatch", async () => {
    const barrierRoot = mkdtempSync(join(tmpdir(), "looper-verify-race-"));
    try {
      const startedFile = join(barrierRoot, "started.txt");
      const releaseFile = join(barrierRoot, "release.txt");
      const script = [
        "const fs=require('node:fs');",
        `fs.appendFileSync(${JSON.stringify(startedFile)}, 'run\\n');`,
        "const t=setInterval(()=>{",
        `if(fs.existsSync(${JSON.stringify(releaseFile)})){clearInterval(t);process.exit(0);}`,
        "},5);",
      ].join("");
      const prepared = await prepare({
        checks: [{ id: "unit", argv: [NODE, "-e", script], timeoutMs: 5_000 }],
        edits: (worktreePath) => {
          worktreeWrite(worktreePath, "a.txt", "worker edit\n");
        },
      });
      const binding = await bindingFor(prepared);
      let dispatches = 0;
      const executor = reviewerExecutor((request) => {
        dispatches += 1;
        return settlement(request, { summary: approvedSummary(binding) });
      });
      const verification = verifyCandidate(
        prepared.store,
        prepared.home.home,
        reviewerInput(prepared),
        { reviewerExecutor: executor },
      );
      for (let attempt = 0; attempt < 500 && !existsSync(startedFile); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(existsSync(startedFile)).toBe(true);
      const current = prepared.store.getLoop("loop-1")!;
      const reserved = prepared.store.applyOnce("admission", "reserve:worker-attempt-2", {
        attemptId: "worker-attempt-2",
      }, (ctx) => ctx.reserveAttempt({
        loopId: "loop-1",
        expectedRevision: current.revision,
        expectedEpoch: current.epoch,
        role: "worker",
        attemptId: "worker-attempt-2",
        leaseId: "lease-worker-2",
        reservationId: "res-worker-2",
        requested: { iterations: 1, toolCalls: 2, durationMs: 1_000, costMicros: 100 },
        pricing: { kind: "priced" },
      })).result;
      if (!reserved.accepted) throw new Error(`race reservation rejected: ${reserved.reason}`);
      const settled = prepared.store.applyOnce("usage", "worker-2-settle", {
        providerAttemptId: "worker-provider-2",
      }, (ctx) => ctx.settleUsage({
        loopId: "loop-1",
        attemptId: "worker-attempt-2",
        providerAttemptId: "worker-provider-2",
        epoch: reserved.lease.epoch,
        usage: { iterations: 1, toolCalls: 1, durationMs: 100, costMicros: 10 },
        certainty: "exact",
        final: true,
        decision: "release",
      })).result;
      expect(settled.accepted).toBe(true);
      writeFileSync(releaseFile, "release");
      const result = await verification;
      expect(result).toMatchObject({
        ok: false,
        decision: "blocked",
        reason: "STALE_EPOCH",
      });
      expect(dispatches).toBe(0);
      expect(prepared.store.getAttempt("reviewer-attempt-1")).toBeUndefined();
      expect(prepared.store.getLease("lease-reviewer-1")).toBeUndefined();
      expect(prepared.store.getReservation("res-reviewer-1")).toBeUndefined();
      expect(readFileSync(startedFile, "utf8").trim().split("\n").filter(Boolean))
        .toHaveLength(1);
      expect(prepared.store.getEvidence("evidence-1")).toMatchObject({
        decision: "failed",
        current: false,
      });
    } finally {
      rmSync(barrierRoot, { recursive: true, force: true });
    }
  }, 20_000);

  test("settles up to 128 reviewer usage reports across bounded accounting batches", async () => {
    const prepared = await prepare();
    const binding = await bindingFor(prepared);
    const summary = approvedSummary(binding);
    const result = expectSuccess(await verifyCandidate(
      prepared.store,
      prepared.home.home,
      reviewerInput(prepared),
      {
        reviewerExecutor: reviewerExecutor((request) => settlement(request, {
          summary,
          usage: Array.from({ length: 128 }, (_, index) => usageMessage(request, {
            providerAttemptId: `usage-report-${index + 1}`,
            usage: { iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 1 },
            certainty: "exact",
            final: index === 127,
          })),
        })),
      },
    ));
    expect(result.ok).toBe(true);
    expect(prepared.store.listUsageReceipts({ attemptId: "reviewer-attempt-1" }, 500))
      .toHaveLength(128);
    expect(prepared.store.getLease("lease-reviewer-1")).toMatchObject({ status: "released" });
    expect(prepared.store.getReservation("res-reviewer-1")).toMatchObject({ status: "settled" });
    expect(prepared.store.getLedgerTotals({ loopId: "loop-1" }).spent.costMicros).toBe(128);
    const events = prepared.store.readEvents(0, 500).events;
    expect(events.filter((event) => event.type === "usage.settled").length).toBe(129);
  }, 20_000);

  test("preserves uncertainty and charges across large usage batches instead of dropping them", async () => {
    const prepared = await prepare();
    const binding = await bindingFor(prepared);
    const summary = approvedSummary(binding);
    const result = await verifyCandidate(
      prepared.store,
      prepared.home.home,
      reviewerInput(prepared),
      {
        reviewerExecutor: reviewerExecutor((request) => settlement(request, {
          summary,
          usage: Array.from({ length: 70 }, (_, index) => index === 0
            ? usageMessage(request, {
              providerAttemptId: "usage-uncertain",
              usage: null,
              certainty: "uncertain",
              final: false,
            })
            : usageMessage(request, {
              providerAttemptId: `usage-${index}`,
              usage: { iterations: 0, toolCalls: 0, durationMs: 0, costMicros: 1 },
              certainty: "exact",
              final: index === 69,
            })),
        })),
      },
    );
    expect(result).toMatchObject({
      ok: false,
      decision: "blocked",
      reason: "REVIEWER_UNKNOWN_OUTCOME",
    });
    expect(prepared.store.listUsageReceipts({ attemptId: "reviewer-attempt-1" }, 500))
      .toHaveLength(70);
    expect(prepared.store.getUsageReceipt("usage-uncertain")).toMatchObject({
      status: "uncertain",
      certainty: "uncertain",
      charged: false,
    });
    expect(prepared.store.getLease("lease-reviewer-1")).toMatchObject({ status: "active" });
    expect(prepared.store.getReservation("res-reviewer-1")).toMatchObject({ status: "uncertain" });
    const receipts = prepared.store.listUsageReceipts({ attemptId: "reviewer-attempt-1" }, 500);
    expect(receipts.filter((receipt) => receipt.charged)).toHaveLength(69);
    expect(prepared.store.getLedgerTotals({ loopId: "loop-1" }).spent.costMicros).toBe(69);
  }, 20_000);



  test("blocks commit on stale revision and diverged refs while retaining work", async () => {
    const stale = await prepare({
      edits: (worktreePath) => {
        worktreeWrite(worktreePath, "a.txt", "worker edit\n");
      },
    });
    const staleBinding = await bindingFor(stale);
    const verified = expectSuccess(await verifyCandidate(
      stale.store,
      stale.home.home,
      reviewerInput(stale),
      { reviewerExecutor: approve(staleBinding) },
    ));
    const staleCommit = await commitVerifiedTree(stale.store, stale.home.home, {
      operationId: "commit-stale-revision",
      workspaceId: "ws-1",
      evidenceId: verified.evidenceId,
      expectedRevision: 0,
    });
    expect(staleCommit).toMatchObject({ status: "blocked", reason: "STALE_REVISION" });
    expect(stale.store.getCommitOperation("commit-stale-revision")).toBeUndefined();
    expect(readFileSync(join(stale.worktreePath, "a.txt"), "utf8")).toBe("worker edit\n");

    const diverged = await prepare({
      edits: (worktreePath) => {
        worktreeWrite(worktreePath, "a.txt", "worker edit\n");
      },
    });
    const divergedBinding = await bindingFor(diverged);
    const divergedVerified = expectSuccess(await verifyCandidate(
      diverged.store,
      diverged.home.home,
      reviewerInput(diverged),
      { reviewerExecutor: approve(divergedBinding) },
    ));
    await worktreeGit(diverged.worktreePath, [
      "-c", "user.name=External", "-c", "user.email=external@example.invalid",
      "commit", "--allow-empty", "-m", "external divergence",
    ]);
    const externalHead = (await runGit({
      cwd: diverged.worktreePath,
      args: ["rev-parse", "HEAD"],
    })).stdout.trim();
    const divergedCommit = await commitVerifiedTree(diverged.store, diverged.home.home, {
      operationId: "commit-diverged",
      workspaceId: "ws-1",
      evidenceId: divergedVerified.evidenceId,
    });
    expect(divergedCommit).toMatchObject({
      status: "uncertain",
      reason: "REF_DIVERGED",
      branchRef: "refs/heads/looper/ws-1",
    });
    expect(divergedCommit.status).toBe("uncertain");
    const headAfter = (await runGit({
      cwd: diverged.worktreePath,
      args: ["rev-parse", "HEAD"],
    })).stdout.trim();
    expect(headAfter).toBe(externalHead);
    expect(diverged.store.getCommitOperation("commit-diverged")).toMatchObject({
      status: "uncertain",
    });
    const blockedReplay = await commitVerifiedTree(diverged.store, diverged.home.home, {
      operationId: "commit-diverged",
      workspaceId: "ws-1",
      evidenceId: divergedVerified.evidenceId,
    });
    expect(blockedReplay).toMatchObject({ status: "uncertain", replayed: true });
    expect(readFileSync(join(diverged.worktreePath, "a.txt"), "utf8")).toBe("worker edit\n");
  }, 20_000);

  test("rejects a conflicting operation identity without creating a second commit", async () => {
    const conflict = await prepare({
      edits: (worktreePath) => {
        worktreeWrite(worktreePath, "a.txt", "worker edit\n");
      },
    });
    const conflictBinding = await bindingFor(conflict);
    const conflictVerified = expectSuccess(await verifyCandidate(
      conflict.store,
      conflict.home.home,
      reviewerInput(conflict),
      { reviewerExecutor: approve(conflictBinding) },
    ));
    const first = await commitVerifiedTree(conflict.store, conflict.home.home, {
      operationId: "commit-conflict",
      workspaceId: "ws-1",
      evidenceId: conflictVerified.evidenceId,
    });
    expect(first.status, JSON.stringify(first)).toBe("committed");
    const conflicting = await commitVerifiedTree(conflict.store, conflict.home.home, {
      operationId: "commit-conflict",
      workspaceId: "ws-1",
      evidenceId: "other-evidence",
    });
    expect(conflicting).toMatchObject({ status: "blocked", reason: "OPERATION_CONFLICT" });
    const count = await runGit({ cwd: conflict.worktreePath, args: ["rev-list", "--count", "HEAD"] });
    expect(count.stdout.trim()).toBe("2");
  }, 20_000);

  test("reconciles an interrupted commit after the branch effect without duplicate commits", async () => {
    const prepared = await prepare({
      edits: (worktreePath) => {
        worktreeWrite(worktreePath, "a.txt", "worker edit\n");
      },
    });
    const binding = await bindingFor(prepared);
    const verified = expectSuccess(await verifyCandidate(
      prepared.store,
      prepared.home.home,
      reviewerInput(prepared),
      { reviewerExecutor: approve(binding) },
    ));
    prepared.store.close();
    const faulty = open(prepared.home, {
      clock: () => new Date(Date.UTC(2026, 4, 1)),
      faults: {
        beforeCommit: (info) => {
          if (info.scope === "commit-result" && info.key === "commit-interrupted") {
            throw new Error("simulated crash after Git ref update");
          }
        },
      },
    });
    const interrupted = await commitVerifiedTree(faulty, prepared.home.home, {
      operationId: "commit-interrupted",
      workspaceId: "ws-1",
      evidenceId: verified.evidenceId,
    });
    expect(interrupted.status).toBe("uncertain");
    expect(interrupted).toMatchObject({ status: "uncertain", changed: false });
    const headAfterEffect = (await runGit({
      cwd: prepared.worktreePath,
      args: ["rev-parse", "HEAD"],
    })).stdout.trim();
    expect(headAfterEffect).not.toBe(prepared.contract.baseSha);
    expect(faulty.getCommitOperation("commit-interrupted")).toMatchObject({ status: "pending" });
    const count = await runGit({ cwd: prepared.worktreePath, args: ["rev-list", "--count", "HEAD"] });
    expect(count.stdout.trim()).toBe("2");
    faulty.close();

    const reopened = open(prepared.home);
    const recovered = await commitVerifiedTree(reopened, prepared.home.home, {
      operationId: "commit-interrupted",
      workspaceId: "ws-1",
      evidenceId: verified.evidenceId,
    });
    expect(recovered).toMatchObject({
      status: "committed",
      changed: true,
      commitSha: headAfterEffect,
      treeSha: binding.subjectDigest,
      reconciled: true,
    });
    expect(reopened.getCommitOperation("commit-interrupted")).toMatchObject({
      status: "committed",
      commitSha: headAfterEffect,
    });
    const countAfter = await runGit({ cwd: prepared.worktreePath, args: ["rev-list", "--count", "HEAD"] });
    expect(countAfter.stdout.trim()).toBe("2");
  }, 30_000);

  test("rolls back failed evidence transactions and rejects forged pass fields", async () => {
    const prepared = await prepare({
      edits: (worktreePath) => {
        worktreeWrite(worktreePath, "a.txt", "worker edit\n");
      },
      faults: {
        beforeCommit: (info) => {
          if (info.scope === "evidence" && info.key === "evidence-1") {
            throw new Error("simulated evidence rollback");
          }
        },
      },
    });
    const binding = await bindingFor(prepared);
    let dispatches = 0;
    const countingExecutor = reviewerExecutor((request) => {
      dispatches += 1;
      return settlement(request, { summary: approvedSummary(binding) });
    });
    const failedPersist = await verifyCandidate(
      prepared.store,
      prepared.home.home,
      reviewerInput(prepared),
      { reviewerExecutor: countingExecutor },
    );
    expect(failedPersist).toMatchObject({
      ok: false,
      reason: "EVIDENCE_RECORD_FAILED",
    });
    const retry = await verifyCandidate(
      prepared.store,
      prepared.home.home,
      reviewerInput(prepared),
      { reviewerExecutor: countingExecutor },
    );
    expect(retry).toMatchObject({
      ok: false,
      decision: "blocked",
      reason: "VERIFICATION_IN_PROGRESS",
    });
    expect(dispatches).toBe(1);
    expect(prepared.store.getEvidence("evidence-1")).toBeUndefined();
    expect(prepared.store.readReceipt("evidence", "evidence-1")).toBeUndefined();
    expect(prepared.store.readEvents(0, 100).events.some((event) => event.type === "evidence.recorded"))
      .toBe(false);
    const reviewerLease = prepared.store.getLease("lease-reviewer-1");
    expect(reviewerLease).toMatchObject({ status: "released" });

    const forgedInput = {
      evidenceId: "forged-evidence",
      workspaceId: "ws-1",
      loopId: "loop-1",
      runId: "run-1",
      taskId: "task-1",
      workerAttemptId: "worker-attempt-1",
      workerId: "worker-1",
      contractRevision: 1,
      contentDigest: prepared.contract.contentDigest,
      baseSha: prepared.contract.baseSha,
      headSha: prepared.contract.baseSha,
      subjectDigest: "a".repeat(40),
      snapshotDigest: "b".repeat(64),
      requestDigest: "c".repeat(64),
      current: true,
      complete: true,
      changed: true,
      checks: [],
      review: null,
    };
    expect(() => prepared.store.applyOnce("evidence", "forged-decision", {
      evidenceId: "forged-decision",
    }, (ctx) => ctx.recordEvidence({
      ...forgedInput,
      evidenceId: "forged-decision",
      decision: "passed",
    } as never))).toThrow(expect.objectContaining({ name: "StoreError", code: "INVALID_INPUT" }));
    const empty = prepared.store.applyOnce("evidence", "forged-evidence", {
      evidenceId: "forged-evidence",
    }, (ctx) => ctx.recordEvidence({
      ...forgedInput,
      evidenceId: "forged-evidence",
    })).result;
    expect(empty.decision).toBe("failed");
    expect(empty.reason).toBe("EMPTY_EVIDENCE");
    expect(prepared.store.getEvidence("forged-decision")).toBeUndefined();
    expect(workspaceGuardSanity(prepared.store)).toBe(true);
  }, 20_000);

  test("upgrades v3 stores, rolls back failed v4 migration and preserves M0 records", () => {
    const home = makeHome();
    const clock = () => new Date(Date.UTC(2026, 5, 1));
    const v3Migrations = [STORE_MIGRATIONS[0]!, STORE_MIGRATIONS[1]!, STORE_MIGRATIONS[2]!];
    const v3 = open(home, { clock, migrations: v3Migrations });
    expect(v3.health().schemaVersion).toBe(3);
    const priorPayload = { expectedRevision: 0, kept: true };
    v3.applyOnce("m0", "prior", priorPayload, (ctx) => {
      ctx.expectRevision(0);
      ctx.setMetadata("counter", "7");
      ctx.emit({ type: "m0.prior", correlationId: "m0-prior", data: { kept: true } });
      ctx.enqueue({ key: "effect-prior", kind: "test.effect", payload: { kept: true } });
      return { kept: "yes" };
    });
    v3.close();

    expect(() => openStore(home.home, {
      clock,
      faults: {
        migration: (info) => {
          if (info.version === 4 && info.stage === "after") {
            throw new Error("interrupted v4 upgrade");
          }
        },
      },
    })).toThrow(expect.objectContaining({ name: "StoreError", code: "MIGRATION_FAILED" }));

    const stillV3 = open(home, { clock, migrations: v3Migrations });
    expect(stillV3.health()).toMatchObject({ schemaVersion: 3, revision: 1, lastSequence: 1 });
    expect(stillV3.getMetadata("counter")).toBe("7");
    expect(stillV3.readReceipt("m0", "prior")).toMatchObject({ result: { kept: "yes" } });
    expect(stillV3.readEvents(0, 20).events.map((event) => event.type)).toEqual(["m0.prior"]);
    expect(stillV3.listOutbox().map((intent) => intent.key)).toEqual(["effect-prior"]);
    stillV3.close();

    const upgraded = open(home, { clock });
    expect(upgraded.health()).toMatchObject({
      schemaVersion: STORE_SCHEMA_VERSION,
      revision: 1,
      lastSequence: 1,
    });
    expect(STORE_SCHEMA_VERSION).toBe(4);
    expect(upgraded.getMetadata("counter")).toBe("7");
    expect(upgraded.readReceipt("m0", "prior")).toMatchObject({ result: { kept: "yes" } });
    expect(upgraded.applyOnce("m0", "prior", priorPayload, () => {
      throw new Error("replayed transition must not run");
    })).toMatchObject({ replayed: true, result: { kept: "yes" } });
    expect(upgraded.readEvents(0, 20).events.map((event) => event.type)).toEqual(["m0.prior"]);
    expect(upgraded.listOutbox().map((intent) => intent.key)).toEqual(["effect-prior"]);
    expect(upgraded.listEvidence()).toEqual([]);
    expect(upgraded.listCommitOperations()).toEqual([]);
    expect(upgraded.getEvidence("missing")).toBeUndefined();
    expect(upgraded.getCommitOperation("missing")).toBeUndefined();
  });

  test("R4: rejects a modify/test/restore check sequence and never certifies transient content", async () => {
    const markerRoot = mkdtempSync(join(tmpdir(), "looper-r4-sequence-"));
    const unitRuns = join(markerRoot, "unit-runs.txt");
    try {
      const prepared = await prepare({
        checks: [
          check("mutate", "require('node:fs').writeFileSync('a.txt', 'fixed\\n')"),
          check("unit", `require('node:fs').appendFileSync(${JSON.stringify(unitRuns)}, 'run\\n'); process.exit(require('node:fs').readFileSync('a.txt', 'utf8').trim() === 'fixed' ? 0 : 1)`),
          check("restore", "require('node:fs').writeFileSync('a.txt', 'base a\\n')"),
        ],
      });
      const result = await verifyCandidate(
        prepared.store,
        prepared.home.home,
        reviewerInput(prepared),
        { reviewerExecutor: unreachableExecutor() },
      );
      expect(result).toMatchObject({
        ok: false,
        decision: "blocked",
        reason: "CANDIDATE_CHANGED",
        evidenceId: "evidence-1",
      });
      if (result.ok) throw new Error("sequence must not pass");
      expect(result.detail).toContain("mutated its isolated candidate copy");
      // Only the mutating check ran; the test and restore checks never saw
      // transient content, and no reviewer was dispatched.
      expect(result.checks).toHaveLength(1);
      expect(result.checks?.[0]).toMatchObject({ id: "mutate", status: "passed", complete: true });
      expect(existsSync(unitRuns)).toBe(false);
      expect(prepared.store.getAttempt("reviewer-attempt-1")).toBeUndefined();
      expect(prepared.store.getEvidence("evidence-1")).toMatchObject({
        decision: "failed",
        reason: "STALE_EVIDENCE",
        current: false,
      });
      expect(readFileSync(join(prepared.worktreePath, "a.txt"), "utf8")).toBe("base a\n");
      expect(await commitVerifiedTree(prepared.store, prepared.home.home, {
        operationId: "commit-sequence",
        workspaceId: "ws-1",
        evidenceId: "evidence-1",
      })).toMatchObject({ status: "blocked", reason: "EVIDENCE_NOT_PASSED" });
    } finally {
      rmSync(markerRoot, { recursive: true, force: true });
    }
  }, 30_000);

  test("R4: ignored inputs cannot make a check pass, while irrelevant ignored files do not block the exact tree", async () => {
    const ignoredOnly = await prepare({
      initialFiles: {
        ".gitignore": "ignored-input.txt\n",
        "README.md": "initial\n",
        "a.txt": "broken\n",
      },
      edits: (worktreePath) => {
        worktreeWrite(worktreePath, "ignored-input.txt", "fixed\n");
      },
      checks: [check("unit", "let ok = false; try { ok = require('node:fs').readFileSync('ignored-input.txt', 'utf8').trim() === 'fixed'; } catch { ok = false; } process.exit(ok ? 0 : 1)")],
    });
    const ignoredResult = await verifyCandidate(
      ignoredOnly.store,
      ignoredOnly.home.home,
      reviewerInput(ignoredOnly),
      { reviewerExecutor: unreachableExecutor() },
    );
    expect(ignoredResult).toMatchObject({
      ok: false,
      decision: "failed",
      reason: "CHECK_FAILED",
      evidenceId: "evidence-1",
    });
    expect(ignoredOnly.store.getEvidence("evidence-1")?.checks[0]).toMatchObject({
      status: "failed",
      complete: true,
    });
    expect(ignoredOnly.store.getAttempt("reviewer-attempt-1")).toBeUndefined();
    // Ignored worker data is preserved in place, never deleted or delivered.
    expect(readFileSync(join(ignoredOnly.worktreePath, "ignored-input.txt"), "utf8")).toBe("fixed\n");
    expect(readFileSync(join(ignoredOnly.worktreePath, "a.txt"), "utf8")).toBe("broken\n");

    const positive = await prepare({
      initialFiles: {
        ".gitignore": "ignored-input.txt\n",
        "README.md": "initial\n",
        "a.txt": "broken\n",
      },
      edits: (worktreePath) => {
        worktreeWrite(worktreePath, "a.txt", "fixed\n");
        worktreeWrite(worktreePath, "ignored-input.txt", "fixed\n");
      },
      checks: [check("unit", "process.exit(require('node:fs').readFileSync('a.txt', 'utf8').trim() === 'fixed' ? 0 : 1)")],
    });
    const positiveBinding = await bindingFor(positive);
    const positiveResult = expectSuccess(await verifyCandidate(
      positive.store,
      positive.home.home,
      reviewerInput(positive),
      { reviewerExecutor: approve(positiveBinding) },
    ));
    expect(positiveResult.changed).toBe(true);
    const committed = await commitVerifiedTree(positive.store, positive.home.home, {
      operationId: "commit-ignored-positive",
      workspaceId: "ws-1",
      evidenceId: positiveResult.evidenceId,
    });
    expect(committed.status, JSON.stringify(committed)).toBe("committed");
    const tree = await runGit({ cwd: positive.worktreePath, args: ["ls-tree", "-r", "--name-only", "HEAD"] });
    expect(tree.stdout).toContain("a.txt");
    expect(tree.stdout).not.toContain("ignored-input.txt");
    expect(readFileSync(join(positive.worktreePath, "ignored-input.txt"), "utf8")).toBe("fixed\n");
  }, 30_000);

  test("R4: worker-created commits are rejected before verification and never labeled unchanged", async () => {
    const markerRoot = mkdtempSync(join(tmpdir(), "looper-r4-workercommit-"));
    const marker = join(markerRoot, "check-runs.txt");
    try {
      const changed = await prepare({
        edits: (worktreePath) => {
          worktreeWrite(worktreePath, "a.txt", "worker change\n");
        },
        checks: [check("unit", `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'run\\n')`)],
      });
      await worktreeGit(changed.worktreePath, [
        "-c", "user.name=Worker", "-c", "user.email=worker@example.invalid",
        "commit", "-a", "-m", "worker-created commit",
      ]);
      const workspace = changed.store.getWorkspace("ws-1")!;
      const relaxed = await captureCandidateState(changed.home.home, workspace);
      expect(relaxed.headSha).not.toBe(changed.contract.baseSha);
      await expect(captureCandidateState(changed.home.home, workspace, {
        requireBaseHead: true,
      })).rejects.toMatchObject({ reason: "WORKSPACE_MISMATCH" });
      const changedResult = await verifyCandidate(
        changed.store,
        changed.home.home,
        reviewerInput(changed),
        { reviewerExecutor: unreachableExecutor() },
      );
      expect(changedResult).toMatchObject({
        ok: false,
        decision: "blocked",
        reason: "WORKSPACE_INVALID",
      });
      if (changedResult.ok) throw new Error("worker commit must not verify");
      expect(changedResult.detail).toContain("authorized base");
      expect(existsSync(marker)).toBe(false);
      expect(changed.store.listEvidence()).toEqual([]);
      expect(changed.store.getAttempt("reviewer-attempt-1")).toBeUndefined();

      const empty = await prepare();
      await worktreeGit(empty.worktreePath, [
        "-c", "user.name=Worker", "-c", "user.email=worker@example.invalid",
        "commit", "--allow-empty", "-m", "worker empty commit",
      ]);
      const workerHead = (await runGit({
        cwd: empty.worktreePath,
        args: ["rev-parse", "HEAD"],
      })).stdout.trim();
      expect(workerHead).not.toBe(empty.contract.baseSha);
      const emptyResult = await verifyCandidate(
        empty.store,
        empty.home.home,
        reviewerInput(empty),
        { reviewerExecutor: unreachableExecutor() },
      );
      expect(emptyResult).toMatchObject({
        ok: false,
        decision: "blocked",
        reason: "WORKSPACE_INVALID",
      });
      expect(empty.store.listEvidence()).toEqual([]);
      // Storage refuses to record evidence bound to a moved HEAD, so no
      // journaled commit can ever report such a tree as unchanged.
      expect(() => empty.store.applyOnce("evidence", "r4-worker-head", {
        evidenceId: "r4-worker-head",
      }, (ctx) => ctx.recordEvidence({
        evidenceId: "r4-worker-head",
        workspaceId: "ws-1",
        loopId: "loop-1",
        runId: "run-1",
        taskId: "task-1",
        workerAttemptId: "worker-attempt-1",
        workerId: "worker-1",
        contractRevision: 1,
        contentDigest: empty.contract.contentDigest,
        baseSha: empty.contract.baseSha,
        headSha: workerHead,
        subjectDigest: "a".repeat(40),
        snapshotDigest: "b".repeat(64),
        requestDigest: "c".repeat(64),
        current: true,
        complete: true,
        changed: false,
        checks: [],
        review: null,
      }))).toThrow(/authorized base/);
      expect(empty.store.getEvidence("r4-worker-head")).toBeUndefined();
    } finally {
      rmSync(markerRoot, { recursive: true, force: true });
    }
  }, 30_000);

  test("R4: external mutation of the original worktree during a check blocks before the reviewer", async () => {
    const barrierRoot = mkdtempSync(join(tmpdir(), "looper-r4-external-"));
    try {
      const startedFile = join(barrierRoot, "started.txt");
      const releaseFile = join(barrierRoot, "release.txt");
      const script = [
        "const fs=require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(startedFile)}, 'started');`,
        "const t=setInterval(()=>{",
        `if(fs.existsSync(${JSON.stringify(releaseFile)})){clearInterval(t);process.exit(0);}`,
        "},5);",
      ].join("");
      const prepared = await prepare({
        edits: (worktreePath) => {
          worktreeWrite(worktreePath, "a.txt", "worker edit\n");
        },
        checks: [{ id: "unit", argv: [NODE, "-e", script], timeoutMs: 10_000 }],
      });
      const verification = verifyCandidate(
        prepared.store,
        prepared.home.home,
        reviewerInput(prepared),
        { reviewerExecutor: unreachableExecutor() },
      );
      for (let attempt = 0; attempt < 500 && !existsSync(startedFile); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(existsSync(startedFile)).toBe(true);
      worktreeWrite(prepared.worktreePath, "a.txt", "external mutation\n");
      writeFileSync(releaseFile, "release");
      const result = await verification;
      expect(result).toMatchObject({
        ok: false,
        decision: "blocked",
        reason: "CANDIDATE_CHANGED",
        evidenceId: "evidence-1",
      });
      if (result.ok) throw new Error("external mutation must block");
      expect(result.detail).toContain("during targeted check");
      expect(result.checks).toHaveLength(1);
      expect(prepared.store.getAttempt("reviewer-attempt-1")).toBeUndefined();
      expect(prepared.store.getEvidence("evidence-1")).toMatchObject({
        decision: "failed",
        current: false,
      });
      expect(readFileSync(join(prepared.worktreePath, "a.txt"), "utf8"))
        .toBe("external mutation\n");
    } finally {
      rmSync(barrierRoot, { recursive: true, force: true });
    }
  }, 30_000);

  test("R4: literal secrets are redacted across chunk splits and truncation boundaries in both streams", async () => {
    const opaque = "opaqueCanaryValue918273645";
    expect(redactText(opaque)).toBe(opaque);
    const prepared = await prepare();
    const binding = await bindingFor(prepared);
    const runCheck = (script: string) => executeVerificationCheck({
      check: { id: "unit", argv: [NODE, "-e", script], timeoutMs: 5_000 },
      scope: "targeted",
      binding,
      cwd: prepared.worktreePath,
      secrets: [opaque],
    });
    const splitScript = [
      "const fs = require('node:fs');",
      `const secret = ${JSON.stringify(opaque)};`,
      "fs.writeSync(1, secret.slice(0, 9));",
      "fs.writeSync(2, secret.slice(0, 13));",
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);",
      "fs.writeSync(1, secret.slice(9) + '\\n');",
      "fs.writeSync(2, secret.slice(13) + '\\n');",
      "process.exit(3);",
    ].join(" ");
    const split = await runCheck(splitScript);
    expect(split).toMatchObject({ status: "failed", exitCode: 3 });
    expect(split.stdout).toContain("[REDACTED]");
    expect(split.stderr).toContain("[REDACTED]");
    expect(JSON.stringify(split)).not.toContain(opaque);

    const straddleScript = [
      "const fs = require('node:fs');",
      `const secret = ${JSON.stringify(opaque)};`,
      "fs.writeSync(1, 'x'.repeat(4070) + secret + 'y'.repeat(200));",
      "fs.writeSync(2, 'e'.repeat(4070) + secret + 'z'.repeat(200));",
      "process.exit(0);",
    ].join(" ");
    const straddle = await runCheck(straddleScript);
    expect(straddle.status).toBe("passed");
    expect(straddle.truncated).toBe(true);
    for (const stream of [straddle.stdout!, straddle.stderr!]) {
      expect(Buffer.byteLength(stream, "utf8")).toBeLessThanOrEqual(4096);
      expect(stream).not.toContain(opaque);
      expect(stream).not.toContain(opaque.slice(0, 20));
      expect(stream).toContain("[REDACTED]");
    }
    const beyond = await runCheck([
      "const fs = require('node:fs');",
      `const secret = ${JSON.stringify(opaque)};`,
      "fs.writeSync(1, 'x'.repeat(6000) + secret);",
      "process.exit(0);",
    ].join(" "));
    expect(beyond.truncated).toBe(true);
    expect(Buffer.byteLength(beyond.stdout!, "utf8")).toBeLessThanOrEqual(4096);
    expect(beyond.stdout).not.toContain(opaque);
    expect(beyond.stdout).not.toContain(opaque.slice(0, 8));
  }, 30_000);

  test("R4: JSON-escaped secrets straddling the truncation boundary and at stream start do not leak prefixes", async () => {
    // Quote (34) + backslash (92): each raw byte escapes to two bytes, so
    // the JSON-escaped form (16384) is longer than the raw form (8192).
    const quoteBackslashSecret = `${String.fromCharCode(34, 92)}`.repeat(4096);
    const escapedSecret = JSON.stringify(quoteBackslashSecret).slice(1, -1);
    expect(Buffer.byteLength(quoteBackslashSecret, "utf8")).toBe(8192);
    expect(Buffer.byteLength(escapedSecret, "utf8")).toBe(16384);
    expect(escapedSecret.length).toBeGreaterThan(quoteBackslashSecret.length);
    const prepared = await prepare();
    const binding = await bindingFor(prepared);
    const runCheck = (script: string) => executeVerificationCheck({
      check: { id: "unit", argv: [NODE, "-e", script], timeoutMs: 5_000 },
      scope: "targeted",
      binding,
      cwd: prepared.worktreePath,
      secrets: [quoteBackslashSecret],
    });
    const assertStreamClean = (stream: string | undefined): void => {
      expect(stream).toBeDefined();
      const text = stream!;
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(4096);
      expect(text).not.toContain(quoteBackslashSecret);
      expect(text).not.toContain(quoteBackslashSecret.slice(0, 64));
      expect(text).not.toContain(escapedSecret.slice(0, 64));
      expect(text).not.toContain(escapedSecret.slice(0, 256));
      expect(text).not.toContain(escapedSecret.slice(-64));
    };
    const straddleScript = [
      "const fs = require('node:fs');",
      `const secret = ${JSON.stringify(quoteBackslashSecret)};`,
      "const escaped = JSON.stringify(secret).slice(1, -1);",
      "fs.writeSync(1, 'x'.repeat(4000) + secret + 'y'.repeat(500));",
      "fs.writeSync(2, 'e'.repeat(4000) + escaped + 'z'.repeat(500));",
      "process.exit(0);",
    ].join(" ");
    const straddle = await runCheck(straddleScript);
    expect(straddle.status).toBe("passed");
    expect(straddle.truncated).toBe(true);
    assertStreamClean(straddle.stdout);
    assertStreamClean(straddle.stderr);
    expect(straddle.stdout).toContain("[REDACTED]");
    expect(straddle.stderr).toContain("[REDACTED]");
    const atStartScript = [
      "const fs = require('node:fs');",
      `const secret = ${JSON.stringify(quoteBackslashSecret)};`,
      "const escaped = JSON.stringify(secret).slice(1, -1);",
      "fs.writeSync(1, escaped + 'y'.repeat(500));",
      "fs.writeSync(2, escaped + 'z'.repeat(500));",
      "process.exit(0);",
    ].join(" ");
    const atStart = await runCheck(atStartScript);
    expect(atStart.status).toBe("passed");
    expect(atStart.truncated).toBe(true);
    assertStreamClean(atStart.stdout);
    assertStreamClean(atStart.stderr);
    expect(atStart.stdout).toContain("[REDACTED]");
    expect(atStart.stderr).toContain("[REDACTED]");
    const oversizedEscapedSecret = `${String.fromCharCode(34, 92)}`.repeat(10_000);
    expect(Buffer.byteLength(oversizedEscapedSecret, "utf8")).toBeLessThanOrEqual(32768);
    expect(Buffer.byteLength(
      JSON.stringify(oversizedEscapedSecret).slice(1, -1),
      "utf8",
    )).toBeGreaterThan(32768);
    await expect(executeVerificationCheck({
      check: { id: "unit", argv: [NODE, "-e", "process.exit(0)"], timeoutMs: 5_000 },
      scope: "targeted",
      binding,
      cwd: prepared.worktreePath,
      secrets: [oversizedEscapedSecret],
    })).rejects.toBeInstanceOf(TypeError);
  }, 30_000);

  test("R4: auth-file secrets are redacted from evidence and persisted bytes on failure and success", async () => {
    const opaque = "opaqueAuthCanary9182736450";
    expect(redactText(opaque)).toBe(opaque);
    const writeAuth = (home: TestHome): void => {
      const dir = join(home.home, "worker", ".looper", "worker");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, "auth.json");
      writeFileSync(file, JSON.stringify({
        fixture: { type: "api_key", key: opaque },
      }), { mode: 0o600 });
      chmodSync(file, 0o600);
    };
    const scanDb = (dbPath: string): void => {
      for (const file of [dbPath, `${dbPath}-wal`]) {
        if (!existsSync(file)) continue;
        expect(readFileSync(file).includes(Buffer.from(opaque, "utf8"))).toBe(false);
      }
    };
    const leakRoot = mkdtempSync(join(tmpdir(), "looper-r4-leak-"));
    const leakFile = join(leakRoot, "leak-source.txt");
    writeFileSync(leakFile, `${opaque}\n`);
    const failingPrepared = await prepare({
      checks: [check("unit", `const s = require('node:fs').readFileSync(${JSON.stringify(leakFile)}, 'utf8'); process.stdout.write(s); process.stderr.write(s); process.exit(3)`)],
    });
    writeAuth(failingPrepared.home);
    const failResult = await verifyCandidate(
      failingPrepared.store,
      failingPrepared.home.home,
      reviewerInput(failingPrepared),
      { reviewerExecutor: unreachableExecutor() },
    );
    expect(failResult).toMatchObject({ ok: false, reason: "CHECK_FAILED" });
    expect(JSON.stringify(failResult)).not.toContain(opaque);
    const failRecord = failingPrepared.store.getEvidence("evidence-1");
    expect(failRecord?.checks[0]?.stdout).toContain("[REDACTED]");
    expect(failRecord?.checks[0]?.stderr).toContain("[REDACTED]");
    expect(JSON.stringify(failRecord)).not.toContain(opaque);
    failingPrepared.store.close();
    scanDb(failingPrepared.home.dbPath);

    const passing = await prepare({
      checks: [check("unit", `const s = require('node:fs').readFileSync(${JSON.stringify(leakFile)}, 'utf8'); process.stdout.write(s); process.stderr.write(s); process.exit(0)`)],
    });
    writeAuth(passing.home);
    const passingBinding = await bindingFor(passing);
    const passResult = expectSuccess(await verifyCandidate(
      passing.store,
      passing.home.home,
      reviewerInput(passing),
      { reviewerExecutor: approve(passingBinding) },
    ));
    for (const item of passResult.record.checks) {
      expect(item.stdout ?? "").not.toContain(opaque);
      expect(item.stderr ?? "").not.toContain(opaque);
      expect(item.stdout ?? "").toContain("[REDACTED]");
      expect(item.stderr ?? "").toContain("[REDACTED]");
    }
    expect(JSON.stringify(passResult.record)).not.toContain(opaque);
    passing.store.close();
    scanDb(passing.home.dbPath);
    rmSync(leakRoot, { recursive: true, force: true });
  }, 30_000);

  test("R4: evidence storage redacts supplied literal secrets without persisting them in receipts", async () => {
    const opaque = "opaqueStorageCanary9182736";
    expect(redactText(opaque)).toBe(opaque);
    const prepared = await prepare();
    const stored = prepared.store.applyOnce("evidence", "r4-storage-secret", {
      evidenceId: "r4-storage-secret",
    }, (ctx) => ctx.recordEvidence({
      evidenceId: "r4-storage-secret",
      workspaceId: "ws-1",
      loopId: "loop-1",
      runId: "run-1",
      taskId: "task-1",
      workerAttemptId: "worker-attempt-1",
      workerId: "worker-1",
      contractRevision: 1,
      contentDigest: prepared.contract.contentDigest,
      baseSha: prepared.contract.baseSha,
      headSha: prepared.contract.baseSha,
      subjectDigest: "a".repeat(40),
      snapshotDigest: "b".repeat(64),
      requestDigest: "c".repeat(64),
      current: true,
      complete: true,
      changed: true,
      checks: [{
        id: "unit",
        scope: "targeted",
        status: "failed",
        complete: true,
        contractRevision: 1,
        contentDigest: prepared.contract.contentDigest,
        baseSha: prepared.contract.baseSha,
        subjectDigest: "a".repeat(40),
        snapshotDigest: "b".repeat(64),
        inputDigest: "d".repeat(64),
        outputDigest: "e".repeat(64),
        exitCode: 3,
        stdout: opaque,
        stderr: `${opaque} ${opaque}`,
      }],
      review: null,
      redactionSecrets: [opaque],
    })).result;
    expect(stored.decision).toBe("failed");
    expect(stored.checks[0]?.stdout).toContain("[REDACTED]");
    expect(stored.checks[0]?.stdout).not.toContain(opaque);
    expect(stored.checks[0]?.stderr).not.toContain(opaque);
    expect(JSON.stringify(stored)).not.toContain(opaque);
    prepared.store.close();
    for (const file of [prepared.home.dbPath, `${prepared.home.dbPath}-wal`]) {
      if (!existsSync(file)) continue;
      expect(readFileSync(file).includes(Buffer.from(opaque, "utf8"))).toBe(false);
    }
  }, 30_000);
});

function unreachableExecutor(): (request: ReviewerExecutorRequest) => Promise<WorkerSettlement> {
  return async () => {
    throw new Error("reviewer must not be dispatched");
  };
}

function workspaceGuardSanity(store: Store): boolean {
  const workspace = store.getWorkspace("ws-1");
  return workspace !== undefined && workspace.status === "ready" && workspace.loopId === "loop-1";
}
