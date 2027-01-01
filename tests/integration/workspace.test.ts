import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  createGoalContract, createSeededIds,
  type AttemptLimits, type GoalContract, type GoalContractInput,
} from "@looper/core";
import {
  CheckpointError, MAX_HANDOFF_TEXT_BYTES, REDACTED, STORE_MIGRATIONS,
  WorkspaceError, assertCheckpointRestorable, captureCandidateState,
  captureWorkspaceSnapshot, collectConfiguredSecrets, createSafeGitEnv,
  ensureWorkspace, openStore, previewGoal, readActiveCheckpoint, readCheckpoint,
  readCheckpointContent, readWorkspaceFacts, redactBoundedText, redactText,
  resolveRepository, runGit, runGitChecked, writeCheckpoint,
  type ReserveAttemptInput, type Store, type WriteCheckpointInput,
} from "@looper/daemon";
import { afterEach, describe, expect, test } from "vitest";
import { createTestHome, type TestHome } from "../support/home.js";
import { createGitRepoFixture, snapshotTree, type GitRepoFixture } from "../support/repo.js";

const LIMITS: AttemptLimits = {
  maxAttempts: 3,
  maxIterations: 10,
  maxToolCalls: 100,
  maxDurationMs: 10_000,
  maxCostMicros: 10_000,
};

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
  const home = createTestHome("looper-workspace-");
  homes.push(home);
  return home;
}

function open(home: TestHome, options: Parameters<typeof openStore>[1] = {
  clock: () => new Date(Date.UTC(2026, 2, 1)),
}): Store {
  const store = openStore(home.home, options);
  stores.push(store);
  return store;
}

function makeContract(
  root: string,
  projectId: string,
  baseSha: string,
  excludedDirtyPaths: readonly string[] = [],
): GoalContract {
  const input: GoalContractInput = {
    goal: "Fix the failing fixture",
    acceptance: [{ id: "A1", statement: "Fixture passes" }],
    checks: [{ id: "unit", argv: ["true"], timeoutMs: 5_000 }],
    review: { path: "independent" },
    policy: { mode: "goal", delivery: "local" },
    limits: LIMITS,
    model: { provider: "test", model: "model-1" },
    project: { projectId, root },
    baseSha,
    excludedDirtyPaths,
  };
  return createGoalContract(input);
}

interface Setup {
  readonly loopId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly leaseId: string;
  readonly reservationId: string;
  readonly epoch: number;
  readonly contract: GoalContract;
}

function startAndReserve(
  store: Store,
  fixture: GitRepoFixture,
  facts: Awaited<ReturnType<typeof readWorkspaceFacts>>,
  options: { readonly loopId?: string; readonly projectId?: string; readonly baseSha?: string } = {},
): Setup {
  const ids = createSeededIds(11);
  const loopId = options.loopId ?? "loop-1";
  const runId = ids.next("run");
  const taskId = ids.next("task");
  const attemptId = ids.next("attempt");
  const leaseId = ids.next("lease");
  const reservationId = ids.next("res");
  const contract = makeContract(
    fixture.projectRoot,
    options.projectId ?? facts.project.projectId,
    options.baseSha ?? facts.baseSha,
    facts.excludedDirtyPaths,
  );
  const payload = { loopId, runId, taskId, digest: contract.contentDigest };
  store.applyOnce("loop", `start:${loopId}`, payload, (ctx) => ctx.startGoal({
    loopId,
    runId,
    taskId,
    actor: "user",
    contract,
    confirmedDigest: contract.contentDigest,
  }));
  const reserveInput: ReserveAttemptInput = {
    loopId,
    expectedRevision: 1,
    expectedEpoch: 0,
    role: "worker",
    attemptId,
    leaseId,
    reservationId,
    requested: { iterations: 1, toolCalls: 2, durationMs: 1_000, costMicros: 100 },
    pricing: { kind: "priced" },
  };
  const reserved = store.applyOnce("admission", `reserve:${attemptId}`, { attemptId }, (ctx) =>
    ctx.reserveAttempt(reserveInput)).result;
  expect(reserved.accepted, JSON.stringify(reserved)).toBe(true);
  if (!reserved.accepted) throw new Error("Reservation was rejected");
  return {
    loopId,
    runId,
    taskId,
    attemptId,
    leaseId,
    reservationId,
    epoch: reserved.lease.epoch,
    contract,
  };
}

async function prepareAttempt(
  fixture: GitRepoFixture,
  options: { readonly loopId?: string; readonly home?: TestHome } = {},
): Promise<{
  readonly home: TestHome;
  readonly store: Store;
  readonly facts: Awaited<ReturnType<typeof readWorkspaceFacts>>;
  readonly setup: Setup;
  readonly workspaceId: string;
  readonly worktreePath: string;
}> {
  const facts = await readWorkspaceFacts(fixture.projectRoot);
  const home = options.home ?? makeHome();
  const store = open(home);
  const setup = startAndReserve(store, fixture, facts, {
    ...(options.loopId === undefined ? {} : { loopId: options.loopId }),
  });
  const workspaceId = "ws-1";
  const workspace = await ensureWorkspace(store, home.home, {
    workspaceId,
    loopId: setup.loopId,
    runId: setup.runId,
  });
  return {
    home,
    store,
    facts,
    setup,
    workspaceId,
    worktreePath: workspace.worktreePath,
  };
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function blobPath(home: string, loopId: string, digest: string): string {
  return join(home, "runs", loopId, "checkpoints", "blobs", digest);
}

function manifestPath(home: string, loopId: string, checkpointId: string): string {
  return join(home, "runs", loopId, "checkpoints", "manifests", `${checkpointId}.json`);
}

describe("repository facts and isolated workspaces", () => {
  test("binds stable project identity and exposes staged, unstaged and untracked exclusions", async () => {
    const fixture = makeFixture({
      initialFiles: {
        "a.txt": "base a\n",
        "b.txt": "base b\n",
        "c.txt": "base c\n",
      },
    });
    const facts = await readWorkspaceFacts(fixture.projectRoot);
    expect(facts.project.projectId).toMatch(/^proj-[0-9a-f]{64}$/);
    expect(facts.project.root).toBe(fixture.projectRoot);
    expect(facts.baseSha).toBe(fixture.headSha());
    expect(facts.excludedDirtyPaths).toEqual([]);

    const otherPath = join(fixture.root, "other-worktree");
    fixture.git(["worktree", "add", "-q", "-b", "looper/other", otherPath, facts.baseSha]);
    const other = await readWorkspaceFacts(otherPath);
    expect(other.project.projectId).toBe(facts.project.projectId);
    expect(other.project.root).toBe(join(fixture.root, "other-worktree"));

    const otherRepo = createGitRepoFixture({ prefix: "looper-repo-other-", initialFiles: { "x.txt": "x\n" } });
    fixtures.push(otherRepo);
    const otherRepoFacts = await readWorkspaceFacts(otherRepo.projectRoot);
    expect(otherRepoFacts.project.projectId).not.toBe(facts.project.projectId);

    fixture.mkdir("nested");
    await expect(resolveRepository(fixture.path("nested"))).rejects.toMatchObject({
      name: "WorkspaceError", reason: "NOT_REPOSITORY_ROOT",
    });
    const plain = join(fixture.root, "not-a-repo");
    mkdirSync(plain);
    await expect(resolveRepository(plain)).rejects.toMatchObject({
      name: "WorkspaceError", reason: "NOT_REPOSITORY",
    });

    fixture.write("a.txt", "dirty a\n");
    fixture.write("b.txt", "dirty staged b\n");
    fixture.stage("b.txt");
    fixture.write("staged-new.txt", "staged new\n");
    fixture.stage("staged-new.txt");
    fixture.write("untracked.txt", "untracked\n");
    fixture.remove("c.txt");
    const before = fixture.snapshotSource();
    const dirty = await readWorkspaceFacts(fixture.projectRoot);
    expect(dirty.dirty.staged).toEqual(["b.txt", "staged-new.txt"]);
    expect(dirty.dirty.unstaged).toEqual(["a.txt", "c.txt"]);
    expect(dirty.dirty.untracked).toEqual(["untracked.txt"]);
    expect(dirty.excludedDirtyPaths).toEqual([
      "a.txt", "b.txt", "c.txt", "staged-new.txt", "untracked.txt",
    ]);
    expect(fixture.snapshotSource()).toEqual(before);

    const preview = previewGoal({
      projectPath: fixture.projectRoot,
      source: {
        kind: "plain",
        goal: "Fix the failing fixture",
        acceptance: [{ id: "A1", statement: "Fixture passes" }],
        checks: [{ id: "unit", argv: ["true"], timeoutMs: 5_000 }],
        review: { path: "independent", required: true },
        policy: { mode: "goal", delivery: "local" },
        limits: LIMITS,
        model: { provider: "test", model: "model-1" },
      },
    }, dirty);
    expect(preview.executionStarted).toBe(false);
    expect(preview.contract.excludedDirtyPaths).toEqual(dirty.excludedDirtyPaths);
    expect(preview.contract.baseSha).toBe(dirty.baseSha);
    expect(preview.contract.project).toEqual(dirty.project);
  });

  test("creates an owned worktree from committed base while preserving dirty primary checkout", async () => {
    const fixture = makeFixture({
      initialFiles: {
        "tracked.txt": "base tracked\n",
        "dir/nested.txt": "base nested\n",
      },
    });
    fixture.write("tracked.txt", "dirty unstaged\n");
    fixture.write("staged.txt", "dirty staged\n");
    fixture.stage("staged.txt");
    fixture.write("untracked.txt", "dirty untracked\n");
    const facts = await readWorkspaceFacts(fixture.projectRoot);
    const before = fixture.snapshotSource();
    const home = makeHome();
    const store = open(home);
    const setup = startAndReserve(store, fixture, facts);
    const workspace = await ensureWorkspace(store, home.home, {
      workspaceId: "ws-1",
      loopId: setup.loopId,
      runId: setup.runId,
    });
    expect(workspace).toMatchObject({
      workspaceId: "ws-1",
      loopId: setup.loopId,
      runId: setup.runId,
      projectId: facts.project.projectId,
      projectRoot: fixture.projectRoot,
      commonDir: facts.commonDir,
      baseSha: facts.baseSha,
      branchRef: "refs/heads/looper/ws-1",
      worktreePath: join(home.home, "runs", setup.loopId, "worktrees", "ws-1"),
      status: "ready",
    });
    expect(workspace.createdAt).not.toBe("");
    expect(snapshotTree(workspace.worktreePath).map(({ path, type, bytes }) => ({ path, type, bytes })))
      .toEqual([
        { path: "dir/nested.txt", type: "file", bytes: Buffer.from("base nested\n") },
        { path: "tracked.txt", type: "file", bytes: Buffer.from("base tracked\n") },
      ]);
    expect(fixture.readText("tracked.txt")).toBe("dirty unstaged\n");
    expect(fixture.readText("staged.txt")).toBe("dirty staged\n");
    expect(fixture.readText("untracked.txt")).toBe("dirty untracked\n");
    expect(fixture.snapshotSource()).toEqual(before);

    const head = await runGitChecked({ cwd: workspace.worktreePath, args: ["rev-parse", "HEAD"] });
    expect(head.stdout.trim()).toBe(facts.baseSha);
    const branch = await runGit({ cwd: workspace.worktreePath, args: ["symbolic-ref", "--short", "HEAD"] });
    expect(branch.stdout.trim()).toBe("looper/ws-1");
    const listing = await runGit({
      cwd: fixture.projectRoot,
      args: ["worktree", "list", "--porcelain"],
    });
    expect(listing.stdout.split("\n").filter((line) => line.startsWith("worktree "))).toHaveLength(2);

    const again = await ensureWorkspace(store, home.home, {
      workspaceId: "ws-1",
      loopId: setup.loopId,
      runId: setup.runId,
    });
    expect(again).toEqual(workspace);
    expect(store.listWorkspaces()).toHaveLength(1);
    const events = store.readEvents(0, 50).events.map((event) => event.type);
    expect(events).toContain("workspace.setupPending");
    expect(events).toContain("workspace.ready");
    expect(fixture.snapshotSource()).toEqual(before);
  });

  test("rejects traversal ids, collisions, symlink escapes and project mismatches", async () => {
    const fixture = makeFixture();
    const facts = await readWorkspaceFacts(fixture.projectRoot);
    const before = fixture.snapshotSource();
    const home = makeHome();
    const store = open(home);
    const setup = startAndReserve(store, fixture, facts);
    for (const badId of [".", "..", "../ws", "ws/other", ".hidden"]) {
      await expect(ensureWorkspace(store, home.home, {
        workspaceId: badId,
        loopId: setup.loopId,
        runId: setup.runId,
      })).rejects.toMatchObject({ name: "WorkspaceError", reason: "INVALID_INPUT" });
    }
    expect(store.listWorkspaces()).toEqual([]);

    fixture.git(["branch", "looper/ws-branch", facts.baseSha]);
    await expect(ensureWorkspace(store, home.home, {
      workspaceId: "ws-branch",
      loopId: setup.loopId,
      runId: setup.runId,
    })).rejects.toMatchObject({ name: "WorkspaceError", reason: "COLLISION" });
    expect(store.getWorkspace("ws-branch")).toBeUndefined();

    const collisionPath = join(home.home, "runs", setup.loopId, "worktrees", "ws-path");
    mkdirSync(collisionPath, { recursive: true });
    writeFileSync(join(collisionPath, "keep.txt"), "valuable\n");
    await expect(ensureWorkspace(store, home.home, {
      workspaceId: "ws-path",
      loopId: setup.loopId,
      runId: setup.runId,
    })).rejects.toMatchObject({ name: "WorkspaceError", reason: "COLLISION" });
    expect(readFileSync(join(collisionPath, "keep.txt"), "utf8")).toBe("valuable\n");
    expect(store.getWorkspace("ws-path")).toBeUndefined();

    const outside = join(fixture.root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(home.home, "runs", setup.loopId, "worktrees", "ws-link"));
    await expect(ensureWorkspace(store, home.home, {
      workspaceId: "ws-link",
      loopId: setup.loopId,
      runId: setup.runId,
    })).rejects.toMatchObject({ name: "WorkspaceError", reason: "COLLISION" });
    expect(existsSync(join(outside, "anything"))).toBe(false);

    const escapeHome = makeHome();
    const escapeOutside = join(escapeHome.root, "outside-runs");
    mkdirSync(escapeOutside);
    symlinkSync(escapeOutside, join(escapeHome.home, "runs"));
    const escapeStore = open(escapeHome);
    const escapeSetup = startAndReserve(escapeStore, fixture, facts, { loopId: "loop-escape" });
    await expect(ensureWorkspace(escapeStore, escapeHome.home, {
      workspaceId: "ws-escape",
      loopId: escapeSetup.loopId,
      runId: escapeSetup.runId,
    })).rejects.toMatchObject({ name: "WorkspaceError", reason: "UNSAFE_PATH" });
    expect(existsSync(join(escapeOutside, "looper"))).toBe(false);

    const mismatchHome = makeHome();
    const mismatchStore = open(mismatchHome);
    const mismatch = startAndReserve(mismatchStore, fixture, facts, {
      loopId: "loop-mismatch",
      projectId: `proj-${"0".repeat(64)}`,
    });
    await expect(ensureWorkspace(mismatchStore, mismatchHome.home, {
      workspaceId: "ws-mismatch",
      loopId: mismatch.loopId,
      runId: mismatch.runId,
    })).rejects.toMatchObject({ name: "WorkspaceError", reason: "PROJECT_MISMATCH" });

    const missingCommitHome = makeHome();
    const missingCommitStore = open(missingCommitHome);
    const missingCommit = startAndReserve(missingCommitStore, fixture, facts, {
      loopId: "loop-missing-commit",
      baseSha: "f".repeat(40),
    });
    await expect(ensureWorkspace(missingCommitStore, missingCommitHome.home, {
      workspaceId: "ws-missing-commit",
      loopId: missingCommit.loopId,
      runId: missingCommit.runId,
    })).rejects.toMatchObject({ name: "WorkspaceError", reason: "COMMIT_NOT_FOUND" });
    expect(fixture.snapshotSource()).toEqual(before);
  });

  test("ignores poisoned Git environment and repository hooks", async () => {
    const fixture = makeFixture();
    const facts = await readWorkspaceFacts(fixture.projectRoot);
    const before = fixture.snapshotSource();
    const hooksDir = fixture.path(".git/evil-hooks");
    mkdirSync(hooksDir, { recursive: true });
    const canary = join(fixture.root, "hook-canary");
    const hook = fixture.path(".git/evil-hooks/post-checkout");
    writeFileSync(hook, `#!/bin/sh\nprintf pwned > "${canary}"\n`);
    fixture.chmod(".git/evil-hooks/post-checkout", 0o755);
    fixture.git(["config", "core.hooksPath", hooksDir]);

    const poisoned = {
      GIT_DIR: join(fixture.root, "missing.git"),
      GIT_WORK_TREE: join(fixture.root, "missing-worktree"),
      GIT_INDEX_FILE: join(fixture.root, "missing-index"),
      GIT_OBJECT_DIRECTORY: join(fixture.root, "missing-objects"),
      GIT_COMMON_DIR: join(fixture.root, "missing-common"),
      GIT_CONFIG_GLOBAL: join(fixture.root, "missing-config"),
      GIT_CONFIG_PARAMETERS: "'core.hooksPath'='" + hooksDir + "'",
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(fixture.root, "missing-alternates"),
    };
    const saved = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(poisoned)) {
      saved.set(key, process.env[key]);
      process.env[key] = value;
    }
    const home = makeHome();
    const store = open(home);
    try {
      const poisonedFacts = await readWorkspaceFacts(fixture.projectRoot);
      expect(poisonedFacts).toEqual(facts);
      const setup = startAndReserve(store, fixture, poisonedFacts);
      const workspace = await ensureWorkspace(store, home.home, {
        workspaceId: "ws-poison",
        loopId: setup.loopId,
        runId: setup.runId,
      });
      expect(workspace.status).toBe("ready");
      expect(existsSync(canary)).toBe(false);
      expect(readFileSync(join(workspace.worktreePath, "README.md"), "utf8")).toBe("initial\n");
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(fixture.snapshotSource()).toEqual(before);
  });

  test("reconciles journaled pending setup and blocks ambiguous interrupted creation", async () => {
    const fixture = makeFixture();
    const facts = await readWorkspaceFacts(fixture.projectRoot);
    const before = fixture.snapshotSource();
    const home = makeHome();
    const store = open(home);
    const setup = startAndReserve(store, fixture, facts);
    const baseRecord = {
      loopId: setup.loopId,
      runId: setup.runId,
      projectId: facts.project.projectId,
      projectRoot: fixture.projectRoot,
      commonDir: facts.commonDir,
      baseSha: facts.baseSha,
    };
    const worktreesDir = join(home.home, "runs", setup.loopId, "worktrees");
    const pendingPath = join(worktreesDir, "ws-pending");
    const pendingPayload = {
      ...baseRecord,
      workspaceId: "ws-pending",
      branchRef: "refs/heads/looper/ws-pending",
      worktreePath: pendingPath,
    };
    const pending = store.applyOnce("workspace", "begin:ws-pending", pendingPayload, (ctx) =>
      ctx.beginWorkspaceSetup(pendingPayload)).result;
    expect(pending.status).toBe("pending");
    const reconciled = await ensureWorkspace(store, home.home, {
      workspaceId: "ws-pending",
      loopId: setup.loopId,
      runId: setup.runId,
    });
    expect(reconciled.status).toBe("ready");
    expect(existsSync(pendingPath)).toBe(true);

    const ambiguousPath = join(worktreesDir, "ws-ambiguous");
    const ambiguousPayload = {
      ...baseRecord,
      workspaceId: "ws-ambiguous",
      branchRef: "refs/heads/looper/ws-ambiguous",
      worktreePath: ambiguousPath,
    };
    store.applyOnce("workspace", "begin:ws-ambiguous", ambiguousPayload, (ctx) =>
      ctx.beginWorkspaceSetup(ambiguousPayload));
    mkdirSync(ambiguousPath, { recursive: true });
    writeFileSync(join(ambiguousPath, "partial.txt"), "valuable partial\n");
    await expect(ensureWorkspace(store, home.home, {
      workspaceId: "ws-ambiguous",
      loopId: setup.loopId,
      runId: setup.runId,
    })).rejects.toMatchObject({ name: "WorkspaceError", reason: "AMBIGUOUS" });
    expect(store.getWorkspace("ws-ambiguous")).toMatchObject({
      status: "blocked",
      blockedReason: expect.stringContaining("unowned worktree"),
    });
    expect(readFileSync(join(ambiguousPath, "partial.txt"), "utf8")).toBe("valuable partial\n");
    await expect(ensureWorkspace(store, home.home, {
      workspaceId: "ws-ambiguous",
      loopId: setup.loopId,
      runId: setup.runId,
    })).rejects.toMatchObject({ name: "WorkspaceError", reason: "BLOCKED" });

    const partialBranchId = "ws-branch-partial";
    const partialPath = join(worktreesDir, partialBranchId);
    const partialPayload = {
      ...baseRecord,
      workspaceId: partialBranchId,
      branchRef: `refs/heads/looper/${partialBranchId}`,
      worktreePath: partialPath,
    };
    store.applyOnce("workspace", `begin:${partialBranchId}`, partialPayload, (ctx) =>
      ctx.beginWorkspaceSetup(partialPayload));
    fixture.git(["branch", `looper/${partialBranchId}`, facts.baseSha]);
    await expect(ensureWorkspace(store, home.home, {
      workspaceId: partialBranchId,
      loopId: setup.loopId,
      runId: setup.runId,
    })).rejects.toMatchObject({ name: "WorkspaceError", reason: "AMBIGUOUS" });
    expect(store.getWorkspace(partialBranchId)?.status).toBe("blocked");
    expect(existsSync(partialPath)).toBe(false);
    expect(fixture.snapshotSource()).toEqual(before);
  });
});

describe("checkpoint capture, restore safety and persistence", () => {
  test("redacts output and bounds command text", async () => {
    const fixture = makeFixture();
    const secret = "sk-canary1234567890abcdef";
    fixture.git(["commit", "--allow-empty", "-q", "-m", `token=${secret}`]);
    const log = await runGit({ cwd: fixture.projectRoot, args: ["log", "-1", "--format=%s"] });
    expect(log.exitCode).toBe(0);
    expect(log.stdout).not.toContain(secret);
    expect(log.stdout).toContain(REDACTED);
    const colored = redactText(
      `Authorization: Bearer ${secret}\nGITHUB_TOKEN=abc123\nhttps://user:pass@example.invalid/x\n${secret}`,
    );
    expect(colored).not.toContain(secret);
    expect(colored).not.toContain("abc123");
    expect(colored).not.toContain("user:pass");
    const bounded = redactBoundedText("x".repeat(200), { maxBytes: 32 });
    expect(Buffer.byteLength(bounded, "utf8")).toBeLessThanOrEqual(32);
    expect(bounded).toContain("[truncated]");
    await expect(runGit({
      cwd: fixture.projectRoot,
      args: ["log", "--format=%s", "-1"],
      maxOutputBytes: 1,
    })).rejects.toMatchObject({ name: "GitCommandError", code: "OUTPUT_LIMIT" });
    const safeEnv = createSafeGitEnv();
    expect(safeEnv.GIT_ALLOW_PROTOCOL).toBe("");
    expect(safeEnv.GIT_NO_LAZY_FETCH).toBe("1");
    expect(safeEnv.GIT_DIR).toBeUndefined();
  });

  test("R4: literal secret redaction precedes truncation, covers escaped forms, and loads only from the private auth file", () => {
    const opaque = "opaqueCanaryValue918273645";
    expect(redactText(opaque)).toBe(opaque);
    const bothForms = redactText(
      `a ${opaque} b ${JSON.stringify(opaque).slice(1, -1)} c`,
      { secrets: [opaque] },
    );
    expect(bothForms).not.toContain(opaque);
    expect(bothForms.match(/\[REDACTED\]/g)).toHaveLength(2);
    const tricky = 'opaque"\\canary\\9182';
    const escapedTricky = JSON.stringify(tricky).slice(1, -1);
    const trickyOut = redactText(`x ${tricky} y ${escapedTricky} z`, { secrets: [tricky] });
    expect(trickyOut).not.toContain(tricky);
    expect(trickyOut).not.toContain(escapedTricky);
    expect(trickyOut).toContain(REDACTED);
    const bounded = redactBoundedText(
      `${"x".repeat(4070)}${opaque}${"y".repeat(200)}`,
      { maxBytes: 4096, secrets: [opaque] },
    );
    expect(Buffer.byteLength(bounded, "utf8")).toBeLessThanOrEqual(4096);
    expect(bounded).not.toContain(opaque);
    expect(bounded).not.toContain(opaque.slice(0, 20));
    expect(bounded).toContain(REDACTED);

    const home = makeHome();
    expect(collectConfiguredSecrets(home.home)).toEqual([]);
    const resourceDir = join(home.home, "worker", ".looper", "worker");
    mkdirSync(resourceDir, { recursive: true, mode: 0o700 });
    const authPath = join(resourceDir, "auth.json");
    writeFileSync(authPath, JSON.stringify({
      fixture: { type: "api_key", key: opaque },
    }), { mode: 0o600 });
    chmodSync(authPath, 0o600);
    expect(collectConfiguredSecrets(home.home)).toEqual([opaque]);
    chmodSync(authPath, 0o644);
    let failure: unknown;
    try {
      collectConfiguredSecrets(home.home);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(String((failure as Error).message)).toContain("unavailable");
    expect(String((failure as Error).message)).not.toContain(opaque);
  });

  test("R4: candidate capture digests ignored paths and can require the authorized base head", async () => {
    const fixture = makeFixture({
      initialFiles: {
        ".gitignore": "ignored-input.txt\n",
        "tracked.txt": "base\n",
      },
    });
    const prepared = await prepareAttempt(fixture);
    const { home, store, workspaceId, worktreePath, setup } = prepared;
    const ignoredDigestOf = (paths: readonly string[]): string => sha256(Buffer.from(
      paths.length === 0
        ? "empty\u0000"
        : `non-empty\u0000${[...paths].sort().map((path) => `${path}\u0000`).join("")}`,
      "utf8",
    ));
    writeFileSync(join(worktreePath, "ignored-input.txt"), "ignored\n");
    writeFileSync(join(worktreePath, "visible.txt"), "visible\n");
    const workspace = store.getWorkspace(workspaceId)!;
    const state = await captureCandidateState(home.home, workspace);
    expect(state.ignoredDigest).toBe(ignoredDigestOf(["ignored-input.txt"]));
    expect(state.ignoredDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(state.headSha).toBe(setup.contract.baseSha);
    expect(state.changed).toBe(true);
    const baseExact = await captureCandidateState(home.home, workspace, {
      requireBaseHead: true,
    });
    expect(baseExact.headSha).toBe(setup.contract.baseSha);
    expect(baseExact.ignoredDigest).toBe(state.ignoredDigest);

    // Removing the ignored file changes the digest to the empty marker;
    // restoring it restores the exact digest.
    unlinkSync(join(worktreePath, "ignored-input.txt"));
    const withoutIgnored = await captureCandidateState(home.home, workspace);
    expect(withoutIgnored.ignoredDigest).toBe(ignoredDigestOf([]));
    expect(withoutIgnored.ignoredDigest).not.toBe(state.ignoredDigest);

    // An ignored symlink naming the same path is inventoried as that path
    // only: its target directory is never traversed into the inventory.
    const outsideIgnored = join(fixture.root, "outside-ignored-target");
    mkdirSync(outsideIgnored);
    writeFileSync(join(outsideIgnored, "secret.txt"), "secret\n");
    symlinkSync(outsideIgnored, join(worktreePath, "ignored-input.txt"));
    const viaSymlink = await captureCandidateState(home.home, workspace);
    expect(viaSymlink.ignoredDigest).toBe(ignoredDigestOf(["ignored-input.txt"]));
    unlinkSync(join(worktreePath, "ignored-input.txt"));
    writeFileSync(join(worktreePath, "ignored-input.txt"), "ignored\n");
    const restored = await captureCandidateState(home.home, workspace);
    expect(restored.ignoredDigest).toBe(state.ignoredDigest);

    writeFileSync(join(worktreePath, "tracked.txt"), "worker change\n");
    await runGitChecked({
      cwd: worktreePath,
      args: [
        "-c", "user.name=Worker", "-c", "user.email=worker@example.invalid",
        "commit", "-a", "-m", "worker-created commit",
      ],
    });
    const moved = await captureCandidateState(home.home, workspace);
    expect(moved.headSha).not.toBe(setup.contract.baseSha);
    await expect(captureCandidateState(home.home, workspace, {
      requireBaseHead: true,
    })).rejects.toMatchObject({ reason: "WORKSPACE_MISMATCH" });
  });

  test("R4 regression: candidate capture digests a large ignored tree beyond the old path cap", async () => {
    const fixture = makeFixture({
      initialFiles: {
        ".gitignore": "ignored-tree/\n",
        "tracked.txt": "base\n",
      },
    });
    const prepared = await prepareAttempt(fixture);
    const { home, store, workspaceId, worktreePath } = prepared;
    const ignoredDir = join(worktreePath, "ignored-tree");
    mkdirSync(ignoredDir);
    for (let index = 0; index < 4200; index += 1) {
      writeFileSync(
        join(ignoredDir, `file-${String(index).padStart(4, "0")}.txt`),
        "x\n",
      );
    }
    const workspace = store.getWorkspace(workspaceId)!;
    // requireBaseHead is the capture verification performs before checks:
    // a large ignored tree must yield a stable digest there, not block.
    const state = await captureCandidateState(home.home, workspace, {
      requireBaseHead: true,
    });
    expect(state.ignoredDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(state.ignoredDigest).not.toBe(sha256(Buffer.from("empty\u0000", "utf8")));
    const again = await captureCandidateState(home.home, workspace, {
      requireBaseHead: true,
    });
    expect(again.ignoredDigest).toBe(state.ignoredDigest);
    const extraPath = join(ignoredDir, "file-extra.txt");
    writeFileSync(extraPath, "x\n");
    const withExtra = await captureCandidateState(home.home, workspace);
    expect(withExtra.ignoredDigest).not.toBe(state.ignoredDigest);
    unlinkSync(extraPath);
    const restored = await captureCandidateState(home.home, workspace);
    expect(restored.ignoredDigest).toBe(state.ignoredDigest);
  }, 30_000);

  test("keeps partial-clone Git operations offline and rejects unrepresentable pathnames", async () => {
    const fixture = makeFixture({ initialFiles: { "partial.txt": "partial content\n" } });
    const origin = join(fixture.root, "origin.git");
    fixture.git(["clone", "-q", "--bare", fixture.projectRoot, origin]);
    fixture.git(["-C", origin, "config", "uploadpack.allowFilter", "true"]);
    fixture.git(["-C", origin, "config", "uploadpack.allowAnySHA1InWant", "true"]);
    const partial = join(fixture.root, "partial");
    fixture.git([
      "clone", "-q", "--no-checkout", "--filter=blob:none", `file://${origin}`, partial,
    ]);
    const oid = fixture.git(["rev-parse", "HEAD:partial.txt"]).stdout.trim();
    const missing = await runGit({
      cwd: partial,
      args: ["cat-file", "blob", oid],
      encoding: "binary",
      redactOutput: false,
    });
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stdoutBytes?.length ?? 0).toBe(0);
    if (process.platform !== "win32") {
      const gitWithInput = (
        cwd: string,
        args: readonly string[],
        input: Buffer,
      ): Buffer => {
        const result = spawnSync("git", args, {
          cwd,
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: fixture.homeDir,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_TERMINAL_PROMPT: "0",
            LC_ALL: "C",
          },
          input,
          timeout: 10_000,
          shell: false,
        });
        if (result.error !== undefined) throw result.error;
        if (result.status !== 0) throw new Error("Fixture Git input command failed");
        return result.stdout as Buffer;
      };
      const addUnrepresentableIndexPath = (cwd: string): void => {
        const oid = gitWithInput(cwd, ["hash-object", "-w", "--stdin"], Buffer.from("bad\n"))
          .toString("utf8").trim();
        gitWithInput(cwd, ["update-index", "--add", "--index-info"], Buffer.concat([
          Buffer.from(`100644 ${oid}\t`), Buffer.from([0x62, 0x61, 0xff, 0x64]), Buffer.from("\n"),
        ]));
      };
      addUnrepresentableIndexPath(fixture.projectRoot);
      await expect(runGit({
        cwd: fixture.projectRoot,
        args: ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        redactOutput: false,
      })).rejects.toMatchObject({ name: "GitCommandError", code: "INVALID_UTF8" });
      await expect(readWorkspaceFacts(fixture.projectRoot)).rejects.toMatchObject({
        name: "WorkspaceError", reason: "INVALID_ENCODING",
      });
      const encodingFixture = makeFixture({ initialFiles: { "a.txt": "base\n" } });
      const encodingFacts = await readWorkspaceFacts(encodingFixture.projectRoot);
      const encodingHome = makeHome();
      const encodingStore = open(encodingHome);
      const encodingSetup = startAndReserve(encodingStore, encodingFixture, encodingFacts);
      const encodingWorkspace = await ensureWorkspace(encodingStore, encodingHome.home, {
        workspaceId: "ws-encoding",
        loopId: encodingSetup.loopId,
        runId: encodingSetup.runId,
      });
      addUnrepresentableIndexPath(encodingWorkspace.worktreePath);
      await expect(writeCheckpoint(encodingStore, encodingHome.home, {
        checkpointId: "cp-encoding",
        workspaceId: "ws-encoding",
        attemptId: encodingSetup.attemptId,
        leaseId: encodingSetup.leaseId,
        epoch: encodingSetup.epoch,
      })).rejects.toMatchObject({ name: "CheckpointError", reason: "SNAPSHOT_FAILED" });
      expect(encodingStore.getCheckpoint("cp-encoding")).toBeUndefined();
      expect(encodingStore.getCheckpointPointer("ws-encoding")).toBeUndefined();
    }
  });

  test("flags staged content that cannot be captured as unsafe restore", async () => {
    const fixture = makeFixture({ initialFiles: { "file.txt": "base\n" } });
    const facts = await readWorkspaceFacts(fixture.projectRoot);
    const home = makeHome();
    const store = open(home);
    const setup = startAndReserve(store, fixture, facts);
    const workspace = await ensureWorkspace(store, home.home, {
      workspaceId: "ws-staged-limit",
      loopId: setup.loopId,
      runId: setup.runId,
    });
    writeFileSync(join(workspace.worktreePath, "staged-big.txt"), "0123456789");
    await runGitChecked({ cwd: workspace.worktreePath, args: ["add", "--", "staged-big.txt"] });
    writeFileSync(join(workspace.worktreePath, "staged-big.txt"), "1");
    const snapshot = await captureWorkspaceSnapshot(workspace.worktreePath, {
      writeBlob: (bytes) => {
        const digest = sha256(bytes);
        return { ref: `sha256:${digest}`, digest, bytes: bytes.length };
      },
      maxFileBytes: 8,
      maxTotalBytes: 1024,
      maxFiles: 10,
    });
    expect(snapshot.unsafeRestore).toBe(true);
    const entry = snapshot.files.find((file) => file.path === "staged-big.txt");
    expect(entry).toMatchObject({ state: "captured", staged: true, unstaged: true });
    expect(entry!.stagedContent).toEqual({ state: "uncaptured", reason: "too-large" });
    expect(snapshot.uncaptured).toContainEqual({
      path: "staged-big.txt", reason: "staged-too-large",
    });
    expect(readFileSync(join(workspace.worktreePath, "staged-big.txt"), "utf8")).toBe("1");
  });

  test("writes and verifies checkpoints with staged, unstaged, untracked and handoff evidence", async () => {
    const fixture = makeFixture({
      initialFiles: {
        "tracked.txt": "base tracked\n",
        "staged.txt": "base staged\n",
        "remove.txt": "base remove\n",
      },
    });
    fixture.write("tracked.txt", "primary dirty tracked\n");
    fixture.write("primary-untracked.txt", "primary dirty untracked\n");
    const prepared = await prepareAttempt(fixture);
    const { home, store, setup, workspaceId, worktreePath } = prepared;
    const beforeSource = fixture.snapshotSource();
    const loopRevision = store.getLoop(setup.loopId)!.revision;
    const baselineRequest: WriteCheckpointInput = {
      checkpointId: "cp-base",
      workspaceId,
      attemptId: setup.attemptId,
      leaseId: setup.leaseId,
      epoch: setup.epoch,
      expectedRevision: loopRevision,
      kind: "baseline",
      handoff: { summary: "Baseline token=canary-baseline", completed: ["workspace ready"] },
      pendingEffects: ["effect-2", "effect-1", "effect-2"],
    };
    const baseline = await writeCheckpoint(store, home.home, baselineRequest);
    expect(baseline.replayed).toBe(false);
    expect(baseline.checkpoint).toMatchObject({
      checkpointId: "cp-base",
      workspaceId,
      loopId: setup.loopId,
      runId: setup.runId,
      taskId: setup.taskId,
      attemptId: setup.attemptId,
      leaseId: setup.leaseId,
      epoch: setup.epoch,
      kind: "baseline",
      ordinal: 1,
      baseSha: setup.contract.baseSha,
      headSha: setup.contract.baseSha,
      pendingEffects: ["effect-1", "effect-2"],
      unsafeRestore: false,
    });
    expect(baseline.manifest.handoff?.summary).not.toContain("canary-baseline");
    expect(baseline.manifest.handoff?.summary).toContain(REDACTED);
    expect(baseline.manifest.handoff?.missingFields).toContain("remaining");
    expect(baseline.manifest.index.captured).toBe(true);
    expect(baseline.manifest.staged).toEqual([]);
    expect(baseline.manifest.unstaged).toEqual([]);
    expect(baseline.manifest.files).toEqual([]);
    expect(baseline.restorable).toBe(true);
    expect(store.getActiveCheckpoint(workspaceId)?.checkpointId).toBe("cp-base");
    const baselineRead = readCheckpoint(store, home.home, "cp-base");
    expect(baselineRead.manifest).toMatchObject({
      checkpointId: "cp-base",
      headSha: setup.contract.baseSha,
      unsafeRestore: false,
    });
    const indexContent = readCheckpointContent(
      store,
      home.home,
      "cp-base",
      baseline.manifest.index.ref!,
    );
    expect(indexContent.subarray(0, 4).toString("utf8")).toBe("DIRC");
    expect(sha256(indexContent)).toBe(baseline.manifest.index.digest);

    const tooLarge = await writeCheckpoint(store, home.home, {
      checkpointId: "cp-too-large",
      workspaceId,
      attemptId: setup.attemptId,
      leaseId: setup.leaseId,
      epoch: setup.epoch,
      handoff: { summary: "x".repeat(MAX_HANDOFF_TEXT_BYTES + 100) },
    }).catch((error: unknown) => error);
    expect(tooLarge).toMatchObject({ name: "CheckpointError", reason: "HANDOFF_INVALID" });
    expect(store.getCheckpoint("cp-too-large")).toBeUndefined();
    expect(store.getCheckpointPointer(workspaceId)?.checkpointId).toBe("cp-base");

    writeFileSync(join(worktreePath, "tracked.txt"), "worktree tracked change\n");
    writeFileSync(join(worktreePath, "staged.txt"), "staged version\n");
    const addResult = await runGitChecked({
      cwd: worktreePath,
      args: ["add", "--", "staged.txt"],
    });
    expect(addResult.exitCode).toBe(0);
    writeFileSync(join(worktreePath, "new-staged.txt"), "added staged\n");
    await runGitChecked({ cwd: worktreePath, args: ["add", "--", "new-staged.txt"] });
    writeFileSync(join(worktreePath, "staged.txt"), "worktree staged change\n");
    unlinkSync(join(worktreePath, "new-staged.txt"));
    unlinkSync(join(worktreePath, "remove.txt"));
    writeFileSync(join(worktreePath, "untracked.bin"), Buffer.from([0, 1, 2, 255, 10]));
    const outsideSecret = join(fixture.root, "outside-secret.txt");
    writeFileSync(outsideSecret, "outside secret\n");
    symlinkSync(outsideSecret, join(worktreePath, "link-out"));

    const usageInput = {
      loopId: setup.loopId,
      attemptId: setup.attemptId,
      providerAttemptId: "provider-attempt-1",
      epoch: setup.epoch,
      usage: { iterations: 1, toolCalls: 2, durationMs: 100, costMicros: 50 },
      certainty: "exact" as const,
      final: true,
    };
    const cp1Request: WriteCheckpointInput = {
      checkpointId: "cp-1",
      workspaceId,
      attemptId: setup.attemptId,
      leaseId: setup.leaseId,
      epoch: setup.epoch,
      expectedRevision: loopRevision,
      kind: "checkpoint",
      handoff: {
        summary: "progress sk-canary1234567890abcdef",
        completed: ["tracked edit"],
        remaining: ["verify"],
      },
      pendingEffects: ["effect-2"],
      usage: [usageInput],
      taskStatus: "verifying",
    };
    const cp1 = await writeCheckpoint(store, home.home, cp1Request);
    expect(cp1.restorable).toBe(false);
    expect(cp1.checkpoint).toMatchObject({
      checkpointId: "cp-1",
      ordinal: 2,
      kind: "checkpoint",
      pendingEffects: ["effect-2"],
      unsafeRestore: true,
    });
    expect(cp1.pointer.checkpointId).toBe("cp-1");
    expect(cp1.manifest.staged).toEqual(["new-staged.txt", "staged.txt"]);
    expect(cp1.manifest.unstaged).toEqual([
      "new-staged.txt", "remove.txt", "staged.txt", "tracked.txt",
    ]);
    expect([...cp1.manifest.untracked].sort()).toEqual(["link-out", "untracked.bin"]);
    const trackedEntry = cp1.manifest.files.find((entry) => entry.path === "tracked.txt");
    expect(trackedEntry).toMatchObject({ state: "captured", staged: false, unstaged: true });
    expect(readCheckpointContent(store, home.home, "cp-1", trackedEntry!.ref!))
      .toEqual(Buffer.from("worktree tracked change\n"));
    const stagedEntry = cp1.manifest.files.find((entry) => entry.path === "staged.txt");
    expect(stagedEntry).toMatchObject({ state: "captured", staged: true, unstaged: true });
    expect(stagedEntry!.stagedContent).toMatchObject({
      state: "captured",
      bytes: Buffer.byteLength("staged version\n", "utf8"),
    });
    expect(stagedEntry!.stagedContent!.ref).not.toBe(stagedEntry!.ref);
    expect(readCheckpointContent(store, home.home, "cp-1", stagedEntry!.ref!))
      .toEqual(Buffer.from("worktree staged change\n"));
    expect(readCheckpointContent(store, home.home, "cp-1", stagedEntry!.stagedContent!.ref!))
      .toEqual(Buffer.from("staged version\n"));
    const addedStaged = cp1.manifest.files.find((entry) => entry.path === "new-staged.txt");
    expect(addedStaged).toMatchObject({ state: "deleted", staged: true, unstaged: true });
    expect(addedStaged!.stagedContent).toMatchObject({ state: "captured" });
    expect(readCheckpointContent(store, home.home, "cp-1", addedStaged!.stagedContent!.ref!))
      .toEqual(Buffer.from("added staged\n"));
    const removed = cp1.manifest.files.find((entry) => entry.path === "remove.txt");
    expect(removed).toMatchObject({ state: "deleted", staged: false });
    expect(removed!.stagedContent).toBeUndefined();
    const untracked = cp1.manifest.files.find((entry) => entry.path === "untracked.bin");
    expect(untracked).toMatchObject({ state: "captured", untracked: true });
    expect(readCheckpointContent(store, home.home, "cp-1", untracked!.ref!))
      .toEqual(Buffer.from([0, 1, 2, 255, 10]));
    const link = cp1.manifest.files.find((entry) => entry.path === "link-out");
    expect(link).toMatchObject({ state: "uncaptured", reason: "symlink" });
    expect(cp1.manifest.uncaptured).toEqual([{ path: "link-out", reason: "symlink" }]);
    expect(cp1.manifest.handoff?.summary).not.toContain("canary1234567890abcdef");
    expect(cp1.manifest.handoff?.summary).toContain(REDACTED);
    expect(lstatSync(join(worktreePath, "link-out")).isSymbolicLink()).toBe(true);
    expect(readFileSync(outsideSecret, "utf8")).toBe("outside secret\n");
    expect(readFileSync(join(worktreePath, "tracked.txt"), "utf8")).toBe("worktree tracked change\n");
    expect(() => assertCheckpointRestorable(cp1.manifest)).toThrowError(CheckpointError);
    expect(() => assertCheckpointRestorable(cp1.manifest)).toThrowError(
      expect.objectContaining({ reason: "UNSAFE_RESTORE" }),
    );

    expect(store.getUsageReceipt("provider-attempt-1")).toMatchObject({
      status: "settled",
      charged: true,
      usage: { iterations: 1, toolCalls: 2, durationMs: 100, costMicros: 50 },
    });
    expect(store.getTask(setup.taskId)?.status).toBe("verifying");
    const eventTypes = store.readEvents(0, 100).events.map((event) => event.type);
    expect(eventTypes).toContain("checkpoint.committed");
    expect(eventTypes).toContain("usage.settled");
    expect(eventTypes).toContain("task.statusChanged");
    const cp1Read = readCheckpoint(store, home.home, "cp-1");
    expect(cp1Read.restorable).toBe(false);
    expect(cp1Read.manifest.unsafeRestore).toBe(true);
    expect(store.getCheckpoint("cp-1")?.handoff?.summary).not.toContain("canary1234567890abcdef");
    await runGitChecked({
      cwd: worktreePath,
      args: ["reset", "-q", "HEAD", "--", "staged.txt"],
    });
    expect(readCheckpointContent(store, home.home, "cp-1", stagedEntry!.stagedContent!.ref!))
      .toEqual(Buffer.from("staged version\n"));

    const replayEvents = store.readEvents(0, 200).events.length;
    const baselineReplay = await writeCheckpoint(store, home.home, baselineRequest);
    expect(baselineReplay.replayed).toBe(true);
    expect(baselineReplay.checkpoint).toEqual(baseline.checkpoint);
    expect(baselineReplay.pointer).toEqual(baseline.pointer);
    expect(baselineReplay.pointer.checkpointId).toBe("cp-base");
    expect(store.getCheckpointPointer(workspaceId)?.checkpointId).toBe("cp-1");
    expect(store.listCheckpoints({ workspaceId })).toHaveLength(2);
    const cp1Replay = await writeCheckpoint(store, home.home, cp1Request);
    expect(cp1Replay.replayed).toBe(true);
    expect(cp1Replay.checkpoint).toEqual(cp1.checkpoint);
    expect(cp1Replay.pointer).toEqual(cp1.pointer);
    expect(cp1Replay.manifest.staged).toEqual(cp1.manifest.staged);
    expect(store.getCheckpointPointer(workspaceId)?.checkpointId).toBe("cp-1");
    expect(store.readEvents(0, 200).events).toHaveLength(replayEvents);
    const secretVariant = await writeCheckpoint(store, home.home, {
      ...cp1Request,
      handoff: { ...cp1Request.handoff, summary: "progress sk-other1234567890abcdef" },
    });
    expect(secretVariant.replayed).toBe(true);
    expect(secretVariant.pointer.checkpointId).toBe("cp-1");
    const changedRequests: WriteCheckpointInput[] = [
      { ...cp1Request, handoff: { summary: "different" } },
      { ...cp1Request, pendingEffects: ["effect-other"] },
      { ...cp1Request, usage: [{ ...usageInput, usage: { ...usageInput.usage, costMicros: 51 } }] },
      { ...cp1Request, taskStatus: "blocked" },
      { ...cp1Request, expectedRevision: loopRevision + 1 },
      { ...cp1Request, kind: "baseline" },
    ];
    for (const changed of changedRequests) {
      await expect(writeCheckpoint(store, home.home, changed)).rejects.toMatchObject({
        name: "CheckpointError",
        reason: "CONFLICT",
      });
      expect(store.getCheckpointPointer(workspaceId)?.checkpointId).toBe("cp-1");
      expect(store.listCheckpoints({ workspaceId })).toHaveLength(2);
    }

    const staleCases: Array<Record<string, unknown>> = [
      { attemptId: "attempt-missing" },
      { leaseId: "lease-missing" },
      { epoch: setup.epoch + 1 },
      { expectedRevision: loopRevision + 5 },
    ];
    for (const [index, override] of staleCases.entries()) {
      await expect(writeCheckpoint(store, home.home, {
        checkpointId: `cp-stale-${index}`,
        workspaceId,
        attemptId: setup.attemptId,
        leaseId: setup.leaseId,
        epoch: setup.epoch,
        ...override,
      } as Parameters<typeof writeCheckpoint>[2])).rejects.toMatchObject({
        name: "CheckpointError",
        reason: "STALE_AUTHORITY",
      });
      expect(store.getCheckpoint(`cp-stale-${index}`)).toBeUndefined();
    }
    const released = store.applyOnce("usage", "release-lease", {
      providerAttemptId: "provider-attempt-release",
    }, (ctx) => ctx.settleUsage({
      loopId: setup.loopId,
      attemptId: setup.attemptId,
      providerAttemptId: "provider-attempt-release",
      epoch: setup.epoch,
      usage: { iterations: 1, toolCalls: 0, durationMs: 50, costMicros: 10 },
      certainty: "exact",
      final: true,
      decision: "release",
    })).result;
    expect(released).toMatchObject({ accepted: true, decisionApplied: true });
    await expect(writeCheckpoint(store, home.home, {
      checkpointId: "cp-released",
      workspaceId,
      attemptId: setup.attemptId,
      leaseId: setup.leaseId,
      epoch: setup.epoch,
    })).rejects.toMatchObject({ name: "CheckpointError", reason: "STALE_AUTHORITY" });
    expect(store.getCheckpointPointer(workspaceId)?.checkpointId).toBe("cp-1");
    expect(cp1.checkpoint.checkpointId).toBe("cp-1");
    const replayAfterRelease = await writeCheckpoint(store, home.home, cp1Request);
    expect(replayAfterRelease.replayed).toBe(true);
    expect(replayAfterRelease.pointer).toEqual(cp1.pointer);
    expect(replayAfterRelease.checkpoint).toEqual(cp1.checkpoint);
    const baselineAfterRelease = await writeCheckpoint(store, home.home, baselineRequest);
    expect(baselineAfterRelease.replayed).toBe(true);
    expect(baselineAfterRelease.pointer).toEqual(baseline.pointer);
    expect(store.getCheckpointPointer(workspaceId)?.checkpointId).toBe("cp-1");
    expect(store.listCheckpoints({ workspaceId })).toHaveLength(2);

    const stagedEvidence = stagedEntry!.stagedContent!;
    expect(stagedEvidence.state).toBe("captured");
    const stagedBlobPath = blobPath(home.home, setup.loopId, stagedEvidence.digest!);
    const savedStagedBlob = readFileSync(stagedBlobPath);
    unlinkSync(stagedBlobPath);
    expect(() => readCheckpoint(store, home.home, "cp-1")).toThrowError(
      expect.objectContaining({ name: "CheckpointError", reason: "MISSING_CONTENT" }),
    );
    expect(readCheckpoint(store, home.home, "cp-base").checkpoint.checkpointId).toBe("cp-base");
    writeFileSync(stagedBlobPath, savedStagedBlob);
    writeFileSync(stagedBlobPath, Buffer.from("tampered staged\n"));
    expect(() => readCheckpoint(store, home.home, "cp-1")).toThrowError(
      expect.objectContaining({ name: "CheckpointError", reason: "CORRUPT_CONTENT" }),
    );
    writeFileSync(stagedBlobPath, savedStagedBlob);
    expect(() => assertCheckpointRestorable(readCheckpoint(store, home.home, "cp-1").manifest))
      .toThrowError(expect.objectContaining({ reason: "UNSAFE_RESTORE" }));

    const trackedBlob = trackedEntry!.ref!;
    const trackedDigest = trackedEntry!.digest!;
    const trackedBlobPath = blobPath(home.home, setup.loopId, trackedDigest);
    const savedBlob = readFileSync(trackedBlobPath);
    unlinkSync(trackedBlobPath);
    expect(() => readCheckpoint(store, home.home, "cp-1")).toThrowError(
      expect.objectContaining({ name: "CheckpointError", reason: "MISSING_CONTENT" }),
    );
    expect(() => readActiveCheckpoint(store, home.home, workspaceId)).toThrowError(
      expect.objectContaining({ name: "CheckpointError", reason: "MISSING_CONTENT" }),
    );
    expect(readCheckpoint(store, home.home, "cp-base").manifest.headSha).toBe(setup.contract.baseSha);
    writeFileSync(trackedBlobPath, savedBlob);
    expect(readCheckpoint(store, home.home, "cp-1").manifest.files.length).toBe(cp1.manifest.files.length);
    writeFileSync(trackedBlobPath, Buffer.from("tampered content\n"));
    expect(() => readCheckpoint(store, home.home, "cp-1")).toThrowError(
      expect.objectContaining({ name: "CheckpointError", reason: "CORRUPT_CONTENT" }),
    );
    expect(readCheckpoint(store, home.home, "cp-base").restorable).toBe(true);
    const cp1ManifestPath = manifestPath(home.home, setup.loopId, "cp-1");
    const savedManifest = readFileSync(cp1ManifestPath);
    const tamperedManifest = Buffer.from(savedManifest.toString("utf8").replace("cp-1", "cp-X"));
    writeFileSync(cp1ManifestPath, tamperedManifest);
    expect(() => readCheckpoint(store, home.home, "cp-1")).toThrowError(
      expect.objectContaining({ name: "CheckpointError", reason: "CORRUPT_MANIFEST" }),
    );
    writeFileSync(cp1ManifestPath, savedManifest);
    writeFileSync(trackedBlobPath, savedBlob);
    rmSync(manifestPath(home.home, setup.loopId, "cp-base"));
    expect(() => readCheckpoint(store, home.home, "cp-base")).toThrowError(
      expect.objectContaining({ name: "CheckpointError", reason: "MISSING_MANIFEST" }),
    );

    expect(fixture.snapshotSource()).toEqual(beforeSource);
    expect(readFileSync(join(worktreePath, "tracked.txt"), "utf8")).toBe("worktree tracked change\n");
    expect(readFileSync(join(worktreePath, "staged.txt"), "utf8")).toBe("worktree staged change\n");
    expect(readFileSync(join(worktreePath, "untracked.bin"))).toEqual(
      Buffer.from([0, 1, 2, 255, 10]),
    );
    expect(readCheckpointContent(store, home.home, "cp-1", trackedBlob))
      .toEqual(Buffer.from("worktree tracked change\n"));
  });

  test("rolls back checkpoint pointer, handoff, usage and task transition together", async () => {
    const fixture = makeFixture();
    const facts = await readWorkspaceFacts(fixture.projectRoot);
    const home = makeHome();
    let failCommit = false;
    const store = open(home, {
      clock: () => new Date(Date.UTC(2026, 2, 2)),
      faults: {
        beforeCommit: (info) => {
          if (failCommit && info.scope === "checkpoint" && info.key === "cp-rollback") {
            throw new Error("simulated disk full");
          }
        },
      },
    });
    const setup = startAndReserve(store, fixture, facts);
    const workspace = await ensureWorkspace(store, home.home, {
      workspaceId: "ws-1",
      loopId: setup.loopId,
      runId: setup.runId,
    });
    const workspaceId = workspace.workspaceId;
    const baseline = await writeCheckpoint(store, home.home, {
      checkpointId: "cp-base",
      workspaceId,
      attemptId: setup.attemptId,
      leaseId: setup.leaseId,
      epoch: setup.epoch,
      kind: "baseline",
    });
    expect(baseline.manifest.handoff).toBeNull();
    expect(store.getTask(setup.taskId)?.status).toBe("running");
    const beforeHealth = store.health();
    const beforeEvents = store.readEvents(0, 100).events.length;
    failCommit = true;
    await expect(writeCheckpoint(store, home.home, {
      checkpointId: "cp-rollback",
      workspaceId,
      attemptId: setup.attemptId,
      leaseId: setup.leaseId,
      epoch: setup.epoch,
      kind: "checkpoint",
      handoff: { summary: "not committed" },
      pendingEffects: ["effect-rollback"],
      usage: [{
        loopId: setup.loopId,
        attemptId: setup.attemptId,
        providerAttemptId: "provider-rollback",
        epoch: setup.epoch,
        usage: { iterations: 1, toolCalls: 1, durationMs: 100, costMicros: 25 },
        certainty: "exact",
        final: true,
      }],
      taskStatus: "verifying",
    })).rejects.toThrow("simulated disk full");
    expect(store.getCheckpoint("cp-rollback")).toBeUndefined();
    expect(store.getCheckpointPointer(workspaceId)?.checkpointId).toBe("cp-base");
    expect(store.getUsageReceipt("provider-rollback")).toBeUndefined();
    expect(store.getTask(setup.taskId)?.status).toBe("running");
    expect(store.health()).toEqual(beforeHealth);
    expect(store.readEvents(0, 100).events).toHaveLength(beforeEvents);
    expect(readCheckpoint(store, home.home, "cp-base").checkpoint.checkpointId).toBe("cp-base");
    expect(existsSync(manifestPath(home.home, setup.loopId, "cp-rollback"))).toBe(true);

    failCommit = false;
    const rollbackRequest: WriteCheckpointInput = {
      checkpointId: "cp-rollback",
      workspaceId,
      attemptId: setup.attemptId,
      leaseId: setup.leaseId,
      epoch: setup.epoch,
      kind: "checkpoint",
      handoff: { summary: "not committed" },
      pendingEffects: ["effect-rollback"],
      usage: [{
        loopId: setup.loopId,
        attemptId: setup.attemptId,
        providerAttemptId: "provider-rollback",
        epoch: setup.epoch,
        usage: { iterations: 1, toolCalls: 1, durationMs: 100, costMicros: 25 },
        certainty: "exact",
        final: true,
      }],
      taskStatus: "verifying",
    };
    const committed = await writeCheckpoint(store, home.home, rollbackRequest);
    expect(committed.checkpoint.ordinal).toBe(2);
    expect(committed.pointer.checkpointId).toBe("cp-rollback");
    expect(store.getUsageReceipt("provider-rollback")).toMatchObject({ status: "settled" });
    expect(store.getTask(setup.taskId)?.status).toBe("verifying");
    expect(committed.manifest.handoff?.summary).toBe("not committed");
    const replay = await writeCheckpoint(store, home.home, rollbackRequest);
    expect(replay.replayed).toBe(true);
    expect(replay.checkpoint).toEqual(committed.checkpoint);
    expect(replay.pointer).toEqual(committed.pointer);
    await expect(writeCheckpoint(store, home.home, {
      checkpointId: "cp-rollback",
      workspaceId,
      attemptId: setup.attemptId,
      leaseId: setup.leaseId,
      epoch: setup.epoch,
      kind: "checkpoint",
    })).rejects.toMatchObject({ name: "CheckpointError", reason: "CONFLICT" });
  });

  test("upgrades v2 stores, preserves M0 and Phase 2 records and rolls back failed v3 migration", () => {
    const home = makeHome();
    const clock = () => new Date(Date.UTC(2026, 3, 1));
    const v2 = open(home, {
      clock,
      migrations: [STORE_MIGRATIONS[0]!, STORE_MIGRATIONS[1]!],
    });
    expect(v2.health().schemaVersion).toBe(2);
    const priorPayload = { expectedRevision: 0, kept: true };
    v2.applyOnce("m0", "prior", priorPayload, (ctx) => {
      ctx.expectRevision(0);
      ctx.setMetadata("counter", "7");
      ctx.emit({ type: "m0.prior", correlationId: "m0-prior", data: { kept: true } });
      ctx.enqueue({ key: "effect-prior", kind: "test.effect", payload: { kept: true } });
      return { kept: "yes" };
    });
    const contract = makeContract("/tmp/looper-v2-project", "proj-v2", "a".repeat(40));
    const started = v2.applyOnce("loop", "start:loop-v2", { loopId: "loop-v2" }, (ctx) =>
      ctx.startGoal({
        loopId: "loop-v2",
        runId: "run-v2",
        taskId: "task-v2",
        actor: "user",
        contract,
        confirmedDigest: contract.contentDigest,
      })).result;
    expect(started.loopId).toBe("loop-v2");
    v2.close();
    stores.length = 0;

    const v3Migration = STORE_MIGRATIONS[2]!;
    expect(v3Migration.version).toBe(3);
    expect(() => openStore(home.home, {
      clock,
      faults: {
        migration: (info) => {
          if (info.version === v3Migration.version && info.stage === "after") {
            throw new Error("interrupted v3 upgrade");
          }
        },
      },
    })).toThrow(expect.objectContaining({ name: "StoreError", code: "MIGRATION_FAILED" }));

    const stillV2 = open(home, {
      clock,
      migrations: [STORE_MIGRATIONS[0]!, STORE_MIGRATIONS[1]!],
    });
    expect(stillV2.health()).toMatchObject({
      schemaVersion: 2, revision: 2, lastSequence: 2,
    });
    expect(stillV2.getMetadata("counter")).toBe("7");
    expect(stillV2.readReceipt("m0", "prior")).toMatchObject({ result: { kept: "yes" } });
    expect(stillV2.readEvents(0, 20).events.map((event) => event.type))
      .toEqual(["m0.prior", "goal.confirmed"]);
    expect(stillV2.listOutbox().map((intent) => intent.key)).toEqual([
      "effect-prior", "loop-v2.r1.admission.activate",
    ]);
    expect(stillV2.getLoop("loop-v2")).toMatchObject({ loopId: "loop-v2", projectId: "proj-v2" });
    stillV2.close();
    stores.length = 0;

    const upgraded = open(home, {
      clock,
      migrations: STORE_MIGRATIONS.slice(0, 3),
    });
    expect(upgraded.health()).toMatchObject({
      schemaVersion: 3,
      revision: 2,
      lastSequence: 2,
    });
    expect(upgraded.getMetadata("counter")).toBe("7");
    expect(upgraded.readReceipt("m0", "prior")).toMatchObject({ result: { kept: "yes" } });
    expect(upgraded.applyOnce("m0", "prior", priorPayload, () => {
      throw new Error("replayed transition must not run");
    })).toMatchObject({ replayed: true, result: { kept: "yes" } });
    expect(upgraded.readEvents(0, 20).events.map((event) => event.type))
      .toEqual(["m0.prior", "goal.confirmed"]);
    expect(upgraded.listOutbox().map((intent) => intent.key)).toEqual([
      "effect-prior", "loop-v2.r1.admission.activate",
    ]);
    expect(upgraded.getLoop("loop-v2")).toMatchObject({ loopId: "loop-v2", projectId: "proj-v2" });
    expect(upgraded.listWorkspaces()).toEqual([]);
    expect(upgraded.listCheckpoints()).toEqual([]);
  });
});
