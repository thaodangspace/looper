import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { candidateSnapshotDigest } from "@looper/core";
import {
  GitCommandError, createSafeGitEnv, runGit, runGitChecked,
} from "./command.js";
import {
  SnapshotError, captureWorkspaceSnapshot, ignoredPathsDigest,
  type WorkspaceSnapshot,
} from "./snapshot.js";
import {
  WorkspaceError, checkOwnedDirectoryPath, ensureOwnedDirectory,
  resolveRepository, validateRuntimeHome,
} from "./workspace.js";
import { redactText } from "../redaction.js";
import type { Store } from "../storage/database.js";
import type { WorkspaceRecord } from "../storage/operations.js";
import type {
  CommitCompletionStatus, CommitOperationRecord, CompleteCommitInput, EvidenceRecord,
} from "../storage/evidence.js";

const IDENTIFIER = /^[a-zA-Z0-9._:-]{1,128}$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_TIMEOUT_MS = 30_000;
const GIT_CAPTURE_BYTES = 64 * 1024;
const MAX_COMMIT_MESSAGE = 1024;
const DEFAULT_COMMIT_MESSAGE = "Apply verified Looper change";
const COMMIT_IDENTITY_ARGS = ["-c", "user.name=Looper", "-c", "user.email=looper@localhost"];
const GIT_GLOBAL_ARGS = [
  "--no-optional-locks",
  "-c", `core.hooksPath=${devNull}`,
  "-c", "core.fsmonitor=false",
  "-c", "core.untrackedCache=false",
  "-c", "gc.auto=0",
  "-c", "maintenance.auto=false",
  "-c", "submodule.recurse=false",
  "-c", "credential.helper=",
  "-c", "core.askPass=",
  "-c", "core.symlinks=true",
  "-c", "advice.detachedHead=false",
] as const;

export type CommitErrorReason =
  | "INVALID_INPUT"
  | "WORKSPACE_INVALID"
  | "WORKSPACE_MISMATCH"
  | "CANDIDATE_INVALID"
  | "CANDIDATE_UNCAPTURED"
  | "AMBIGUOUS_STAGED"
  | "GIT_FAILED";

export class CommitError extends Error {
  constructor(
    readonly reason: CommitErrorReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "CommitError";
  }
}

export interface CandidateState {
  readonly projectId: string;
  readonly commonDir: string;
  readonly worktreePath: string;
  readonly headSha: string;
  readonly branchRef: string;
  readonly baseSha: string;
  readonly baseTreeSha: string;
  readonly subjectDigest: string;
  readonly snapshotDigest: string;
  readonly changed: boolean;
  readonly snapshot: WorkspaceSnapshot;
  /**
   * Deterministic digest of the complete ignored inventory present in the
   * worktree; never part of the deliverable tree and never enumerated, so
   * large ignored trees (for example `node_modules`) cannot block capture.
   */
  readonly ignoredDigest: string;
}

export interface CommitVerifiedTreeInput {
  readonly operationId: string;
  readonly workspaceId: string;
  readonly evidenceId: string;
  readonly expectedRevision?: number;
  readonly expectedEpoch?: number;
  readonly message?: string;
}

export interface CommitSuccessResult {
  readonly status: "committed";
  readonly changed: true;
  readonly operationId: string;
  readonly workspaceId: string;
  readonly evidenceId: string;
  readonly branchRef: string;
  readonly baseSha: string;
  readonly parentSha: string;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly headSha: string;
  readonly postCommitVerified: true;
  readonly replayed: boolean;
  readonly reconciled: boolean;
  readonly record: CommitOperationRecord;
}

export interface CommitUnchangedResult {
  readonly status: "unchanged";
  readonly changed: false;
  readonly operationId: string;
  readonly workspaceId: string;
  readonly evidenceId: string;
  readonly branchRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly treeSha: string;
  readonly postCommitVerified: true;
  readonly replayed: boolean;
  readonly record: CommitOperationRecord;
}

export interface CommitBlockedResult {
  readonly status: "blocked" | "uncertain";
  readonly changed: false;
  readonly operationId: string;
  readonly workspaceId: string;
  readonly evidenceId: string;
  readonly reason: string;
  readonly detail?: string;
  readonly branchRef?: string;
  readonly parentSha?: string;
  readonly commitSha?: string;
  readonly replayed: boolean;
  readonly record?: CommitOperationRecord;
}

export type CommitVerifiedTreeResult =
  | CommitSuccessResult
  | CommitUnchangedResult
  | CommitBlockedResult;

interface GitCaptureResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertIdentifier(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw new CommitError("INVALID_INPUT", `Invalid ${label}`);
  }
}

function assertNonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new CommitError("INVALID_INPUT", `Invalid ${label}`);
  }
  return value;
}

function validateCommitMessage(value: unknown): string {
  if (value === undefined) return DEFAULT_COMMIT_MESSAGE;
  if (
    typeof value !== "string" || value.trim().length === 0 ||
    value.length > MAX_COMMIT_MESSAGE || /[\x00-\x1f\x7f]/.test(value)
  ) {
    throw new CommitError("INVALID_INPUT", "Invalid commit message");
  }
  return value;
}

function hashBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function runGitWithIndex(input: {
  readonly cwd: string;
  readonly indexFile: string;
  readonly args: readonly string[];
  readonly timeoutMs?: number;
}): Promise<GitCaptureResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...GIT_GLOBAL_ARGS, ...input.args], {
      cwd: input.cwd,
      env: {
        ...createSafeGitEnv(),
        GIT_INDEX_FILE: input.indexFile,
      },
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    const timeoutMs = input.timeoutMs ?? GIT_TIMEOUT_MS;
    const collect = (chunks: Buffer[], chunk: Buffer, current: number): number => {
      if (current >= GIT_CAPTURE_BYTES) return current;
      const remaining = GIT_CAPTURE_BYTES - current;
      const part = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      chunks.push(part);
      return current + part.length;
    };
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes = collect(stdout, chunk, stdoutBytes);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes = collect(stderr, chunk, stderrBytes);
    });
    child.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new GitCommandError("SPAWN_FAILED", "Failed to launch Git"));
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (timedOut) {
        reject(new GitCommandError("TIMEOUT", "Git command exceeded its deadline"));
        return;
      }
      const decode = (bytes: Buffer, label: string): string => {
        try {
          return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          reject(new GitCommandError("INVALID_UTF8", `Git ${label} is not valid UTF-8`));
          throw new Error("decoded");
        }
      };
      let stdoutText: string;
      let stderrText: string;
      try {
        stdoutText = decode(Buffer.concat(stdout), "stdout");
        stderrText = decode(Buffer.concat(stderr), "stderr");
      } catch {
        return;
      }
      if (code !== 0) {
        reject(new GitCommandError(
          "EXIT",
          `Git command failed: ${redactText(stderrText.trim() || stdoutText.trim())}`,
          { exitCode: code, signal, stdout: stdoutText, stderr: stderrText },
        ));
        return;
      }
      resolve({ exitCode: code, stdout: stdoutText, stderr: stderrText });
    });
  });
}

/**
 * Computes the Git tree id for the exact current worktree bytes (tracked,
 * staged, unstaged and untracked) using an isolated temporary index. The
 * workspace index and branch are left untouched.
 */
export async function computeWorktreeTreeDigest(options: {
  readonly worktreePath: string;
  readonly tempRoot: string;
  readonly timeoutMs?: number;
}): Promise<string> {
  if (!isRecord(options)) throw new CommitError("INVALID_INPUT", "Invalid tree digest input");
  if (typeof options.worktreePath !== "string" || typeof options.tempRoot !== "string") {
    throw new CommitError("INVALID_INPUT", "Invalid tree digest input");
  }
  let stats;
  try {
    stats = lstatSync(options.tempRoot);
  } catch {
    throw new CommitError("INVALID_INPUT", "Invalid tree temp directory");
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new CommitError("INVALID_INPUT", "Invalid tree temp directory");
  }
  const dir = mkdtempSync(join(options.tempRoot, "git-index-"));
  try {
    const indexFile = join(dir, "index");
    const common = {
      cwd: options.worktreePath,
      indexFile,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    };
    await runGitWithIndex({ ...common, args: ["read-tree", "HEAD"] });
    await runGitWithIndex({ ...common, args: ["add", "-A"] });
    const result = await runGitWithIndex({ ...common, args: ["write-tree"] });
    const tree = result.stdout.trim();
    if (!OBJECT_ID.test(tree)) {
      throw new CommitError("GIT_FAILED", "Invalid worktree tree id");
    }
    return tree;
  } catch (error) {
    if (error instanceof CommitError) throw error;
    if (error instanceof GitCommandError) {
      throw new CommitError("GIT_FAILED", redactText(error.message), { cause: error });
    }
    throw new CommitError("GIT_FAILED", "Failed to compute worktree tree", { cause: error });
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Temporary index cleanup is best effort.
    }
  }
}

function commitError(error: unknown, fallback: string): CommitError {
  if (error instanceof CommitError) return error;
  if (error instanceof WorkspaceError || error instanceof SnapshotError) {
    return new CommitError("WORKSPACE_INVALID", redactText(error.message), { cause: error });
  }
  if (error instanceof GitCommandError) {
    return new CommitError("GIT_FAILED", redactText(error.message), { cause: error });
  }
  return new CommitError("WORKSPACE_INVALID", fallback, { cause: error });
}

export interface CaptureCandidateStateOptions {
  /**
   * Require HEAD to be exactly the authorized base commit on the owned
   * branch. Verification and the runner's pre-handoff capture use this so a
   * worker-created commit can never be certified or relabeled unchanged;
   * post-commit rechecks leave it unset because the daemon commit is HEAD.
   */
  readonly requireBaseHead?: boolean;
}

/**
 * Captures the exact candidate state for a workspace: repository identity,
 * branch, head, material worktree snapshot and effective Git tree id.
 */
export async function captureCandidateState(
  homeInput: string,
  workspaceInput: WorkspaceRecord,
  options?: CaptureCandidateStateOptions,
): Promise<CandidateState> {
  if (!isRecord(workspaceInput)) {
    throw new CommitError("INVALID_INPUT", "Invalid workspace");
  }
  let requireBaseHead = false;
  if (options !== undefined) {
    if (!isRecord(options)) {
      throw new CommitError("INVALID_INPUT", "Invalid candidate capture options");
    }
    for (const key of Object.keys(options)) {
      if (key !== "requireBaseHead") {
        throw new CommitError("INVALID_INPUT", "Invalid candidate capture options");
      }
    }
    if (options.requireBaseHead !== undefined && typeof options.requireBaseHead !== "boolean") {
      throw new CommitError("INVALID_INPUT", "Invalid candidate capture options");
    }
    requireBaseHead = options.requireBaseHead ?? false;
  }
  const workspace = workspaceInput;
  let home: string;
  try {
    home = validateRuntimeHome(homeInput);
  } catch (error) {
    throw commitError(error, "Invalid runtime home");
  }
  const expectedPath = join(home, "runs", workspace.loopId, "worktrees", workspace.workspaceId);
  if (workspace.worktreePath !== expectedPath) {
    throw new CommitError("WORKSPACE_MISMATCH", "Worktree is outside the owned home");
  }
  try {
    checkOwnedDirectoryPath(home, [
      "runs", workspace.loopId, "worktrees", workspace.workspaceId,
    ]);
  } catch (error) {
    throw commitError(error, "Unsafe owned worktree path");
  }
  let repo;
  try {
    repo = await resolveRepository(workspace.worktreePath);
  } catch (error) {
    throw commitError(error, "Worktree is not a valid repository");
  }
  if (
    repo.root !== workspace.worktreePath ||
    repo.projectId !== workspace.projectId ||
    repo.commonDir !== workspace.commonDir
  ) {
    throw new CommitError("WORKSPACE_MISMATCH", "Worktree identity does not match the workspace");
  }
  let branchRef: string;
  try {
    const symbolic = await runGitChecked({
      cwd: workspace.worktreePath,
      args: ["symbolic-ref", "-q", "HEAD"],
    });
    branchRef = symbolic.stdout.trim();
    const head = await runGitChecked({
      cwd: workspace.worktreePath,
      args: ["rev-parse", "--verify", "HEAD^{commit}"],
    });
    const headSha = head.stdout.trim();
    if (!OBJECT_ID.test(headSha)) {
      throw new CommitError("WORKSPACE_INVALID", "Invalid worktree HEAD");
    }
    if (branchRef !== workspace.branchRef) {
      throw new CommitError("WORKSPACE_MISMATCH", "Worktree branch does not match its owned reference");
    }
    if (requireBaseHead && headSha !== workspace.baseSha) {
      throw new CommitError(
        "WORKSPACE_MISMATCH",
        "Worktree HEAD is not the authorized base commit",
      );
    }
    const ancestor = await runGit({
      cwd: workspace.worktreePath,
      args: ["merge-base", "--is-ancestor", workspace.baseSha, headSha],
    });
    if (ancestor.exitCode !== 0) {
      throw new CommitError("WORKSPACE_MISMATCH", "Worktree HEAD is not derived from the base commit");
    }
    let snapshot: WorkspaceSnapshot;
    try {
      snapshot = await captureWorkspaceSnapshot(workspace.worktreePath, {
        writeBlob: (bytes) => {
          const digest = hashBytes(bytes);
          return { ref: `sha256:${digest}`, digest, bytes: bytes.length };
        },
      });
    } catch (error) {
      throw commitError(error, "Failed to snapshot the worktree");
    }
    if (
      snapshot.projectId !== workspace.projectId ||
      snapshot.commonDir !== workspace.commonDir ||
      snapshot.branchRef !== workspace.branchRef ||
      snapshot.headSha !== headSha
    ) {
      throw new CommitError("WORKSPACE_MISMATCH", "Worktree snapshot does not match the workspace");
    }
    if (snapshot.uncaptured.length > 0 || snapshot.unsafeRestore) {
      throw new CommitError(
        "CANDIDATE_UNCAPTURED",
        "Worktree contains material content that cannot be captured",
      );
    }
    for (const entry of snapshot.files) {
      if (
        entry.stagedContent?.state === "captured" &&
        (entry.state !== "captured" || entry.stagedContent.digest !== entry.digest)
      ) {
        throw new CommitError(
          "AMBIGUOUS_STAGED",
          "Staged content differs from the material worktree content",
        );
      }
    }
    let tempRoot: string;
    try {
      tempRoot = ensureOwnedDirectory(home, ["runs", workspace.loopId, "verification"]);
    } catch (error) {
      throw commitError(error, "Unsafe verification directory");
    }
    let ignoredDigest: string;
    try {
      ignoredDigest = await ignoredPathsDigest(workspace.worktreePath);
    } catch (error) {
      throw commitError(error, "Failed to list ignored worktree paths");
    }
    const subjectDigest = await computeWorktreeTreeDigest({
      worktreePath: workspace.worktreePath,
      tempRoot,
    });
    const baseTree = await runGitChecked({
      cwd: workspace.worktreePath,
      args: ["rev-parse", "--verify", `${workspace.baseSha}^{tree}`],
    });
    const baseTreeSha = baseTree.stdout.trim();
    if (!OBJECT_ID.test(baseTreeSha)) {
      throw new CommitError("WORKSPACE_INVALID", "Invalid base tree id");
    }
    return Object.freeze({
      projectId: workspace.projectId,
      commonDir: workspace.commonDir,
      worktreePath: workspace.worktreePath,
      headSha,
      branchRef,
      baseSha: workspace.baseSha,
      baseTreeSha,
      subjectDigest,
      snapshotDigest: candidateSnapshotDigest(snapshot),
      changed: subjectDigest !== baseTreeSha,
      snapshot,
      ignoredDigest,
    });
  } catch (error) {
    throw commitError(error, "Failed to capture the candidate state");
  }
}

function validateCommitInput(value: unknown): {
  readonly operationId: string;
  readonly workspaceId: string;
  readonly evidenceId: string;
  readonly expectedRevision?: number;
  readonly expectedEpoch?: number;
  readonly message: string;
} {
  if (!isRecord(value)) throw new CommitError("INVALID_INPUT", "Invalid commit input");
  for (const key of Object.keys(value)) {
    if (!["operationId", "workspaceId", "evidenceId", "expectedRevision", "expectedEpoch", "message"]
      .includes(key)) {
      throw new CommitError("INVALID_INPUT", "Invalid commit input");
    }
  }
  for (const key of ["operationId", "workspaceId", "evidenceId"]) {
    if (!Object.hasOwn(value, key)) throw new CommitError("INVALID_INPUT", `Missing ${key}`);
  }
  assertIdentifier(value.operationId, "commit operation id");
  assertIdentifier(value.workspaceId, "workspace id");
  assertIdentifier(value.evidenceId, "evidence id");
  const expectedRevision = value.expectedRevision === undefined
    ? undefined
    : assertNonNegativeInt(value.expectedRevision, "expected revision");
  const expectedEpoch = value.expectedEpoch === undefined
    ? undefined
    : assertNonNegativeInt(value.expectedEpoch, "expected epoch");
  return {
    operationId: value.operationId,
    workspaceId: value.workspaceId,
    evidenceId: value.evidenceId,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    ...(expectedEpoch === undefined ? {} : { expectedEpoch }),
    message: validateCommitMessage(value.message),
  };
}

function fullCommitMessage(message: string, input: {
  readonly operationId: string;
  readonly evidenceId: string;
  readonly subjectDigest: string;
}): string {
  return [
    message,
    `Looper-Operation: ${input.operationId} | Looper-Evidence: ${input.evidenceId} | Looper-Tree: ${input.subjectDigest}`,
  ].join("\n\n");
}

function blocked(
  input: { readonly operationId: string; readonly workspaceId: string; readonly evidenceId: string },
  status: "blocked" | "uncertain",
  reason: string,
  extras: {
    readonly detail?: string;
    readonly record?: CommitOperationRecord;
    readonly replayed?: boolean;
    readonly branchRef?: string;
    readonly parentSha?: string;
    readonly commitSha?: string;
  } = {},
): CommitBlockedResult {
  return Object.freeze({
    status,
    changed: false,
    operationId: input.operationId,
    workspaceId: input.workspaceId,
    evidenceId: input.evidenceId,
    reason,
    ...(extras.detail === undefined ? {} : { detail: extras.detail }),
    ...(extras.record === undefined ? {} : { record: extras.record }),
    replayed: extras.replayed ?? false,
    ...(extras.branchRef === undefined ? {} : { branchRef: extras.branchRef }),
    ...(extras.parentSha === undefined ? {} : { parentSha: extras.parentSha }),
    ...(extras.commitSha === undefined ? {} : { commitSha: extras.commitSha }),
  });
}

function successCommitted(
  input: { readonly operationId: string; readonly workspaceId: string; readonly evidenceId: string },
  record: CommitOperationRecord,
  options: { readonly replayed: boolean; readonly reconciled: boolean },
): CommitSuccessResult {
  return Object.freeze({
    status: "committed",
    changed: true,
    operationId: input.operationId,
    workspaceId: input.workspaceId,
    evidenceId: input.evidenceId,
    branchRef: record.branchRef,
    baseSha: record.baseSha,
    parentSha: record.parentSha,
    commitSha: record.commitSha!,
    treeSha: record.treeSha!,
    headSha: record.commitSha!,
    postCommitVerified: true,
    replayed: options.replayed,
    reconciled: options.reconciled,
    record,
  });
}

function successUnchanged(
  input: { readonly operationId: string; readonly workspaceId: string; readonly evidenceId: string },
  record: CommitOperationRecord,
  options: { readonly replayed: boolean },
): CommitUnchangedResult {
  return Object.freeze({
    status: "unchanged",
    changed: false,
    operationId: input.operationId,
    workspaceId: input.workspaceId,
    evidenceId: input.evidenceId,
    branchRef: record.branchRef,
    baseSha: record.baseSha,
    headSha: record.parentSha,
    treeSha: record.treeSha!,
    postCommitVerified: true,
    replayed: options.replayed,
    record,
  });
}

async function completeOutcome(
  store: Store,
  input: CompleteCommitInput,
): Promise<{ readonly record?: CommitOperationRecord; readonly error?: unknown }> {
  try {
    const applied = store.applyOnce("commit-result", input.operationId, {
      operationId: input.operationId,
      status: input.status,
      commitSha: input.commitSha ?? null,
      treeSha: input.treeSha ?? null,
      reason: input.reason ?? null,
    }, (ctx) => ctx.completeCommit(input));
    return { record: applied.result };
  } catch (error) {
    return { error };
  }
}

async function finishBlocked(
  store: Store,
  input: { readonly operationId: string; readonly workspaceId: string; readonly evidenceId: string },
  status: "blocked" | "uncertain",
  reason: string,
  extras: {
    readonly detail?: string;
    readonly replayed?: boolean;
    readonly branchRef?: string;
    readonly parentSha?: string;
    readonly commitSha?: string;
  } = {},
): Promise<CommitBlockedResult> {
  const completion = await completeOutcome(store, {
    operationId: input.operationId,
    status: status as CommitCompletionStatus,
    reason: `${reason}${extras.detail === undefined ? "" : `: ${extras.detail}`}`,
  });
  return blocked(input, status, reason, {
    ...extras,
    ...(completion.record === undefined ? {} : { record: completion.record }),
    ...(completion.error === undefined ? {} : { detail: extras.detail ?? "Outcome record failed" }),
  });
}

async function gitValue(
  cwd: string,
  args: readonly string[],
): Promise<string | undefined> {
  const result = await runGit({ cwd, args });
  if (result.exitCode !== 0) return undefined;
  return result.stdout.replace(/\r?\n+$/, "");
}

async function verifyCommitObject(
  cwd: string,
  branchRef: string,
  commitSha: string,
  parentSha: string,
  treeSha: string,
  expectedMessage: string,
): Promise<string | undefined> {
  const facts = await verifyCommitFacts(cwd, branchRef, commitSha, parentSha, treeSha);
  if (facts !== undefined) return facts;
  const message = await gitValue(cwd, ["show", "-s", "--format=%B", commitSha]);
  if (message === undefined || message !== expectedMessage) {
    return "Commit message identity does not match the operation";
  }
  return undefined;
}

function cleanSnapshot(snapshot: CandidateState["snapshot"]): boolean {
  return snapshot.uncaptured.length === 0 &&
    !snapshot.unsafeRestore &&
    snapshot.staged.length === 0 &&
    snapshot.unstaged.length === 0 &&
    snapshot.untracked.length === 0;
}

async function verifyCommitFacts(
  cwd: string,
  branchRef: string,
  commitSha: string,
  parentSha: string,
  treeSha: string,
): Promise<string | undefined> {
  const branch = await gitValue(cwd, ["rev-parse", "--verify", branchRef]);
  if (branch !== commitSha) return "Branch reference does not match the commit";
  const symbolic = await gitValue(cwd, ["symbolic-ref", "-q", "HEAD"]);
  if (symbolic !== branchRef) return "Worktree is not on its owned branch";
  const head = await gitValue(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (head !== commitSha) return "Worktree HEAD does not match the commit";
  const tree = await gitValue(cwd, ["rev-parse", "--verify", `${commitSha}^{tree}`]);
  if (tree !== treeSha) return "Committed tree does not match the verified candidate";
  const parents = await gitValue(cwd, ["rev-list", "--parents", "-n", "1", commitSha]);
  if (parents !== `${commitSha} ${parentSha}`) {
    return "Commit parent does not match the expected head";
  }
  return undefined;
}

async function verifyPostCommitContent(
  home: string,
  workspace: WorkspaceRecord,
  subjectDigest: string,
  headSha: string,
): Promise<string | undefined> {
  try {
    const state = await captureCandidateState(home, workspace);
    if (state.branchRef !== workspace.branchRef) {
      return "Post-commit branch does not match the owned reference";
    }
    if (state.headSha !== headSha) return "Post-commit head changed";
    if (state.subjectDigest !== subjectDigest) {
      return "Post-commit worktree content does not match the verified candidate";
    }
    if (!cleanSnapshot(state.snapshot)) {
      return "Post-commit worktree is not clean";
    }
    return undefined;
  } catch (error) {
    return error instanceof Error
      ? redactText(error.message)
      : "Failed to verify post-commit content";
  }
}

function loopGuardFailure(
  loop: NonNullable<ReturnType<Store["getLoop"]>>,
  evidence: EvidenceRecord,
  input: { readonly expectedRevision?: number; readonly expectedEpoch?: number },
): string | undefined {
  if (
    loop.contractRevision !== evidence.contractRevision ||
    loop.contentDigest !== evidence.contentDigest
  ) {
    return "CONTRACT_CHANGED";
  }
  if (loop.desired !== "running" || loop.observed !== "active") {
    return "LOOP_NOT_ACTIVE";
  }
  if (loop.epoch !== evidence.loopEpoch) {
    return "STALE_EPOCH";
  }
  if (loop.revision !== evidence.loopRevision) {
    return "STALE_REVISION";
  }
  if (input.expectedRevision !== undefined && loop.revision !== input.expectedRevision) {
    return "STALE_REVISION";
  }
  if (input.expectedEpoch !== undefined && loop.epoch !== input.expectedEpoch) {
    return "STALE_EPOCH";
  }
  return undefined;
}

/**
 * Journals and commits one verified candidate tree on the owned local branch.
 * The intent is durable before the branch effect. Compare-and-swap, exact tree
 * and parent inspection and crash reconciliation prevent clobbering or false
 * success. Verified unchanged trees skip empty commits. No push is performed.
 */
export async function commitVerifiedTree(
  store: Store,
  homeInput: string,
  rawInput: CommitVerifiedTreeInput,
): Promise<CommitVerifiedTreeResult> {
  const input = validateCommitInput(rawInput);
  const identity = {
    operationId: input.operationId,
    workspaceId: input.workspaceId,
    evidenceId: input.evidenceId,
  };
  let home: string;
  try {
    home = validateRuntimeHome(homeInput);
  } catch {
    return blocked(identity, "blocked", "INVALID_HOME", { replayed: false });
  }
  let payload: Record<string, unknown>;
  try {
    payload = {
      operationId: input.operationId,
      workspaceId: input.workspaceId,
      evidenceId: input.evidenceId,
      expectedRevision: input.expectedRevision ?? null,
      expectedEpoch: input.expectedEpoch ?? null,
      message: input.message,
    };
  } catch {
    return blocked(identity, "blocked", "INVALID_INPUT", { replayed: false });
  }
  const existingRow = store.getCommitOperation(input.operationId);
  if (existingRow !== undefined) {
    let applied;
    try {
      applied = store.applyOnce("commit", input.operationId, payload, (ctx) =>
        ctx.journalCommit({
          operationId: input.operationId,
          workspaceId: input.workspaceId,
          evidenceId: input.evidenceId,
          ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
          ...(input.expectedEpoch === undefined ? {} : { expectedEpoch: input.expectedEpoch }),
          message: input.message,
        }));
    } catch (error) {
      return blocked(identity, "blocked", "OPERATION_CONFLICT", {
        detail: error instanceof Error ? redactText(error.message) : undefined,
        replayed: false,
        record: existingRow,
      });
    }
    void applied;
    const fresh = store.getCommitOperation(input.operationId) ?? existingRow;
    if (fresh.status === "committed") {
      const workspace = store.getWorkspace(fresh.workspaceId);
      if (workspace === undefined) {
        return blocked(identity, "uncertain", "WORKSPACE_MISSING", {
          replayed: true,
          record: fresh,
        });
      }
      const message = fullCommitMessage(input.message, {
        operationId: fresh.operationId,
        evidenceId: fresh.evidenceId,
        subjectDigest: fresh.subjectDigest,
      });
      let failure: string | undefined;
      try {
        failure = await verifyCommitObject(
          workspace.worktreePath,
          fresh.branchRef,
          fresh.commitSha!,
          fresh.parentSha,
          fresh.treeSha!,
          message,
        );
      } catch (error) {
        failure = error instanceof Error ? redactText(error.message) : "Invalid commit";
      }
      if (failure !== undefined) {
        return blocked(identity, "uncertain", "COMMIT_RECORD_MISMATCH", {
          detail: failure,
          replayed: true,
          record: fresh,
        });
      }
      return successCommitted(identity, fresh, { replayed: true, reconciled: false });
    }
    if (fresh.status === "unchanged") {
      return successUnchanged(identity, fresh, { replayed: true });
    }
    if (fresh.status === "blocked" || fresh.status === "uncertain") {
      return blocked(identity, fresh.status, fresh.blockedReason ?? "COMMIT_BLOCKED", {
        replayed: true,
        record: fresh,
      });
    }
    return await reconcilePending(store, home, input, fresh, payload);
  }

  const workspace = store.getWorkspace(input.workspaceId);
  const evidence = store.getEvidence(input.evidenceId);
  if (workspace === undefined || evidence === undefined) {
    return blocked(identity, "blocked", "EVIDENCE_MISSING", { replayed: false });
  }
  if (workspace.status !== "ready") {
    return blocked(identity, "blocked", "WORKSPACE_NOT_READY", { replayed: false });
  }
  if (evidence.decision !== "passed") {
    return blocked(identity, "blocked", "EVIDENCE_NOT_PASSED", { replayed: false });
  }
  if (!evidence.current || !evidence.complete) {
    return blocked(identity, "blocked", "EVIDENCE_STALE", { replayed: false });
  }
  if (
    evidence.workspaceId !== workspace.workspaceId ||
    evidence.loopId !== workspace.loopId ||
    evidence.baseSha !== workspace.baseSha
  ) {
    return blocked(identity, "blocked", "EVIDENCE_MISMATCH", { replayed: false });
  }
  if (evidence.headSha !== workspace.baseSha) {
    return blocked(identity, "blocked", "BASE_HEAD_MISMATCH", { replayed: false });
  }
  const loop = store.getLoop(workspace.loopId);
  if (loop === undefined) {
    return blocked(identity, "blocked", "LOOP_MISSING", { replayed: false });
  }
  const guardFailure = loopGuardFailure(loop, evidence, input);
  if (guardFailure !== undefined) {
    return blocked(identity, "blocked", guardFailure, { replayed: false });
  }
  let journalRecord: CommitOperationRecord;
  try {
    journalRecord = store.applyOnce("commit", input.operationId, payload, (ctx) =>
      ctx.journalCommit({
        operationId: input.operationId,
        workspaceId: input.workspaceId,
        evidenceId: input.evidenceId,
        ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
        ...(input.expectedEpoch === undefined ? {} : { expectedEpoch: input.expectedEpoch }),
        message: input.message,
      })).result;
  } catch (error) {
    const code = isRecord(error) && typeof error.code === "string" ? error.code : undefined;
    return blocked(identity, "blocked", code === "CONFLICT" ? "OPERATION_CONFLICT" : "JOURNAL_REJECTED", {
      detail: error instanceof Error ? redactText(error.message) : undefined,
      replayed: false,
    });
  }
  const fresh = store.getCommitOperation(input.operationId) ?? journalRecord;
  if (fresh.status !== "pending") {
    if (fresh.status === "committed") {
      return successCommitted(identity, fresh, { replayed: false, reconciled: false });
    }
    if (fresh.status === "unchanged") {
      return successUnchanged(identity, fresh, { replayed: false });
    }
    return blocked(identity, fresh.status, fresh.blockedReason ?? "COMMIT_BLOCKED", {
      replayed: false,
      record: fresh,
    });
  }
  return await reconcilePending(store, home, input, fresh, payload);
}

async function reconcilePending(
  store: Store,
  home: string,
  input: {
    readonly operationId: string;
    readonly workspaceId: string;
    readonly evidenceId: string;
    readonly expectedRevision?: number;
    readonly expectedEpoch?: number;
    readonly message: string;
  },
  row: CommitOperationRecord,
  _payload: Record<string, unknown>,
): Promise<CommitVerifiedTreeResult> {
  const identity = {
    operationId: input.operationId,
    workspaceId: input.workspaceId,
    evidenceId: input.evidenceId,
  };
  const workspace = store.getWorkspace(input.workspaceId);
  const evidence = store.getEvidence(input.evidenceId);
  if (workspace === undefined || evidence === undefined) {
    return await finishBlocked(store, identity, "uncertain", "WORKSPACE_OR_EVIDENCE_MISSING", {
      replayed: false,
    });
  }
  let candidate;
  try {
    candidate = await captureCandidateState(home, workspace);
  } catch (error) {
    const message = error instanceof Error ? redactText(error.message) : "Invalid workspace";
    return await finishBlocked(store, identity, "uncertain", "WORKSPACE_UNREADABLE", {
      detail: message,
      replayed: false,
      branchRef: row.branchRef,
      parentSha: row.parentSha,
    });
  }
  const message = fullCommitMessage(input.message, {
    operationId: row.operationId,
    evidenceId: row.evidenceId,
    subjectDigest: row.subjectDigest,
  });

  // The journaled parent must be the authorized base. A row journaled on any
  // other head (for example a worker-created commit) is never reconciled
  // into a daemon commit or relabeled unchanged.
  if (row.parentSha !== workspace.baseSha) {
    return await finishBlocked(store, identity, "uncertain", "REF_DIVERGED", {
      detail: "Journal parent is not the authorized base commit",
      replayed: false,
      branchRef: row.branchRef,
      parentSha: row.parentSha,
      ...(candidate.headSha === row.parentSha ? {} : { commitSha: candidate.headSha }),
    });
  }

  if (candidate.headSha !== row.parentSha) {
    let matches = false;
    let postFailure: string | undefined;
    try {
      const failure = await verifyCommitObject(
        workspace.worktreePath,
        row.branchRef,
        candidate.headSha,
        row.parentSha,
        row.subjectDigest,
        message,
      );
      matches = failure === undefined && candidate.subjectDigest === row.subjectDigest;
      if (matches) {
        await runGitChecked({ cwd: workspace.worktreePath, args: ["read-tree", "HEAD"] });
        postFailure = await verifyPostCommitContent(
          home,
          workspace,
          row.subjectDigest,
          candidate.headSha,
        );
        if (postFailure !== undefined) matches = false;
      }
    } catch (error) {
      matches = false;
      postFailure = error instanceof Error ? redactText(error.message) : undefined;
    }
    if (matches) {
      const completion = await completeOutcome(store, {
        operationId: row.operationId,
        status: "committed",
        commitSha: candidate.headSha,
        treeSha: row.subjectDigest,
      });
      if (completion.record === undefined) {
        return blocked(identity, "uncertain", "COMMIT_RECORD_FAILED", {
          detail: completion.error instanceof Error ? redactText(completion.error.message) : undefined,
          replayed: false,
          branchRef: row.branchRef,
          parentSha: row.parentSha,
          commitSha: candidate.headSha,
        });
      }
      return successCommitted(identity, completion.record, { replayed: false, reconciled: true });
    }
    if (postFailure !== undefined) {
      return await finishBlocked(store, identity, "uncertain", "COMMIT_VERIFICATION_FAILED", {
        detail: postFailure,
        replayed: false,
        branchRef: row.branchRef,
        parentSha: row.parentSha,
        commitSha: candidate.headSha,
      });
    }
    return await finishBlocked(store, identity, "uncertain", "REF_DIVERGED", {
      detail: "Owned branch head changed without a provable verified commit",
      replayed: false,
      branchRef: row.branchRef,
      parentSha: row.parentSha,
    });
  }

  const loop = store.getLoop(workspace.loopId);
  if (loop === undefined) {
    return await finishBlocked(store, identity, "blocked", "LOOP_MISSING", { replayed: false });
  }
  const guardFailure = loopGuardFailure(loop, evidence, input);
  if (guardFailure !== undefined) {
    return await finishBlocked(store, identity, "blocked", guardFailure, { replayed: false });
  }
  if (workspace.status !== "ready") {
    return await finishBlocked(store, identity, "blocked", "WORKSPACE_NOT_READY", {
      replayed: false,
    });
  }
  if (
    candidate.subjectDigest !== evidence.subjectDigest ||
    candidate.snapshotDigest !== evidence.snapshotDigest ||
    candidate.headSha !== evidence.headSha
  ) {
    return await finishBlocked(store, identity, "blocked", "CANDIDATE_CHANGED", {
      replayed: false,
      branchRef: row.branchRef,
      parentSha: row.parentSha,
    });
  }

  let headTree: string | undefined;
  try {
    headTree = await gitValue(workspace.worktreePath, ["rev-parse", "--verify", "HEAD^{tree}"]);
  } catch {
    headTree = undefined;
  }
  if (headTree === row.subjectDigest) {
    if (!cleanSnapshot(candidate.snapshot)) {
      return await finishBlocked(store, identity, "blocked", "CANDIDATE_NOT_CLEAN", {
        detail: "Unchanged candidate worktree is not clean",
        replayed: false,
        branchRef: row.branchRef,
        parentSha: row.parentSha,
      });
    }
    const completion = await completeOutcome(store, {
      operationId: row.operationId,
      status: "unchanged",
      treeSha: row.subjectDigest,
    });
    if (completion.record === undefined) {
      return blocked(identity, "uncertain", "COMMIT_RECORD_FAILED", {
        detail: completion.error instanceof Error ? redactText(completion.error.message) : undefined,
        replayed: false,
        branchRef: row.branchRef,
        parentSha: row.parentSha,
      });
    }
    return successUnchanged(identity, completion.record, { replayed: false });
  }

  let commitSha: string;
  try {
    const paragraphs = [
      input.message,
      `Looper-Operation: ${row.operationId} | Looper-Evidence: ${row.evidenceId} | Looper-Tree: ${row.subjectDigest}`,
    ];
    const created = await runGitChecked({
      cwd: workspace.worktreePath,
      args: [
        ...COMMIT_IDENTITY_ARGS,
        "commit-tree",
        row.subjectDigest,
        "-p",
        row.parentSha,
        ...paragraphs.flatMap((paragraph) => ["-m", paragraph]),
      ],
    });
    commitSha = created.stdout.trim();
    if (!OBJECT_ID.test(commitSha)) {
      throw new CommitError("GIT_FAILED", "Invalid created commit id");
    }
  } catch (error) {
    return await finishBlocked(store, identity, "blocked", "COMMIT_FAILED", {
      detail: error instanceof Error ? redactText(error.message) : undefined,
      replayed: false,
      branchRef: row.branchRef,
      parentSha: row.parentSha,
    });
  }

  let before;
  try {
    before = await captureCandidateState(home, workspace);
  } catch (error) {
    return await finishBlocked(store, identity, "uncertain", "CANDIDATE_UNREADABLE", {
      detail: error instanceof Error ? redactText(error.message) : undefined,
      replayed: false,
      branchRef: row.branchRef,
      parentSha: row.parentSha,
    });
  }
  if (
    before.subjectDigest !== row.subjectDigest ||
    before.snapshotDigest !== evidence.snapshotDigest ||
    before.headSha !== row.parentSha
  ) {
    return await finishBlocked(store, identity, "blocked", "CANDIDATE_CHANGED", {
      replayed: false,
      branchRef: row.branchRef,
      parentSha: row.parentSha,
    });
  }
  const freshLoop = store.getLoop(workspace.loopId);
  const freshGuard = freshLoop === undefined
    ? "LOOP_MISSING"
    : loopGuardFailure(freshLoop, evidence, input);
  if (freshGuard !== undefined) {
    return await finishBlocked(store, identity, "blocked", freshGuard, {
      replayed: false,
      branchRef: row.branchRef,
      parentSha: row.parentSha,
    });
  }
  const currentRef = await gitValue(workspace.worktreePath, [
    "rev-parse", "--verify", "--quiet", workspace.branchRef,
  ]);
  if (currentRef === undefined) {
    return await finishBlocked(store, identity, "uncertain", "REF_MISSING", {
      replayed: false,
      branchRef: row.branchRef,
      parentSha: row.parentSha,
    });
  }
  if (currentRef !== row.parentSha) {
    return await finishBlocked(store, identity, "uncertain", "REF_DIVERGED", {
      replayed: false,
      branchRef: row.branchRef,
      parentSha: row.parentSha,
    });
  }
  const update = await runGit({
    cwd: workspace.worktreePath,
    args: ["update-ref", workspace.branchRef, commitSha, row.parentSha],
  });
  if (update.exitCode !== 0) {
    const actualRef = await gitValue(workspace.worktreePath, [
      "rev-parse", "--verify", "--quiet", workspace.branchRef,
    ]);
    if (actualRef !== commitSha) {
      if (actualRef !== undefined && actualRef !== row.parentSha) {
        return await finishBlocked(store, identity, "uncertain", "REF_DIVERGED", {
          replayed: false,
          branchRef: row.branchRef,
          parentSha: row.parentSha,
        });
      }
      return await finishBlocked(store, identity, "blocked", "REF_UPDATE_FAILED", {
        detail: redactText(update.stderr.trim()),
        replayed: false,
        branchRef: row.branchRef,
        parentSha: row.parentSha,
      });
    }
  }
  let verificationFailure: string | undefined;
  try {
    verificationFailure = await verifyCommitObject(
      workspace.worktreePath,
      workspace.branchRef,
      commitSha,
      row.parentSha,
      row.subjectDigest,
      message,
    );
    if (verificationFailure === undefined) {
      await runGitChecked({ cwd: workspace.worktreePath, args: ["read-tree", "HEAD"] });
      verificationFailure = await verifyPostCommitContent(
        home,
        workspace,
        row.subjectDigest,
        commitSha,
      );
    }
  } catch (error) {
    verificationFailure = error instanceof Error ? redactText(error.message) : "Commit verification failed";
  }
  if (verificationFailure !== undefined) {
    return await finishBlocked(store, identity, "uncertain", "COMMIT_VERIFICATION_FAILED", {
      detail: verificationFailure,
      replayed: false,
      branchRef: row.branchRef,
      parentSha: row.parentSha,
      commitSha,
    });
  }
  const completion = await completeOutcome(store, {
    operationId: row.operationId,
    status: "committed",
    commitSha,
    treeSha: row.subjectDigest,
  });
  if (completion.record === undefined) {
    return blocked(identity, "uncertain", "COMMIT_RECORD_FAILED", {
      detail: completion.error instanceof Error ? redactText(completion.error.message) : undefined,
      replayed: false,
      branchRef: row.branchRef,
      parentSha: row.parentSha,
      commitSha,
    });
  }
  return successCommitted(identity, completion.record, { replayed: false, reconciled: false });
}

export interface RecheckVerifiedCommitInput {
  readonly operationId: string;
  readonly workspaceId: string;
  readonly evidenceId: string;
}

export interface RecheckVerifiedCommitSuccess {
  readonly ok: true;
  readonly exact: true;
  readonly status: "committed" | "unchanged";
  readonly changed: boolean;
  readonly operationId: string;
  readonly workspaceId: string;
  readonly evidenceId: string;
  readonly branchRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly treeSha: string;
  readonly commitSha?: string;
  readonly record: CommitOperationRecord;
}

export interface RecheckVerifiedCommitFailure {
  readonly ok: false;
  readonly exact: false;
  readonly reason: string;
  readonly detail?: string;
  readonly operationId?: string;
  readonly workspaceId?: string;
  readonly evidenceId?: string;
}

export type RecheckVerifiedCommitResult =
  | RecheckVerifiedCommitSuccess
  | RecheckVerifiedCommitFailure;

function recheckFailure(
  reason: string,
  detail?: string,
  input?: Partial<RecheckVerifiedCommitInput>,
): RecheckVerifiedCommitFailure {
  return Object.freeze({
    ok: false,
    exact: false,
    reason,
    ...(detail === undefined ? {} : { detail }),
    ...(input?.operationId === undefined ? {} : { operationId: input.operationId }),
    ...(input?.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
    ...(input?.evidenceId === undefined ? {} : { evidenceId: input.evidenceId }),
  });
}

/**
 * Read-only finalization recheck for a committed or unchanged verified result.
 * It verifies current loop epoch/revision/contract activity, owned branch HEAD,
 * exact commit tree/parent (or unchanged tree), clean worktree bytes and
 * evidence binding. P7 should call this immediately before promoting completion
 * and must never mark a goal complete without it.
 */
export async function recheckVerifiedCommit(
  store: Store,
  homeInput: string,
  rawInput: RecheckVerifiedCommitInput,
): Promise<RecheckVerifiedCommitResult> {
  if (!isRecord(rawInput)) return recheckFailure("INVALID_INPUT", "Invalid recheck input");
  for (const key of Object.keys(rawInput)) {
    if (!["operationId", "workspaceId", "evidenceId"].includes(key)) {
      return recheckFailure("INVALID_INPUT", "Invalid recheck input");
    }
  }
  const ids = { operationId: rawInput.operationId, workspaceId: rawInput.workspaceId, evidenceId: rawInput.evidenceId };
  for (const [label, value] of [
    ["operation id", rawInput.operationId],
    ["workspace id", rawInput.workspaceId],
    ["evidence id", rawInput.evidenceId],
  ] as const) {
    if (typeof value !== "string" || !IDENTIFIER.test(value)) {
      return recheckFailure("INVALID_INPUT", `Invalid ${label}`);
    }
  }
  let home: string;
  try {
    home = validateRuntimeHome(homeInput);
  } catch {
    return recheckFailure("INVALID_HOME", undefined, ids);
  }
  const record = store.getCommitOperation(rawInput.operationId);
  if (record === undefined) return recheckFailure("COMMIT_NOT_FOUND", undefined, ids);
  if (record.workspaceId !== rawInput.workspaceId || record.evidenceId !== rawInput.evidenceId) {
    return recheckFailure("OPERATION_MISMATCH", "Operation identity does not match", ids);
  }
  if (record.status !== "committed" && record.status !== "unchanged") {
    return recheckFailure("COMMIT_NOT_FINAL", record.status, ids);
  }
  const workspace = store.getWorkspace(rawInput.workspaceId);
  if (workspace === undefined) return recheckFailure("WORKSPACE_INVALID", "Workspace is missing", ids);
  if (workspace.status !== "ready") {
    return recheckFailure("WORKSPACE_NOT_READY", workspace.blockedReason ?? "Workspace is not ready", ids);
  }
  if (workspace.loopId !== record.loopId || workspace.branchRef !== record.branchRef) {
    return recheckFailure("WORKSPACE_MISMATCH", "Workspace does not match the operation", ids);
  }
  const evidence = store.getEvidence(rawInput.evidenceId);
  if (evidence === undefined) return recheckFailure("EVIDENCE_NOT_FOUND", undefined, ids);
  if (evidence.decision !== "passed" || !evidence.current || !evidence.complete) {
    return recheckFailure("EVIDENCE_NOT_PASSED", undefined, ids);
  }
  if (
    evidence.workspaceId !== workspace.workspaceId ||
    evidence.loopId !== workspace.loopId ||
    evidence.baseSha !== workspace.baseSha ||
    evidence.subjectDigest !== record.subjectDigest
  ) {
    return recheckFailure("EVIDENCE_MISMATCH", "Evidence does not match the committed operation", ids);
  }
  const loop = store.getLoop(workspace.loopId);
  if (loop === undefined) return recheckFailure("LOOP_MISSING", undefined, ids);
  const guard = loopGuardFailure(loop, evidence, {});
  if (guard !== undefined) return recheckFailure(guard, undefined, ids);
  let state: CandidateState;
  try {
    state = await captureCandidateState(home, workspace);
  } catch (error) {
    return recheckFailure(
      "CANDIDATE_UNREADABLE",
      error instanceof Error ? redactText(error.message) : undefined,
      ids,
    );
  }
  if (state.branchRef !== workspace.branchRef) {
    return recheckFailure("WORKSPACE_MISMATCH", "Worktree branch does not match", ids);
  }
  if (record.status === "committed") {
    if (record.parentSha !== record.baseSha) {
      return recheckFailure("COMMIT_VERIFY_FAILED", "Commit parent is not the authorized base", ids);
    }
    if (state.headSha !== record.commitSha) {
      return recheckFailure("HEAD_MISMATCH", "Worktree HEAD does not match the commit", ids);
    }
    if (state.subjectDigest !== record.subjectDigest) {
      return recheckFailure("CONTENT_MISMATCH", "Worktree content does not match the commit tree", ids);
    }
    if (!cleanSnapshot(state.snapshot)) {
      return recheckFailure("WORKTREE_NOT_CLEAN", "Worktree has post-commit changes", ids);
    }
    let commitFailure: string | undefined;
    try {
      commitFailure = await verifyCommitFacts(
        workspace.worktreePath,
        record.branchRef,
        record.commitSha!,
        record.parentSha,
        record.subjectDigest,
      );
    } catch (error) {
      commitFailure = error instanceof Error ? redactText(error.message) : "Commit check failed";
    }
    if (commitFailure !== undefined) {
      return recheckFailure("COMMIT_VERIFY_FAILED", commitFailure, ids);
    }
    return Object.freeze({
      ok: true,
      exact: true,
      status: "committed",
      changed: true,
      operationId: record.operationId,
      workspaceId: record.workspaceId,
      evidenceId: record.evidenceId,
      branchRef: record.branchRef,
      baseSha: record.baseSha,
      headSha: record.commitSha!,
      treeSha: record.subjectDigest,
      commitSha: record.commitSha!,
      record,
    });
  }
  if (record.parentSha !== record.baseSha) {
    return recheckFailure("HEAD_MISMATCH", "Unchanged parent is not the authorized base", ids);
  }
  if (state.headSha !== record.parentSha) {
    return recheckFailure("HEAD_MISMATCH", "Unchanged HEAD moved", ids);
  }
  if (state.subjectDigest !== record.subjectDigest) {
    return recheckFailure("CONTENT_MISMATCH", "Unchanged content changed", ids);
  }
  if (!cleanSnapshot(state.snapshot)) {
    return recheckFailure("WORKTREE_NOT_CLEAN", "Worktree has changes after unchanged verification", ids);
  }
  const headTree = await gitValue(workspace.worktreePath, ["rev-parse", "--verify", "HEAD^{tree}"]);
  if (headTree !== record.subjectDigest) {
    return recheckFailure("CONTENT_MISMATCH", "HEAD tree does not match the verified unchanged tree", ids);
  }
  return Object.freeze({
    ok: true,
    exact: true,
    status: "unchanged",
    changed: false,
    operationId: record.operationId,
    workspaceId: record.workspaceId,
    evidenceId: record.evidenceId,
    branchRef: record.branchRef,
    baseSha: record.baseSha,
    headSha: record.parentSha,
    treeSha: record.subjectDigest,
    record,
  });
}
