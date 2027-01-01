import { createHash } from "node:crypto";
import {
  lstatSync, mkdirSync, realpathSync, statSync,
} from "node:fs";
import { isAbsolute, join, parse, resolve } from "node:path";
import type { GoalPreviewFacts } from "../preview.js";
import { redactText } from "../redaction.js";
import { GitCommandError, runGit, runGitChecked } from "./command.js";
import type { Store } from "../storage/database.js";
import type { WorkspaceRecord } from "../storage/operations.js";

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_REPO_PATH = 1024;
const MAX_DIRTY_PATHS = 1024;

export type WorkspaceErrorReason =
  | "INVALID_INPUT"
  | "UNSAFE_PATH"
  | "NOT_REPOSITORY"
  | "NOT_REPOSITORY_ROOT"
  | "INVALID_ENCODING"
  | "PROJECT_MISMATCH"
  | "COMMIT_NOT_FOUND"
  | "WORKSPACE_NOT_FOUND"
  | "COLLISION"
  | "CONFLICT"
  | "AMBIGUOUS"
  | "BLOCKED"
  | "WORKTREE_FAILED"
  | "STATUS_FAILED"
  | "TOO_MANY_PATHS";

export class WorkspaceError extends Error {
  constructor(
    readonly reason: WorkspaceErrorReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "WorkspaceError";
  }
}

export interface RepositoryInfo {
  readonly projectId: string;
  readonly root: string;
  readonly commonDir: string;
}

export interface DirtyPaths {
  readonly staged: readonly string[];
  readonly unstaged: readonly string[];
  readonly untracked: readonly string[];
  readonly excluded: readonly string[];
}

export interface RepositoryFacts extends GoalPreviewFacts {
  readonly commonDir: string;
  readonly baseSha: string;
  readonly excludedDirtyPaths: readonly string[];
  readonly dirty: DirtyPaths;
}

export interface EnsureWorkspaceInput {
  readonly workspaceId: string;
  readonly loopId: string;
  readonly runId: string;
}

export interface OwnedPathInspection {
  readonly path: string;
  readonly state: "missing" | "file" | "dir" | "symlink" | "other";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assertSafeSegmentId(value: unknown, label: string): asserts value is string {
  if (
    typeof value !== "string" || value === "." || value === ".." ||
    !SAFE_SEGMENT.test(value)
  ) {
    throw new WorkspaceError("INVALID_INPUT", `Invalid ${label}`);
  }
}

export function validateRuntimeHome(home: unknown): string {
  if (
    typeof home !== "string" || home.length === 0 || home.length > 4096 ||
    !isAbsolute(home) || CONTROL.test(home)
  ) {
    throw new WorkspaceError("INVALID_INPUT", "Invalid runtime home");
  }
  let stats;
  try {
    stats = lstatSync(home);
  } catch {
    throw new WorkspaceError("INVALID_INPUT", "Invalid runtime home");
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new WorkspaceError("UNSAFE_PATH", "Runtime home must be a directory");
  }
  const canonical = realpathSync.native(home);
  if (canonical === parse(canonical).root) {
    throw new WorkspaceError("UNSAFE_PATH", "Unsafe runtime home");
  }
  return canonical;
}

/** Validates any existing prefix under root without following symlinks. */
export function checkOwnedDirectoryPath(
  root: string,
  segments: readonly string[],
): string {
  let current = root;
  for (const segment of segments) {
    assertSafeSegmentId(segment, "path segment");
    const next = join(current, segment);
    const stats = lstatSync(next, { throwIfNoEntry: false });
    if (stats === undefined) return next;
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new WorkspaceError("UNSAFE_PATH", "Unsafe owned path");
    }
    current = next;
  }
  return current;
}

/** Creates a directory path under root, refusing symlink components. */
export function ensureOwnedDirectory(
  root: string,
  segments: readonly string[],
): string {
  let current = root;
  for (const segment of segments) {
    assertSafeSegmentId(segment, "path segment");
    const next = join(current, segment);
    let stats = lstatSync(next, { throwIfNoEntry: false });
    if (stats === undefined) {
      try {
        mkdirSync(next, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      stats = lstatSync(next);
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new WorkspaceError("UNSAFE_PATH", "Unsafe owned path");
    }
    current = next;
  }
  return current;
}

export function inspectOwnedPath(
  root: string,
  segments: readonly string[],
): OwnedPathInspection {
  if (segments.length === 0) {
    return { path: root, state: lstatSync(root).isDirectory() ? "dir" : "other" };
  }
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    assertSafeSegmentId(segment, "path segment");
    const next = join(current, segment);
    const stats = lstatSync(next, { throwIfNoEntry: false });
    if (stats === undefined) {
      return {
        path: join(current, ...segments.slice(index)),
        state: "missing",
      };
    }
    if (stats.isSymbolicLink()) {
      if (index === segments.length - 1) return { path: next, state: "symlink" };
      throw new WorkspaceError("UNSAFE_PATH", "Unsafe owned path");
    }
    if (index < segments.length - 1) {
      if (!stats.isDirectory()) {
        throw new WorkspaceError("UNSAFE_PATH", "Unsafe owned path");
      }
      current = next;
      continue;
    }
    return {
      path: next,
      state: stats.isDirectory()
        ? "dir"
        : stats.isFile()
          ? "file"
          : "other",
    };
  }
  return { path: current, state: "other" };
}

function validateRepositoryPathInput(value: unknown): string {
  if (
    typeof value !== "string" || value.length < 2 || value.length > 4096 ||
    !isAbsolute(value) || CONTROL.test(value)
  ) {
    throw new WorkspaceError("INVALID_INPUT", "Invalid repository path");
  }
  const stats = lstatSync(value, { throwIfNoEntry: false });
  if (stats === undefined) {
    throw new WorkspaceError("NOT_REPOSITORY", "Repository path does not exist");
  }
  if (stats.isSymbolicLink()) {
    throw new WorkspaceError("UNSAFE_PATH", "Repository path must not be a symlink");
  }
  if (!stats.isDirectory()) {
    throw new WorkspaceError("NOT_REPOSITORY", "Repository path is not a directory");
  }
  const canonical = realpathSync.native(value);
  if (canonical === parse(canonical).root) {
    throw new WorkspaceError("UNSAFE_PATH", "Unsafe repository root");
  }
  return canonical;
}

function singleLine(value: string, label: string): string {
  const trimmed = value.replace(/\r?\n$/, "");
  if (trimmed.length === 0 || trimmed.includes("\n") || trimmed.includes("\r") ||
      CONTROL.test(trimmed)) {
    throw new WorkspaceError("NOT_REPOSITORY", `Invalid Git ${label}`);
  }
  return trimmed;
}

/** Validates a real Git worktree root and derives stable project identity. */
export async function resolveRepository(rootInput: string): Promise<RepositoryInfo> {
  const root = validateRepositoryPathInput(rootInput);
  const inside = await runGit({ cwd: root, args: ["rev-parse", "--is-inside-work-tree"] });
  if (inside.exitCode !== 0) {
    throw new WorkspaceError("NOT_REPOSITORY", "Path is not a Git repository");
  }
  if (inside.stdout.trim() !== "true") {
    throw new WorkspaceError("NOT_REPOSITORY", "Path is not inside a Git worktree");
  }
  const bare = await runGit({ cwd: root, args: ["rev-parse", "--is-bare-repository"] });
  if (bare.exitCode !== 0 || bare.stdout.trim() !== "false") {
    throw new WorkspaceError("NOT_REPOSITORY", "Bare Git repositories are unsupported");
  }
  const toplevel = await runGitChecked({ cwd: root, args: ["rev-parse", "--show-toplevel"] });
  const topPath = singleLine(toplevel.stdout, "toplevel");
  let topCanonical: string;
  try {
    topCanonical = realpathSync.native(isAbsolute(topPath) ? topPath : resolve(root, topPath));
  } catch {
    throw new WorkspaceError("NOT_REPOSITORY", "Git worktree root is unreadable");
  }
  if (topCanonical !== root) {
    throw new WorkspaceError("NOT_REPOSITORY_ROOT", "Path is not the repository root");
  }
  const common = await runGitChecked({ cwd: root, args: ["rev-parse", "--git-common-dir"] });
  const commonValue = singleLine(common.stdout, "common directory");
  const commonCandidate = isAbsolute(commonValue) ? commonValue : resolve(root, commonValue);
  const commonStats = lstatSync(commonCandidate, { throwIfNoEntry: false });
  if (commonStats === undefined || commonStats.isSymbolicLink() || !commonStats.isDirectory()) {
    throw new WorkspaceError("NOT_REPOSITORY", "Git common directory is invalid");
  }
  const commonDir = realpathSync.native(commonCandidate);
  if (commonDir === parse(commonDir).root) {
    throw new WorkspaceError("UNSAFE_PATH", "Unsafe Git common directory");
  }
  const projectId = `proj-${createHash("sha256")
    .update(`looper-git-common-v1\0${commonDir}`, "utf8")
    .digest("hex")}`;
  return { projectId, root, commonDir };
}

/** Resolves and validates an existing commit object. */
export async function resolveCommit(rootInput: string, ref: string): Promise<string> {
  const root = validateRepositoryPathInput(rootInput);
  if (
    typeof ref !== "string" || ref.length < 1 || ref.length > 256 ||
    CONTROL.test(ref) || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref)
  ) {
    throw new WorkspaceError("INVALID_INPUT", "Invalid commit reference");
  }
  const result = await runGit({
    cwd: root,
    args: ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
  });
  if (result.exitCode !== 0) {
    throw new WorkspaceError("COMMIT_NOT_FOUND", "Selected commit was not found");
  }
  const value = result.stdout.trim();
  if (!OBJECT_ID.test(value)) {
    throw new WorkspaceError("NOT_REPOSITORY", "Invalid commit object id");
  }
  return value;
}

function validateRepoRelativePath(value: string): string {
  if (
    value.length === 0 || value.length > MAX_REPO_PATH || CONTROL.test(value) ||
    value.includes("\\") || value.startsWith("/") || /^[A-Za-z]:/.test(value) ||
    value.endsWith("/")
  ) {
    throw new WorkspaceError("UNSAFE_PATH", "Unsupported dirty path");
  }
  for (const segment of value.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new WorkspaceError("UNSAFE_PATH", "Unsupported dirty path");
    }
  }
  return value;
}

function sortedUnique(values: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(values)].sort());
}

async function collectDirtyAt(root: string): Promise<DirtyPaths> {
  let result;
  try {
    result = await runGit({
      cwd: root,
      args: ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"],
      redactOutput: false,
    });
  } catch (error) {
    if (error instanceof GitCommandError && error.code === "INVALID_UTF8") {
      throw new WorkspaceError(
        "INVALID_ENCODING",
        "Git status pathname output is not valid UTF-8",
      );
    }
    throw error;
  }
  if (result.exitCode !== 0) {
    throw new WorkspaceError("STATUS_FAILED", "Git status failed");
  }
  const tokens = result.stdout.split("\0");
  if (tokens.length > 0 && tokens[tokens.length - 1] === "") tokens.pop();
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.length < 4 || token[2] !== " ") {
      throw new WorkspaceError("STATUS_FAILED", "Unexpected Git status output");
    }
    const code = token.slice(0, 2);
    const path = validateRepoRelativePath(token.slice(3));
    if (!/^[ MADRCU?!]{2}$/.test(code)) {
      throw new WorkspaceError("STATUS_FAILED", "Unexpected Git status code");
    }
    if (code === "??") {
      untracked.push(path);
      continue;
    }
    if (code === "!!") continue;
    const x = code[0]!;
    const y = code[1]!;
    if (x !== " ") staged.push(path);
    if (y !== " ") unstaged.push(path);
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const original = tokens[index + 1];
      if (original === undefined) {
        throw new WorkspaceError("STATUS_FAILED", "Incomplete Git rename entry");
      }
      index += 1;
      const originalPath = validateRepoRelativePath(original);
      if (x !== " ") staged.push(originalPath);
      if (y !== " ") unstaged.push(originalPath);
    }
  }
  const excluded = sortedUnique([...staged, ...unstaged, ...untracked]);
  if (excluded.length > MAX_DIRTY_PATHS) {
    throw new WorkspaceError("TOO_MANY_PATHS", "Too many dirty paths for preview");
  }
  return {
    staged: sortedUnique(staged),
    unstaged: sortedUnique(unstaged),
    untracked: sortedUnique(untracked),
    excluded,
  };
}

export async function collectDirtyPaths(rootInput: string): Promise<DirtyPaths> {
  const repo = await resolveRepository(rootInput);
  return collectDirtyAt(repo.root);
}

/** Reads preview facts: stable project identity, base commit and dirty exclusions. */
export async function readWorkspaceFacts(
  rootInput: string,
  options: { readonly ref?: string } = {},
): Promise<RepositoryFacts> {
  if (!isRecord(options) || Object.keys(options).some((key) => key !== "ref")) {
    throw new WorkspaceError("INVALID_INPUT", "Invalid workspace facts options");
  }
  const repo = await resolveRepository(rootInput);
  const baseSha = await resolveCommit(repo.root, options.ref ?? "HEAD");
  const dirty = await collectDirtyAt(repo.root);
  return {
    project: { projectId: repo.projectId, root: repo.root },
    baseSha,
    excludedDirtyPaths: dirty.excluded,
    dirty,
    commonDir: repo.commonDir,
  };
}

async function branchExists(root: string, branchRef: string): Promise<boolean> {
  const result = await runGit({
    cwd: root,
    args: ["show-ref", "--verify", "--quiet", branchRef],
  });
  if (result.exitCode === 0) return true;
  if (result.exitCode === 1) return false;
  throw new WorkspaceError("WORKTREE_FAILED", "Failed to inspect Git references");
}

async function readWorktreeListing(
  root: string,
): Promise<Array<{ path: string; head: string; branch: string | null }>> {
  const result = await runGitChecked({
    cwd: root,
    args: ["worktree", "list", "--porcelain"],
  });
  const entries: Array<{ path: string; head: string; branch: string | null }> = [];
  let current: { path?: string; head?: string; branch?: string | null } = {};
  const flush = (): void => {
    if (current.path === undefined) return;
    entries.push({
      path: current.path,
      head: current.head ?? "",
      branch: current.branch ?? null,
    });
    current = {};
  };
  for (const line of result.stdout.split("\n")) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) current.path = line.slice("worktree ".length);
    else if (line.startsWith("HEAD ")) current.head = line.slice("HEAD ".length);
    else if (line.startsWith("branch ")) current.branch = line.slice("branch ".length);
    else if (line === "detached") current.branch = null;
  }
  flush();
  return entries;
}

async function verifyWorktree(
  record: WorkspaceRecord,
  options: { readonly requireBaseHead: boolean; readonly requireClean: boolean },
): Promise<string | undefined> {
  let repo: RepositoryInfo;
  try {
    repo = await resolveRepository(record.worktreePath);
  } catch (error) {
    return error instanceof Error ? redactText(error.message) : "Unreadable worktree";
  }
  if (repo.root !== record.worktreePath) return "Worktree path resolves elsewhere";
  if (repo.projectId !== record.projectId || repo.commonDir !== record.commonDir) {
    return "Worktree belongs to a different repository";
  }
  let head: string;
  try {
    head = await resolveCommit(record.worktreePath, "HEAD");
  } catch {
    return "Worktree HEAD is unreadable";
  }
  if (options.requireBaseHead && head !== record.baseSha) {
    return "Worktree HEAD does not match the selected base";
  }
  const symbolic = await runGit({
    cwd: record.worktreePath,
    args: ["symbolic-ref", "-q", "HEAD"],
  });
  if (symbolic.exitCode !== 0 || symbolic.stdout.trim() !== record.branchRef) {
    return "Worktree branch does not match its owned reference";
  }
  if (options.requireClean) {
    try {
      const dirty = await collectDirtyAt(record.worktreePath);
      if (dirty.excluded.length > 0) return "Worktree is not clean at creation";
    } catch {
      return "Worktree status is unreadable";
    }
  }
  let listing: Array<{ path: string; head: string; branch: string | null }>;
  try {
    listing = await readWorktreeListing(repo.root);
  } catch {
    return "Worktree registration is unreadable";
  }
  const canonicalWorktree = realpathSync.native(record.worktreePath);
  let matches = 0;
  for (const entry of listing) {
    let entryPath: string;
    try {
      entryPath = realpathSync.native(entry.path);
    } catch {
      entryPath = entry.path;
    }
    if (entry.branch === record.branchRef) {
      matches += 1;
      if (entryPath !== canonicalWorktree) return "Owned branch is checked out elsewhere";
      if (options.requireBaseHead && entry.head !== record.baseSha) {
        return "Worktree registration does not match the base commit";
      }
    }
  }
  if (matches !== 1) return "Owned worktree is not registered";
  return undefined;
}

function workspaceErrorFromGit(error: unknown, fallback: WorkspaceErrorReason): WorkspaceError {
  if (error instanceof WorkspaceError) return error;
  if (error instanceof GitCommandError) {
    return new WorkspaceError(
      fallback,
      redactText(error.message),
      { cause: error },
    );
  }
  return new WorkspaceError(fallback, "Git worktree operation failed", { cause: error });
}

async function blockWorkspace(
  store: Store,
  record: WorkspaceRecord,
  reason: string,
): Promise<void> {
  const cleaned = redactText(reason).replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  const bounded = (cleaned.length === 0 ? "Workspace setup blocked" : cleaned).slice(0, 1024);
  try {
    store.applyOnce("workspace", `blocked:${record.workspaceId}`, {
      workspaceId: record.workspaceId,
      reason: bounded,
    }, (ctx) => ctx.markWorkspaceBlocked({
      workspaceId: record.workspaceId,
      reason: bounded,
    }));
  } catch {
    // The workspace remains pending/blocked; callers still receive the block.
  }
}

async function completeWorkspace(
  store: Store,
  record: WorkspaceRecord,
): Promise<WorkspaceRecord> {
  return store.applyOnce("workspace", `ready:${record.workspaceId}`, {
    workspaceId: record.workspaceId,
  }, (ctx) => ctx.markWorkspaceReady({ workspaceId: record.workspaceId })).result;
}

async function reconcilePending(
  store: Store,
  home: string,
  record: WorkspaceRecord,
  repo: RepositoryInfo,
): Promise<WorkspaceRecord> {
  const inspection = inspectOwnedPath(home, [
    "runs", record.loopId, "worktrees", record.workspaceId,
  ]);
  let hasBranch: boolean;
  try {
    hasBranch = await branchExists(repo.root, record.branchRef);
  } catch (error) {
    const wrapped = workspaceErrorFromGit(error, "WORKTREE_FAILED");
    await blockWorkspace(store, record, wrapped.message);
    throw wrapped;
  }
  if (inspection.path !== record.worktreePath) {
    await blockWorkspace(store, record, "Journaled worktree path mismatch");
    throw new WorkspaceError("AMBIGUOUS", "Journaled worktree path mismatch");
  }
  const pathExists = inspection.state !== "missing";
  if (!pathExists && !hasBranch) {
    try {
      ensureOwnedDirectory(home, ["runs", record.loopId, "worktrees"]);
      const branchShort = record.branchRef.slice("refs/heads/".length);
      await runGitChecked({
        cwd: repo.root,
        args: ["worktree", "add", "-b", branchShort, record.worktreePath, record.baseSha],
      });
    } catch (error) {
      const wrapped = workspaceErrorFromGit(error, "WORKTREE_FAILED");
      const failure = await verifyWorktree(record, { requireBaseHead: true, requireClean: true });
      if (failure === undefined) {
        return completeWorkspace(store, record);
      }
      await blockWorkspace(store, record, wrapped.message);
      throw wrapped;
    }
    const failure = await verifyWorktree(record, { requireBaseHead: true, requireClean: true });
    if (failure !== undefined) {
      await blockWorkspace(store, record, failure);
      throw new WorkspaceError("AMBIGUOUS", failure);
    }
    return completeWorkspace(store, record);
  }
  if (pathExists && hasBranch) {
    if (inspection.state !== "dir") {
      await blockWorkspace(store, record, "Owned worktree path is not a directory");
      throw new WorkspaceError("AMBIGUOUS", "Owned worktree path is not a directory");
    }
    const failure = await verifyWorktree(record, { requireBaseHead: true, requireClean: true });
    if (failure === undefined) return completeWorkspace(store, record);
    await blockWorkspace(store, record, failure);
    throw new WorkspaceError("AMBIGUOUS", failure);
  }
  const reason = pathExists
    ? "Interrupted setup left an unowned worktree path without its branch"
    : "Interrupted setup left an owned branch without its worktree";
  await blockWorkspace(store, record, reason);
  throw new WorkspaceError("AMBIGUOUS", reason);
}

async function ensureReady(
  store: Store,
  record: WorkspaceRecord,
): Promise<WorkspaceRecord> {
  const failure = await verifyWorktree(record, { requireBaseHead: false, requireClean: false });
  if (failure === undefined) return record;
  await blockWorkspace(store, record, failure);
  throw new WorkspaceError("BLOCKED", failure);
}

/**
 * Journals pending setup, creates one collision-checked owned worktree from the
 * selected committed base, and reconciles interrupted setup without deletion.
 */
export async function ensureWorkspace(
  store: Store,
  homeInput: string,
  input: EnsureWorkspaceInput,
): Promise<WorkspaceRecord> {
  if (
    !isRecord(input) ||
    Object.keys(input).some((key) => !["workspaceId", "loopId", "runId"].includes(key))
  ) {
    throw new WorkspaceError("INVALID_INPUT", "Invalid workspace input");
  }
  assertSafeSegmentId(input.workspaceId, "workspace id");
  assertSafeSegmentId(input.loopId, "loop id");
  if (typeof input.runId !== "string" || input.runId.length < 1 || input.runId.length > 128 ||
      CONTROL.test(input.runId) || input.runId === "." || input.runId === "..") {
    throw new WorkspaceError("INVALID_INPUT", "Invalid run id");
  }
  const home = validateRuntimeHome(homeInput);
  checkOwnedDirectoryPath(home, ["runs", input.loopId, "worktrees"]);
  const loop = store.getLoop(input.loopId);
  if (loop === undefined) throw new WorkspaceError("WORKSPACE_NOT_FOUND", "Loop was not found");
  const run = store.getRun(input.runId);
  if (run === undefined || run.loopId !== input.loopId) {
    throw new WorkspaceError("WORKSPACE_NOT_FOUND", "Run was not found for the loop");
  }
  const repo = await resolveRepository(loop.projectRoot);
  if (repo.root !== loop.projectRoot || repo.projectId !== loop.projectId) {
    throw new WorkspaceError("PROJECT_MISMATCH", "Project identity does not match the repository");
  }
  const baseSha = await resolveCommit(repo.root, run.baseSha);
  if (baseSha !== run.baseSha) {
    throw new WorkspaceError("COMMIT_NOT_FOUND", "Run base commit is invalid");
  }
  const branchRef = `refs/heads/looper/${input.workspaceId}`;
  const worktreePath = join(home, "runs", input.loopId, "worktrees", input.workspaceId);
  const expected: WorkspaceRecord = {
    workspaceId: input.workspaceId,
    loopId: input.loopId,
    runId: input.runId,
    projectId: repo.projectId,
    projectRoot: repo.root,
    commonDir: repo.commonDir,
    baseSha,
    branchRef,
    worktreePath,
    status: "pending",
    createdAt: "",
    updatedAt: "",
  };
  let record = store.getWorkspace(input.workspaceId);
  if (record === undefined) {
    const inspection = inspectOwnedPath(home, [
      "runs", input.loopId, "worktrees", input.workspaceId,
    ]);
    if (inspection.state !== "missing") {
      throw new WorkspaceError("COLLISION", "Worktree path already exists");
    }
    if (await branchExists(repo.root, branchRef)) {
      throw new WorkspaceError("COLLISION", "Owned branch reference already exists");
    }
    const payload = {
      workspaceId: expected.workspaceId,
      loopId: expected.loopId,
      runId: expected.runId,
      projectId: expected.projectId,
      projectRoot: expected.projectRoot,
      commonDir: expected.commonDir,
      baseSha: expected.baseSha,
      branchRef: expected.branchRef,
      worktreePath: expected.worktreePath,
    };
    record = store.applyOnce(
      "workspace",
      `begin:${expected.workspaceId}`,
      payload,
      (ctx) => ctx.beginWorkspaceSetup(payload),
    ).result;
  } else if (
    record.loopId !== expected.loopId || record.runId !== expected.runId ||
    record.projectId !== expected.projectId || record.projectRoot !== expected.projectRoot ||
    record.commonDir !== expected.commonDir || record.baseSha !== expected.baseSha ||
    record.branchRef !== expected.branchRef || record.worktreePath !== expected.worktreePath
  ) {
    throw new WorkspaceError("CONFLICT", "Workspace identity does not match the requested run");
  }
  if (record.status === "blocked") {
    throw new WorkspaceError("BLOCKED", record.blockedReason ?? "Workspace is blocked");
  }
  if (record.status === "ready") return ensureReady(store, record);
  return reconcilePending(store, home, record, repo);
}

export async function reconcileWorkspace(
  store: Store,
  home: string,
  workspaceId: string,
): Promise<WorkspaceRecord> {
  assertSafeSegmentId(workspaceId, "workspace id");
  const record = store.getWorkspace(workspaceId);
  if (record === undefined) {
    throw new WorkspaceError("WORKSPACE_NOT_FOUND", "Workspace was not found");
  }
  return ensureWorkspace(store, home, {
    workspaceId: record.workspaceId,
    loopId: record.loopId,
    runId: record.runId,
  });
}
