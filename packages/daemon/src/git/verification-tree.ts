import {
  lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import { GitCommandError, runGit, runGitChecked } from "./command.js";
import { CommitError, runGitWithIndex } from "./commit.js";
import {
  checkOwnedDirectoryPath, ensureOwnedDirectory, validateRuntimeHome,
} from "./workspace.js";
import type { WorkspaceRecord } from "../storage/operations.js";
import { redactText } from "../redaction.js";

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_TIMEOUT_MS = 30_000;

export interface MaterializedCandidateTree {
  readonly root: string;
  readonly treeSha: string;
  /** Status-plus-index fingerprint captured immediately after materialization. */
  readonly fingerprint: string;
  /** Removes the isolated copy. Parent-verified to stay under the owned verification root. */
  cleanup(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function treeFingerprint(root: string): Promise<string> {
  const status = await runGitChecked({
    cwd: root,
    args: ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"],
    redactOutput: false,
    timeoutMs: GIT_TIMEOUT_MS,
  });
  const index = await runGitChecked({
    cwd: root,
    args: ["ls-files", "--stage", "-z"],
    redactOutput: false,
    timeoutMs: GIT_TIMEOUT_MS,
  });
  return `${status.stdout}\0${index.stdout}`;
}

function verificationError(error: unknown): CommitError {
  if (error instanceof CommitError) return error;
  if (error instanceof GitCommandError) {
    return new CommitError("GIT_FAILED", redactText(error.message), { cause: error });
  }
  return new CommitError("GIT_FAILED", "Failed to materialize the candidate tree", { cause: error });
}

/**
 * Materializes the exact candidate tree (the deliverable Git tree id) into a
 * fresh isolated directory under the owned verification root. The copy is a
 * Git repository whose HEAD is the authorized base commit and whose objects
 * are borrowed read-only via alternates from the source repository, so
 * checks observe the base history but never the mutable worktree: staged,
 * unstaged and untracked worker inputs are exactly the tree contents, and
 * ignored files do not exist in the copy. A fingerprint of status plus index
 * entries is captured for post-check mutation detection.
 */
export async function materializeCandidateTree(input: {
  readonly home: string;
  readonly workspace: WorkspaceRecord;
  readonly treeSha: string;
}): Promise<MaterializedCandidateTree> {
  if (!isRecord(input) || !isRecord(input.workspace) || typeof input.treeSha !== "string") {
    throw new CommitError("INVALID_INPUT", "Invalid candidate materialization input");
  }
  const { workspace, treeSha } = input;
  if (!OBJECT_ID.test(treeSha) || !OBJECT_ID.test(workspace.baseSha)) {
    throw new CommitError("INVALID_INPUT", "Invalid candidate tree id");
  }
  let home: string;
  try {
    home = validateRuntimeHome(input.home);
  } catch (error) {
    throw new CommitError("WORKSPACE_INVALID", "Invalid runtime home", { cause: error });
  }
  const expectedPath = join(home, "runs", workspace.loopId, "worktrees", workspace.workspaceId);
  if (workspace.worktreePath !== expectedPath) {
    throw new CommitError("WORKSPACE_MISMATCH", "Worktree is outside the owned home");
  }
  try {
    checkOwnedDirectoryPath(home, ["runs", workspace.loopId, "worktrees", workspace.workspaceId]);
  } catch (error) {
    throw new CommitError("WORKSPACE_INVALID", "Unsafe owned worktree path", { cause: error });
  }
  const objectsDir = join(workspace.commonDir, "objects");
  const objectsStats = lstatSync(objectsDir, { throwIfNoEntry: false });
  if (objectsStats === undefined || objectsStats.isSymbolicLink() || !objectsStats.isDirectory()) {
    throw new CommitError("WORKSPACE_INVALID", "Source object directory is unavailable");
  }
  let verificationRoot: string;
  try {
    verificationRoot = ensureOwnedDirectory(home, ["runs", workspace.loopId, "verification"]);
  } catch (error) {
    throw new CommitError("WORKSPACE_INVALID", "Unsafe verification directory", { cause: error });
  }
  const root = mkdtempSync(join(verificationRoot, "check-tree-"));
  const cleanup = (): void => {
    try {
      const real = realpathSync.native(root);
      if (!real.startsWith(`${verificationRoot}${sep}`)) return;
    } catch {
      return;
    }
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Isolated copy cleanup is best effort; the original worktree is untouched.
    }
  };
  try {
    await runGitChecked({
      cwd: root,
      args: ["init", "-q", "-b", "looper-check"],
      timeoutMs: GIT_TIMEOUT_MS,
    });
    const infoDir = join(root, ".git", "objects", "info");
    mkdirSync(infoDir, { recursive: true });
    writeFileSync(join(infoDir, "alternates"), `${objectsDir}\n`, "utf8");
    await runGitChecked({
      cwd: root,
      args: ["symbolic-ref", "HEAD", "refs/heads/looper-check"],
      timeoutMs: GIT_TIMEOUT_MS,
    });
    await runGitChecked({
      cwd: root,
      args: ["update-ref", "refs/heads/looper-check", workspace.baseSha],
      timeoutMs: GIT_TIMEOUT_MS,
    });
    const indexFile = join(root, ".git", "index");
    await runGitWithIndex({
      cwd: root,
      indexFile,
      args: ["read-tree", treeSha],
      timeoutMs: GIT_TIMEOUT_MS,
    });
    await runGitWithIndex({
      cwd: root,
      indexFile,
      args: ["checkout-index", "-a", "-f"],
      timeoutMs: GIT_TIMEOUT_MS,
    });
    const fingerprint = await treeFingerprint(root);
    return Object.freeze({
      root,
      treeSha,
      fingerprint,
      cleanup,
    });
  } catch (error) {
    cleanup();
    throw verificationError(error);
  }
}

/**
 * Reports whether an isolated candidate copy still matches its materialized
 * tree: the index entries and `git status` (against the authorized base
 * HEAD) must be unchanged. Ignored build outputs a check writes do not
 * affect status, but any tracked mutation, staged change or new
 * non-ignored file fails the comparison.
 */
export async function candidateTreeUnchanged(
  materialized: MaterializedCandidateTree,
): Promise<boolean> {
  if (!isRecord(materialized) || typeof materialized.fingerprint !== "string" ||
      typeof materialized.root !== "string") {
    return false;
  }
  const fingerprint = materialized.fingerprint;
  try {
    return (await treeFingerprint(materialized.root)) === fingerprint;
  } catch {
    return false;
  }
}
