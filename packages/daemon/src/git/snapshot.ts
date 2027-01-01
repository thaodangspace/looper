import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync,
} from "node:fs";
import { isAbsolute, join, parse, resolve } from "node:path";
import { redactText } from "../redaction.js";
import {
  DEFAULT_GIT_TIMEOUT_MS, GitCommandError, MAX_GIT_CAPTURE_BYTES, runGit, runGitChecked,
  type GitResult, type RunGitOptions,
} from "./command.js";
import { resolveRepository } from "./workspace.js";

export const DEFAULT_MAX_SNAPSHOT_FILE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_SNAPSHOT_TOTAL_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_SNAPSHOT_FILES = 2048;
export const MAX_SNAPSHOT_STATUS_PATHS = 4096;

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const MAX_PATH = 1024;

export type SnapshotErrorReason =
  | "INVALID_INPUT"
  | "UNSAFE_PATH"
  | "WORKTREE_INVALID"
  | "GIT_FAILED"
  | "INVALID_ENCODING"
  | "STATUS_FAILED"
  | "TOO_MANY_PATHS"
  | "READ_FAILED";

export class SnapshotError extends Error {
  constructor(
    readonly reason: SnapshotErrorReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "SnapshotError";
  }
}

export interface SnapshotBlobRef {
  readonly ref: string;
  readonly digest: string;
  readonly bytes: number;
}

export type SnapshotContentWriter = (bytes: Buffer) => SnapshotBlobRef;

export interface SnapshotIndex {
  readonly captured: boolean;
  readonly ref?: string;
  readonly digest?: string;
  readonly bytes?: number;
  readonly reason?: string;
}

export interface SnapshotStagedContent {
  readonly state: "captured" | "deleted" | "uncaptured";
  readonly ref?: string;
  readonly digest?: string;
  readonly bytes?: number;
  readonly mode?: number;
  readonly reason?: string;
}

export interface SnapshotFileEntry {
  readonly path: string;
  readonly staged: boolean;
  readonly unstaged: boolean;
  readonly untracked: boolean;
  readonly state: "captured" | "deleted" | "uncaptured";
  readonly ref?: string;
  readonly digest?: string;
  readonly bytes?: number;
  readonly mode?: number;
  readonly reason?: string;
  readonly stagedContent?: SnapshotStagedContent;
}

export interface SnapshotUncaptured {
  readonly path: string;
  readonly reason: string;
}

export interface WorkspaceSnapshot {
  readonly projectId: string;
  readonly commonDir: string;
  readonly headSha: string;
  readonly branchRef: string | null;
  readonly index: SnapshotIndex;
  readonly staged: readonly string[];
  readonly unstaged: readonly string[];
  readonly untracked: readonly string[];
  readonly files: readonly SnapshotFileEntry[];
  readonly uncaptured: readonly SnapshotUncaptured[];
  readonly unsafeRestore: boolean;
}

export interface CaptureSnapshotOptions {
  readonly writeBlob: SnapshotContentWriter;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxFiles?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedOption(value: unknown, fallback: number, max: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new SnapshotError("INVALID_INPUT", `Invalid ${label}`);
  }
  return value;
}

function validateWorktreePath(value: unknown): string {
  if (
    typeof value !== "string" || value.length < 2 || value.length > 4096 ||
    !isAbsolute(value) || CONTROL.test(value)
  ) {
    throw new SnapshotError("INVALID_INPUT", "Invalid worktree path");
  }
  const stats = lstatSync(value, { throwIfNoEntry: false });
  if (stats === undefined) {
    throw new SnapshotError("WORKTREE_INVALID", "Worktree does not exist");
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new SnapshotError("UNSAFE_PATH", "Worktree path must be a real directory");
  }
  const canonical = realpathSync.native(value);
  if (canonical === parse(canonical).root) {
    throw new SnapshotError("UNSAFE_PATH", "Unsafe worktree path");
  }
  return canonical;
}

function validateRelativePath(value: string): string {
  if (
    value.length === 0 || value.length > MAX_PATH || CONTROL.test(value) ||
    value.includes("\\") || value.startsWith("/") || /^[A-Za-z]:/.test(value) ||
    value.endsWith("/")
  ) {
    throw new SnapshotError("UNSAFE_PATH", "Unsupported workspace path");
  }
  for (const segment of value.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new SnapshotError("UNSAFE_PATH", "Unsupported workspace path");
    }
  }
  return value;
}

function sortedUnique(values: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(values)].sort());
}

interface StatusEntry {
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

async function readStatus(root: string): Promise<{
  readonly entries: Map<string, StatusEntry>;
  readonly staged: readonly string[];
  readonly unstaged: readonly string[];
  readonly untracked: readonly string[];
}> {
  const result = await snapshotGit({
    cwd: root,
    args: ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"],
    redactOutput: false,
  });
  if (result.exitCode !== 0) {
    throw new SnapshotError("STATUS_FAILED", "Git status failed");
  }
  const tokens = result.stdout.split("\0");
  if (tokens.length > 0 && tokens[tokens.length - 1] === "") tokens.pop();
  if (tokens.length > MAX_SNAPSHOT_STATUS_PATHS * 2) {
    throw new SnapshotError("TOO_MANY_PATHS", "Too many workspace paths to checkpoint");
  }
  const entries = new Map<string, StatusEntry>();
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];
  const add = (path: string, stagedFlag: boolean, unstagedFlag: boolean, untrackedFlag: boolean): void => {
    const existing = entries.get(path);
    if (existing === undefined) {
      entries.set(path, {
        staged: stagedFlag,
        unstaged: unstagedFlag,
        untracked: untrackedFlag,
      });
    } else {
      entries.set(path, {
        staged: existing.staged || stagedFlag,
        unstaged: existing.unstaged || unstagedFlag,
        untracked: existing.untracked || untrackedFlag,
      });
    }
    if (stagedFlag) staged.push(path);
    if (unstagedFlag) unstaged.push(path);
    if (untrackedFlag) untracked.push(path);
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.length < 4 || token[2] !== " ") {
      throw new SnapshotError("STATUS_FAILED", "Unexpected Git status output");
    }
    const code = token.slice(0, 2);
    const path = validateRelativePath(token.slice(3));
    if (!/^[ MADRCU?!]{2}$/.test(code)) {
      throw new SnapshotError("STATUS_FAILED", "Unexpected Git status code");
    }
    if (code === "??") {
      add(path, false, false, true);
      continue;
    }
    if (code === "!!") continue;
    const x = code[0]!;
    const y = code[1]!;
    add(path, x !== " ", y !== " ", false);
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const original = tokens[index + 1];
      if (original === undefined) {
        throw new SnapshotError("STATUS_FAILED", "Incomplete Git rename entry");
      }
      index += 1;
      add(validateRelativePath(original), x !== " ", y !== " ", false);
    }
  }
  if (entries.size > MAX_SNAPSHOT_STATUS_PATHS) {
    throw new SnapshotError("TOO_MANY_PATHS", "Too many workspace paths to checkpoint");
  }
  return {
    entries,
    staged: sortedUnique(staged),
    unstaged: sortedUnique(unstaged),
    untracked: sortedUnique(untracked),
  };
}

async function snapshotGit(options: RunGitOptions): Promise<GitResult> {
  try {
    return await runGit(options);
  } catch (error) {
    if (error instanceof GitCommandError && error.code === "INVALID_UTF8") {
      throw new SnapshotError("INVALID_ENCODING", "Git pathname or diagnostic output is not valid UTF-8");
    }
    throw error;
  }
}

async function snapshotGitChecked(
  options: RunGitOptions,
): Promise<GitResult & { readonly exitCode: 0 }> {
  try {
    return await runGitChecked(options);
  } catch (error) {
    if (error instanceof GitCommandError && error.code === "INVALID_UTF8") {
      throw new SnapshotError("INVALID_ENCODING", "Git pathname or diagnostic output is not valid UTF-8");
    }
    throw error;
  }
}

function readRegularFileNoFollow(
  path: string,
  maxBytes: number,
): { readonly kind: "missing" } | { readonly kind: "symlink" } |
  { readonly kind: "unsupported" } | { readonly kind: "too-large" } |
  { readonly kind: "ok"; readonly bytes: Buffer; readonly mode: number } {
  const initial = lstatSync(path, { throwIfNoEntry: false });
  if (initial === undefined) return { kind: "missing" };
  if (initial.isSymbolicLink()) return { kind: "symlink" };
  if (!initial.isFile()) return { kind: "unsupported" };
  if (initial.size > maxBytes) return { kind: "too-large" };
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "missing" };
    if (code === "ELOOP") return { kind: "symlink" };
    throw new SnapshotError("READ_FAILED", "Failed to read workspace file", { cause: error });
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return { kind: "unsupported" };
    if (stats.size > maxBytes) return { kind: "too-large" };
    const buffer = Buffer.alloc(stats.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset > maxBytes) return { kind: "too-large" };
    return {
      kind: "ok",
      bytes: buffer.subarray(0, offset),
      mode: stats.mode & 0o777,
    };
  } finally {
    closeSync(fd);
  }
}

interface LeafResolution {
  readonly path: string;
  readonly state: "missing" | "symlink" | "unsafe" | "present";
}

function resolveWorktreeLeaf(root: string, relativePath: string): LeafResolution {
  const segments = relativePath.split("/");
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    const next = join(current, segment);
    const stats = lstatSync(next, { throwIfNoEntry: false });
    if (stats === undefined) return { path: next, state: "missing" };
    if (stats.isSymbolicLink()) {
      return { path: next, state: index === segments.length - 1 ? "symlink" : "unsafe" };
    }
    if (index < segments.length - 1) {
      if (!stats.isDirectory()) return { path: next, state: "unsafe" };
      current = next;
    } else {
      return { path: next, state: "present" };
    }
  }
  return { path: current, state: "unsafe" };
}

function validateBlobRef(value: unknown): SnapshotBlobRef {
  if (!isRecord(value)) throw new SnapshotError("INVALID_INPUT", "Invalid blob reference");
  const { ref, digest, bytes } = value;
  if (
    typeof ref !== "string" || ref !== `sha256:${String(digest)}` ||
    typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest) ||
    typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0
  ) {
    throw new SnapshotError("INVALID_INPUT", "Invalid blob reference");
  }
  return { ref, digest, bytes };
}

interface IndexEntry {
  readonly mode: string;
  readonly oid: string;
  readonly stage: number;
}

async function readIndexEntries(root: string): Promise<Map<string, readonly IndexEntry[]>> {
  const result = await snapshotGit({
    cwd: root,
    args: ["ls-files", "--stage", "-z"],
    redactOutput: false,
  });
  if (result.exitCode !== 0) {
    throw new SnapshotError("GIT_FAILED", "Failed to read Git index entries");
  }
  const tokens = result.stdout.split("\0");
  if (tokens.length > 0 && tokens[tokens.length - 1] === "") tokens.pop();
  if (tokens.length > MAX_SNAPSHOT_STATUS_PATHS) {
    throw new SnapshotError("TOO_MANY_PATHS", "Too many workspace paths to checkpoint");
  }
  const entries = new Map<string, IndexEntry[]>();
  for (const token of tokens) {
    const tab = token.indexOf("\t");
    if (tab < 1) {
      throw new SnapshotError("GIT_FAILED", "Unexpected Git index output");
    }
    const header = token.slice(0, tab);
    const path = validateRelativePath(token.slice(tab + 1));
    const match = /^([0-7]{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-3])$/.exec(header);
    if (match === null) {
      throw new SnapshotError("GIT_FAILED", "Unexpected Git index entry");
    }
    const list = entries.get(path) ?? [];
    list.push({ mode: match[1]!, oid: match[2]!, stage: Number(match[3]) });
    entries.set(path, list);
  }
  return entries;
}

async function readGitBlobSize(root: string, oid: string): Promise<number | undefined> {
  const result = await snapshotGit({
    cwd: root,
    args: ["cat-file", "-s", oid],
  });
  if (result.exitCode !== 0) return undefined;
  const value = result.stdout.trim();
  if (!/^(0|[1-9][0-9]*)$/.test(value)) return undefined;
  const size = Number(value);
  return Number.isSafeInteger(size) ? size : undefined;
}

async function readGitBlob(
  root: string,
  oid: string,
  expectedBytes: number,
): Promise<{ readonly kind: "ok"; readonly bytes: Buffer } |
  { readonly kind: "too-large" } | { readonly kind: "unavailable" }> {
  let result: GitResult;
  try {
    result = await snapshotGit({
      cwd: root,
      args: ["cat-file", "blob", oid],
      encoding: "binary",
      redactOutput: false,
      maxOutputBytes: Math.max(1, expectedBytes),
    });
  } catch (error) {
    if (error instanceof GitCommandError) {
      if (error.code === "OUTPUT_LIMIT") return { kind: "too-large" };
      if (error.code === "INVALID_UTF8") throw error;
      return { kind: "unavailable" };
    }
    throw error;
  }
  if (result.exitCode !== 0 || result.stdoutBytes === undefined) {
    return { kind: "unavailable" };
  }
  if (result.stdoutBytes.length > expectedBytes) return { kind: "too-large" };
  if (result.stdoutBytes.length !== expectedBytes) return { kind: "unavailable" };
  return { kind: "ok", bytes: result.stdoutBytes };
}

async function readIndex(
  worktreePath: string,
  writeBlob: SnapshotContentWriter,
  maxFileBytes: number,
): Promise<SnapshotIndex> {
  const result = await snapshotGit({
    cwd: worktreePath,
    args: ["rev-parse", "--git-path", "index"],
    redactOutput: false,
  });
  if (result.exitCode !== 0) {
    throw new SnapshotError("GIT_FAILED", "Failed to locate workspace index");
  }
  const raw = result.stdout.replace(/\r?\n$/, "");
  if (raw.length === 0 || CONTROL.test(raw)) {
    throw new SnapshotError("GIT_FAILED", "Invalid workspace index path");
  }
  const indexPath = isAbsolute(raw) ? raw : resolve(worktreePath, raw);
  const read = readRegularFileNoFollow(indexPath, maxFileBytes);
  if (read.kind === "missing") return { captured: false, reason: "missing" };
  if (read.kind === "symlink") return { captured: false, reason: "symlink" };
  if (read.kind === "unsupported") return { captured: false, reason: "unsupported-type" };
  if (read.kind === "too-large") return { captured: false, reason: "too-large" };
  const blob = validateBlobRef(writeBlob(read.bytes));
  return {
    captured: true,
    ref: blob.ref,
    digest: blob.digest,
    bytes: blob.bytes,
  };
}

/**
 * Digests the complete worker-visible ignored inventory (files matched by
 * ignore rules and not tracked) without following symlinks or enumerating
 * the paths into candidate state. Check binding uses this digest to prove
 * a candidate is verified on its deliverable tree alone: ignored inputs
 * are never materialized into a check copy and any change to the ignored
 * set between guards changes the candidate identity.
 *
 * The inventory is bounded by the Git capture byte limit rather than a
 * path count, so a normal ignored tree (for example a populated
 * `node_modules`) digests instead of blocking verification. Output beyond
 * that generous bound, truncation, invalid UTF-8 and invalid relative
 * paths all fail closed. The digest hashes the sorted, deduplicated
 * NUL-delimited relative paths behind an explicit empty/non-empty marker,
 * so the empty inventory has a stable digest distinct from any
 * non-empty one.
 */
export async function ignoredPathsDigest(worktreePathInput: string): Promise<string> {
  const worktreePath = validateWorktreePath(worktreePathInput);
  let result: GitResult;
  try {
    result = await snapshotGit({
      cwd: worktreePath,
      args: ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"],
      redactOutput: false,
      maxOutputBytes: MAX_GIT_CAPTURE_BYTES,
      timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof GitCommandError && error.code === "OUTPUT_LIMIT") {
      throw new SnapshotError(
        "TOO_MANY_PATHS",
        "Too many ignored workspace paths",
        { cause: error },
      );
    }
    throw error;
  }
  if (result.exitCode !== 0 || result.truncated) {
    throw new SnapshotError("GIT_FAILED", "Failed to list ignored workspace paths");
  }
  const tokens = result.stdout.split("\0");
  if (tokens.length > 0 && tokens[tokens.length - 1] === "") tokens.pop();
  const paths = sortedUnique(tokens.map((token) => validateRelativePath(token)));
  const hash = createHash("sha256");
  if (paths.length === 0) {
    hash.update("empty\0", "utf8");
  } else {
    hash.update("non-empty\0", "utf8");
    for (const path of paths) {
      hash.update(path, "utf8");
      hash.update("\0", "utf8");
    }
  }
  return hash.digest("hex");
}

/**
 * Captures a bounded manifest of the worktree HEAD, index, changed files and
 * recoverable untracked content. Symlinks and unsupported files are never
 * followed; uncaptured entries are flagged and left in place.
 */
export async function captureWorkspaceSnapshot(
  worktreePathInput: string,
  options: CaptureSnapshotOptions,
): Promise<WorkspaceSnapshot> {
  if (!isRecord(options) || typeof options.writeBlob !== "function") {
    throw new SnapshotError("INVALID_INPUT", "Snapshot blob writer is required");
  }
  for (const key of Object.keys(options)) {
    if (!["writeBlob", "maxFileBytes", "maxTotalBytes", "maxFiles"].includes(key)) {
      throw new SnapshotError("INVALID_INPUT", "Invalid snapshot option");
    }
  }
  const optionsMaxFile = boundedOption(
    options.maxFileBytes,
    DEFAULT_MAX_SNAPSHOT_FILE_BYTES,
    DEFAULT_MAX_SNAPSHOT_FILE_BYTES,
    "snapshot file limit",
  );
  const maxTotalBytes = boundedOption(
    options.maxTotalBytes,
    DEFAULT_MAX_SNAPSHOT_TOTAL_BYTES,
    DEFAULT_MAX_SNAPSHOT_TOTAL_BYTES,
    "snapshot total limit",
  );
  const maxFiles = boundedOption(
    options.maxFiles,
    DEFAULT_MAX_SNAPSHOT_FILES,
    DEFAULT_MAX_SNAPSHOT_FILES,
    "snapshot file count",
  );
  const worktreePath = validateWorktreePath(worktreePathInput);
  let repo;
  try {
    repo = await resolveRepository(worktreePath);
  } catch (error) {
    if (error instanceof SnapshotError) throw error;
    throw new SnapshotError(
      "WORKTREE_INVALID",
      `Worktree validation failed: ${redactText(error instanceof Error ? error.message : "invalid")}`,
      { cause: error },
    );
  }
  if (repo.root !== worktreePath) {
    throw new SnapshotError("UNSAFE_PATH", "Worktree path does not match its repository root");
  }
  const headResult = await snapshotGitChecked({
    cwd: worktreePath,
    args: ["rev-parse", "--verify", "HEAD^{commit}"],
  });
  const headSha = headResult.stdout.trim();
  if (!OBJECT_ID.test(headSha)) {
    throw new SnapshotError("GIT_FAILED", "Invalid workspace HEAD");
  }
  const branchResult = await snapshotGit({
    cwd: worktreePath,
    args: ["symbolic-ref", "-q", "HEAD"],
  });
  let branchRef: string | null = null;
  if (branchResult.exitCode === 0) {
    const value = branchResult.stdout.replace(/\r?\n$/, "");
    if (value.length === 0 || CONTROL.test(value) || !value.startsWith("refs/heads/")) {
      throw new SnapshotError("GIT_FAILED", "Invalid workspace branch");
    }
    branchRef = value;
  } else if (branchResult.exitCode !== 1) {
    throw new SnapshotError("GIT_FAILED", "Failed to inspect workspace branch");
  }
  const status = await readStatus(worktreePath);
  const indexEntries = await readIndexEntries(worktreePath);
  const index = await readIndex(worktreePath, options.writeBlob, optionsMaxFile);
  const files: SnapshotFileEntry[] = [];
  const uncaptured: SnapshotUncaptured[] = [];
  let capturedCount = 0;
  let capturedBytes = 0;
  let unsafeRestore = !index.captured;
  const paths = [...status.entries.keys()].sort();
  for (const path of paths) {
    const flags = status.entries.get(path)!;
    let stagedContent: SnapshotStagedContent | undefined;
    if (flags.staged) {
      const entries = indexEntries.get(path) ?? [];
      if (entries.length === 0) {
        stagedContent = { state: "deleted" };
      } else if (entries.length !== 1 || entries[0]!.stage !== 0) {
        stagedContent = { state: "uncaptured", reason: "unmerged" };
      } else {
        const entry = entries[0]!;
        if (entry.mode === "160000") {
          stagedContent = { state: "uncaptured", reason: "gitlink" };
        } else if (entry.mode !== "100644" && entry.mode !== "100755" && entry.mode !== "120000") {
          stagedContent = { state: "uncaptured", reason: "unsupported-mode" };
        } else {
          const size = await readGitBlobSize(worktreePath, entry.oid);
          if (size === undefined) {
            stagedContent = { state: "uncaptured", reason: "unavailable" };
          } else if (size > optionsMaxFile) {
            stagedContent = { state: "uncaptured", reason: "too-large" };
          } else if (capturedCount >= maxFiles) {
            stagedContent = { state: "uncaptured", reason: "limit" };
          } else if (capturedBytes + size > maxTotalBytes) {
            stagedContent = { state: "uncaptured", reason: "total-limit" };
          } else {
            const stagedBlob = await readGitBlob(worktreePath, entry.oid, size);
            if (stagedBlob.kind === "ok") {
              const ref = validateBlobRef(options.writeBlob(stagedBlob.bytes));
              stagedContent = {
                state: "captured",
                ref: ref.ref,
                digest: ref.digest,
                bytes: ref.bytes,
                mode: Number.parseInt(entry.mode, 8),
              };
              capturedCount += 1;
              capturedBytes += stagedBlob.bytes.length;
            } else if (stagedBlob.kind === "too-large") {
              stagedContent = { state: "uncaptured", reason: "too-large" };
            } else {
              stagedContent = { state: "uncaptured", reason: "unavailable" };
            }
          }
        }
      }
      if (stagedContent.state === "uncaptured") {
        const reason = `staged-${stagedContent.reason}`;
        uncaptured.push({ path, reason });
        unsafeRestore = true;
      }
    }
    const stagedField = stagedContent === undefined ? {} : { stagedContent };
    const leaf = resolveWorktreeLeaf(worktreePath, path);
    if (leaf.state === "symlink" || leaf.state === "unsafe") {
      const reason = leaf.state === "symlink" ? "symlink" : "unsafe-path";
      files.push({ path, ...flags, ...stagedField, state: "uncaptured", reason });
      uncaptured.push({ path, reason });
      unsafeRestore = true;
      continue;
    }
    if (leaf.state === "missing") {
      files.push({ path, ...flags, ...stagedField, state: "deleted" });
      continue;
    }
    if (capturedCount >= maxFiles) {
      files.push({ path, ...flags, ...stagedField, state: "uncaptured", reason: "limit" });
      uncaptured.push({ path, reason: "limit" });
      unsafeRestore = true;
      continue;
    }
    let read;
    try {
      read = readRegularFileNoFollow(leaf.path, optionsMaxFile);
    } catch (error) {
      if (error instanceof SnapshotError) throw error;
      throw new SnapshotError("READ_FAILED", "Failed to read workspace file", { cause: error });
    }
    if (read.kind === "missing") {
      files.push({ path, ...flags, ...stagedField, state: "deleted" });
      continue;
    }
    if (read.kind === "symlink") {
      files.push({ path, ...flags, ...stagedField, state: "uncaptured", reason: "symlink" });
      uncaptured.push({ path, reason: "symlink" });
      unsafeRestore = true;
      continue;
    }
    if (read.kind === "unsupported") {
      files.push({ path, ...flags, ...stagedField, state: "uncaptured", reason: "unsupported-type" });
      uncaptured.push({ path, reason: "unsupported-type" });
      unsafeRestore = true;
      continue;
    }
    if (read.kind === "too-large") {
      files.push({ path, ...flags, ...stagedField, state: "uncaptured", reason: "too-large" });
      uncaptured.push({ path, reason: "too-large" });
      unsafeRestore = true;
      continue;
    }
    if (capturedBytes + read.bytes.length > maxTotalBytes) {
      files.push({ path, ...flags, ...stagedField, state: "uncaptured", reason: "total-limit" });
      uncaptured.push({ path, reason: "total-limit" });
      unsafeRestore = true;
      continue;
    }
    const blob = validateBlobRef(options.writeBlob(read.bytes));
    files.push({
      path,
      ...flags,
      ...stagedField,
      state: "captured",
      ref: blob.ref,
      digest: blob.digest,
      bytes: blob.bytes,
      mode: read.mode,
    });
    capturedCount += 1;
    capturedBytes += read.bytes.length;
  }
  return {
    projectId: repo.projectId,
    commonDir: repo.commonDir,
    headSha,
    branchRef,
    index,
    staged: status.staged,
    unstaged: status.unstaged,
    untracked: status.untracked,
    files,
    uncaptured,
    unsafeRestore,
  };
}
