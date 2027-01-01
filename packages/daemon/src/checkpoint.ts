import { createHash } from "node:crypto";
import {
  closeSync, constants, fsyncSync, lstatSync, openSync, readSync, renameSync,
  unlinkSync, writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { SettleUsageInput } from "./admission.js";
import {
  captureWorkspaceSnapshot,
  SnapshotError,
  type SnapshotFileEntry,
  type SnapshotIndex,
  type SnapshotStagedContent,
  type SnapshotUncaptured,
} from "./git/snapshot.js";
import {
  assertSafeSegmentId, validateRuntimeHome, WorkspaceError,
  checkOwnedDirectoryPath, ensureOwnedDirectory, inspectOwnedPath,
} from "./git/workspace.js";
import { redactText } from "./redaction.js";
import type { Store } from "./storage/database.js";
import {
  MAX_CHECKPOINT_FILE_BYTES, MAX_CAPTURED_FILES, MAX_MANIFEST_BYTES,
  normalizeCheckpointHandoff, normalizePendingEffects,
  type CheckpointHandoff, type CheckpointHandoffInput, type CheckpointKind,
  type CheckpointPointer, type CheckpointRecord, type CommitCheckpointInput,
  type WorkspaceRecord,
} from "./storage/operations.js";
import type { TaskStatus } from "./storage/loops.js";
import { StoreError } from "./storage/database.js";
import { canonicalJson, StorageInputError } from "./storage/receipts.js";

const DIGEST = /^[0-9a-f]{64}$/;
const REF = /^sha256:([0-9a-f]{64})$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const MAX_PATH = 1024;
const MAX_SNAPSHOT_PATHS = 4096;
const TASK_STATUSES = new Set<TaskStatus>([
  "pending", "ready", "running", "verifying", "verified",
  "blocked", "skipped", "superseded",
]);

export type CheckpointErrorReason =
  | "INVALID_INPUT"
  | "UNSAFE_PATH"
  | "NOT_FOUND"
  | "CONFLICT"
  | "WORKSPACE_NOT_READY"
  | "STALE_AUTHORITY"
  | "WRONG_WORKSPACE"
  | "HANDOFF_INVALID"
  | "MISSING_MANIFEST"
  | "CORRUPT_MANIFEST"
  | "MISSING_CONTENT"
  | "CORRUPT_CONTENT"
  | "UNSAFE_RESTORE"
  | "TOO_LARGE"
  | "WRITE_FAILED"
  | "SNAPSHOT_FAILED"
  | "REJECTED";

export class CheckpointError extends Error {
  constructor(
    readonly reason: CheckpointErrorReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "CheckpointError";
  }
}

export interface CheckpointManifest {
  readonly version: 1;
  readonly checkpointId: string;
  readonly workspaceId: string;
  readonly loopId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly kind: CheckpointKind;
  readonly project: {
    readonly projectId: string;
    readonly root: string;
    readonly commonDir: string;
  };
  readonly baseSha: string;
  readonly headSha: string;
  readonly branchRef: string | null;
  readonly index: SnapshotIndex;
  readonly staged: readonly string[];
  readonly unstaged: readonly string[];
  readonly untracked: readonly string[];
  readonly files: readonly SnapshotFileEntry[];
  readonly uncaptured: readonly SnapshotUncaptured[];
  readonly pendingEffects: readonly string[];
  readonly handoff: CheckpointHandoff | null;
  readonly unsafeRestore: boolean;
}

export interface WriteCheckpointInput {
  readonly checkpointId: string;
  readonly workspaceId: string;
  readonly attemptId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly expectedRevision?: number;
  readonly kind?: CheckpointKind;
  readonly handoff?: CheckpointHandoffInput | null;
  readonly pendingEffects?: readonly string[];
  readonly usage?: SettleUsageInput | readonly SettleUsageInput[];
  readonly taskStatus?: TaskStatus;
}

export interface ReadCheckpointResult {
  readonly checkpoint: CheckpointRecord;
  readonly manifest: CheckpointManifest;
  readonly restorable: boolean;
}

export interface WriteCheckpointResult extends ReadCheckpointResult {
  readonly pointer: CheckpointPointer;
  readonly replayed: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function refFor(digest: string): string {
  return `sha256:${digest}`;
}

function scratchError(error: unknown, fallback: CheckpointErrorReason = "INVALID_INPUT"): CheckpointError {
  if (error instanceof CheckpointError) return error;
  if (error instanceof WorkspaceError) {
    return new CheckpointError(
      error.reason === "UNSAFE_PATH" ? "UNSAFE_PATH" : fallback,
      error.message,
      { cause: error },
    );
  }
  if (error instanceof SnapshotError) {
    return new CheckpointError("SNAPSHOT_FAILED", error.message, { cause: error });
  }
  return new CheckpointError(fallback, error instanceof Error ? error.message : "Checkpoint failed", {
    cause: error,
  });
}

function manifestRelativePath(loopId: string, checkpointId: string): string {
  return `runs/${loopId}/checkpoints/manifests/${checkpointId}.json`;
}

function manifestSegments(loopId: string, checkpointId: string): readonly string[] {
  return ["runs", loopId, "checkpoints", "manifests", `${checkpointId}.json`];
}

function blobSegments(loopId: string, digest: string): readonly string[] {
  return ["runs", loopId, "checkpoints", "blobs", digest];
}

function syncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "EBADF" && code !== "EPERM") {
      throw error;
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function writeBufferFlushed(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset, null);
    if (written <= 0) throw new Error("Short file write");
    offset += written;
  }
  fsyncSync(fd);
}

function writeUniqueFile(dir: string, finalName: string, bytes: Buffer): string {
  const finalPath = join(dir, finalName);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const tempPath = join(dir, `.tmp-${finalName}-${attempt}`);
    let fd: number | undefined;
    try {
      fd = openSync(
        tempPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw new CheckpointError("WRITE_FAILED", "Failed to create temporary checkpoint file", {
        cause: error,
      });
    }
    try {
      writeBufferFlushed(fd, bytes);
      closeSync(fd);
      fd = undefined;
      renameSync(tempPath, finalPath);
      syncDirectory(dir);
      return finalPath;
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Preserve the original staging failure.
        }
      }
      try {
        unlinkSync(tempPath);
      } catch {
        // The temporary file may already have been renamed.
      }
      if (error instanceof CheckpointError) throw error;
      throw new CheckpointError("WRITE_FAILED", "Failed to stage checkpoint file", {
        cause: error,
      });
    }
  }
  throw new CheckpointError("WRITE_FAILED", "Unable to allocate a temporary checkpoint file");
}

function readOwnedFile(
  home: string,
  segments: readonly string[],
  maxBytes: number,
  missingReason: CheckpointErrorReason,
  corruptReason: CheckpointErrorReason,
): Buffer {
  let inspection;
  try {
    inspection = inspectOwnedPath(home, segments);
  } catch (error) {
    throw scratchError(error, "UNSAFE_PATH");
  }
  if (inspection.state === "missing") {
    throw new CheckpointError(missingReason, "Referenced checkpoint file is missing");
  }
  if (inspection.state === "symlink" || inspection.state === "other" || inspection.state === "dir") {
    throw new CheckpointError(corruptReason, "Referenced checkpoint path is unsafe");
  }
  if (inspection.state !== "file") {
    throw new CheckpointError(corruptReason, "Referenced checkpoint file is invalid");
  }
  const stats = lstatSync(inspection.path);
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size > maxBytes) {
    throw new CheckpointError(corruptReason, "Referenced checkpoint file is invalid");
  }
  let fd: number;
  try {
    fd = openSync(inspection.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new CheckpointError(missingReason, "Referenced checkpoint file is missing");
    }
    throw new CheckpointError(corruptReason, "Referenced checkpoint file is unreadable", {
      cause: error,
    });
  }
  try {
    const current = lstatSync(inspection.path);
    if (!current.isFile() || current.isSymbolicLink() || current.size > maxBytes) {
      throw new CheckpointError(corruptReason, "Referenced checkpoint file is invalid");
    }
    const buffer = Buffer.alloc(current.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset > maxBytes) {
      throw new CheckpointError(corruptReason, "Referenced checkpoint file is too large");
    }
    return buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

interface BlobStore {
  write(bytes: Buffer): { readonly ref: string; readonly digest: string; readonly bytes: number };
  read(digest: string, expectedBytes?: number, maxBytes?: number): Buffer;
}

function createBlobStore(home: string, loopId: string): BlobStore {
  let directory: string | undefined;
  const blobsDir = (): string => {
    if (directory === undefined) {
      try {
        directory = ensureOwnedDirectory(home, ["runs", loopId, "checkpoints", "blobs"]);
      } catch (error) {
        throw scratchError(error, "UNSAFE_PATH");
      }
    }
    return directory;
  };
  return {
    write(bytes) {
      const digest = sha256(bytes);
      const ref = refFor(digest);
      const dir = blobsDir();
      const inspection = inspectOwnedPath(home, blobSegments(loopId, digest));
      if (inspection.state === "missing") {
        writeUniqueFile(dir, digest, bytes);
      } else if (inspection.state === "file") {
        const existing = readOwnedFile(
          home,
          blobSegments(loopId, digest),
          MAX_CHECKPOINT_FILE_BYTES,
          "MISSING_CONTENT",
          "CORRUPT_CONTENT",
        );
        if (existing.length !== bytes.length) {
          throw new CheckpointError("CORRUPT_CONTENT", "Existing checkpoint content is corrupt");
        }
        if (sha256(existing) !== digest) {
          throw new CheckpointError("CORRUPT_CONTENT", "Existing checkpoint content is corrupt");
        }
      } else {
        throw new CheckpointError("CORRUPT_CONTENT", "Checkpoint content path is unsafe");
      }
      return { ref, digest, bytes: bytes.length };
    },
    read(digest, expectedBytes, maxBytes = MAX_CHECKPOINT_FILE_BYTES) {
      if (typeof digest !== "string" || !DIGEST.test(digest)) {
        throw new CheckpointError("CORRUPT_CONTENT", "Invalid checkpoint content reference");
      }
      const bytes = readOwnedFile(
        home,
        blobSegments(loopId, digest),
        maxBytes,
        "MISSING_CONTENT",
        "CORRUPT_CONTENT",
      );
      if (sha256(bytes) !== digest) {
        throw new CheckpointError("CORRUPT_CONTENT", "Checkpoint content digest mismatch");
      }
      if (expectedBytes !== undefined && bytes.length !== expectedBytes) {
        throw new CheckpointError("CORRUPT_CONTENT", "Checkpoint content size mismatch");
      }
      return bytes;
    },
  };
}

function writeManifest(
  home: string,
  loopId: string,
  checkpointId: string,
  bytes: Buffer,
): void {
  if (bytes.length > MAX_MANIFEST_BYTES) {
    throw new CheckpointError("TOO_LARGE", "Checkpoint manifest is too large");
  }
  let dir: string;
  try {
    dir = ensureOwnedDirectory(home, ["runs", loopId, "checkpoints", "manifests"]);
  } catch (error) {
    throw scratchError(error, "UNSAFE_PATH");
  }
  const inspection = inspectOwnedPath(home, manifestSegments(loopId, checkpointId));
  if (inspection.state === "missing") {
    writeUniqueFile(dir, `${checkpointId}.json`, bytes);
    return;
  }
  if (inspection.state !== "file") {
    throw new CheckpointError("CONFLICT", "Checkpoint manifest path is unsafe");
  }
  const existing = readOwnedFile(
    home,
    manifestSegments(loopId, checkpointId),
    MAX_MANIFEST_BYTES,
    "MISSING_MANIFEST",
    "CORRUPT_MANIFEST",
  );
  if (existing.length !== bytes.length || sha256(existing) !== sha256(bytes)) {
    throw new CheckpointError("CONFLICT", "Checkpoint id already has different staged content");
  }
}

function assertInputObject(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new CheckpointError("INVALID_INPUT", "Invalid checkpoint input");
  const allowed = [
    "checkpointId", "workspaceId", "attemptId", "leaseId", "epoch",
    "expectedRevision", "kind", "handoff", "pendingEffects", "usage", "taskStatus",
  ];
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new CheckpointError("INVALID_INPUT", "Invalid checkpoint input");
  }
  return value;
}

function usageIdentifier(value: unknown, label: string, max: number): string {
  if (
    typeof value !== "string" || value === "." || value === ".." ||
    value.length < 1 || value.length > max || !/^[A-Za-z0-9._:-]+$/.test(value)
  ) {
    throw new CheckpointError("INVALID_INPUT", `Invalid usage ${label}`);
  }
  return value;
}

function usageAmount(value: unknown, label: string): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new CheckpointError("INVALID_INPUT", `Invalid usage ${label}`);
  }
  return value;
}

interface NormalizedUsageRequest {
  readonly identity: readonly Record<string, unknown>[];
  readonly commit: readonly SettleUsageInput[] | undefined;
}

function normalizeUsageRequest(value: unknown): NormalizedUsageRequest {
  if (value === undefined) return { identity: [], commit: undefined };
  const entries = Array.isArray(value) ? value : [value];
  if (entries.length > 32) {
    throw new CheckpointError("INVALID_INPUT", "Too many usage reconciliations");
  }
  const identity: Record<string, unknown>[] = [];
  const commit: SettleUsageInput[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) {
      throw new CheckpointError("INVALID_INPUT", "Invalid usage settlement");
    }
    for (const key of Object.keys(entry)) {
      if (![
        "loopId", "attemptId", "providerAttemptId", "epoch", "usage",
        "certainty", "final", "decision",
      ].includes(key)) {
        throw new CheckpointError("INVALID_INPUT", "Invalid usage settlement");
      }
    }
    for (const key of [
      "loopId", "attemptId", "providerAttemptId", "epoch", "usage", "certainty", "final",
    ]) {
      if (!Object.hasOwn(entry, key)) {
        throw new CheckpointError("INVALID_INPUT", "Invalid usage settlement");
      }
    }
    const loopId = usageIdentifier(entry.loopId, "loop id", 96);
    const attemptId = usageIdentifier(entry.attemptId, "attempt id", 128);
    const providerAttemptId = usageIdentifier(
      entry.providerAttemptId,
      "provider attempt id",
      128,
    );
    if (
      typeof entry.epoch !== "number" || !Number.isSafeInteger(entry.epoch) || entry.epoch < 0
    ) {
      throw new CheckpointError("INVALID_INPUT", "Invalid usage epoch");
    }
    const certainty = entry.certainty;
    if (certainty !== "exact" && certainty !== "estimated" && certainty !== "uncertain") {
      throw new CheckpointError("INVALID_INPUT", "Invalid usage certainty");
    }
    if (typeof entry.final !== "boolean") {
      throw new CheckpointError("INVALID_INPUT", "Invalid usage final flag");
    }
    const decision = entry.decision === undefined
      ? null
      : entry.decision === "release"
        ? "release"
        : (() => {
          throw new CheckpointError("INVALID_INPUT", "Invalid usage decision");
        })();
    let amounts: Record<string, number> | null;
    if (entry.usage === null) {
      if (certainty !== "uncertain") {
        throw new CheckpointError("INVALID_INPUT", "Missing usage must be uncertain");
      }
      amounts = null;
    } else {
      if (certainty === "uncertain") {
        throw new CheckpointError("INVALID_INPUT", "Uncertain usage must not carry amounts");
      }
      if (!isRecord(entry.usage)) {
        throw new CheckpointError("INVALID_INPUT", "Invalid usage amounts");
      }
      for (const key of Object.keys(entry.usage)) {
        if (!["iterations", "toolCalls", "durationMs", "costMicros"].includes(key)) {
          throw new CheckpointError("INVALID_INPUT", "Invalid usage amounts");
        }
      }
      amounts = {
        iterations: usageAmount(entry.usage.iterations, "iterations"),
        toolCalls: usageAmount(entry.usage.toolCalls, "tool calls"),
        durationMs: usageAmount(entry.usage.durationMs, "duration"),
        costMicros: usageAmount(entry.usage.costMicros, "cost"),
      };
    }
    identity.push({
      loopId,
      attemptId,
      providerAttemptId,
      epoch: entry.epoch,
      certainty,
      final: entry.final,
      decision,
      usage: amounts,
    });
    commit.push({
      loopId,
      attemptId,
      providerAttemptId,
      epoch: entry.epoch,
      usage: amounts,
      certainty,
      final: entry.final,
      ...(decision === "release" ? { decision: "release" as const } : {}),
    } as SettleUsageInput);
  }
  return {
    identity,
    commit: commit.length === 0 ? undefined : commit,
  };
}

interface Authority {
  readonly workspace: WorkspaceRecord;
  readonly loop: NonNullable<ReturnType<Store["getLoop"]>>;
  readonly attempt: NonNullable<ReturnType<Store["getAttempt"]>>;
  readonly task: NonNullable<ReturnType<Store["getTask"]>>;
  readonly lease: NonNullable<ReturnType<Store["getLease"]>>;
}

function requireAuthority(
  store: Store,
  workspace: WorkspaceRecord,
  input: {
    readonly attemptId: string;
    readonly leaseId: string;
    readonly epoch: number;
    readonly expectedRevision?: number;
  },
): Authority {
  if (workspace.status !== "ready") {
    throw new CheckpointError("WORKSPACE_NOT_READY", "Workspace is not ready");
  }
  const loop = store.getLoop(workspace.loopId);
  if (loop === undefined) throw new CheckpointError("STALE_AUTHORITY", "Loop is missing");
  const attempt = store.getAttempt(input.attemptId);
  if (
    attempt === undefined || attempt.loopId !== workspace.loopId ||
    attempt.runId !== workspace.runId || attempt.leaseId !== input.leaseId
  ) {
    throw new CheckpointError("STALE_AUTHORITY", "Attempt does not match the workspace");
  }
  const task = store.getTask(attempt.taskId);
  if (task === undefined || task.loopId !== workspace.loopId) {
    throw new CheckpointError("STALE_AUTHORITY", "Task does not match the workspace");
  }
  const lease = store.getLease(input.leaseId);
  if (
    lease === undefined || lease.attemptId !== attempt.attemptId ||
    lease.loopId !== workspace.loopId || lease.status !== "active"
  ) {
    throw new CheckpointError("STALE_AUTHORITY", "Lease is not active for this attempt");
  }
  if (
    lease.epoch !== input.epoch || attempt.epoch !== input.epoch ||
    loop.epoch !== input.epoch
  ) {
    throw new CheckpointError("STALE_AUTHORITY", "Checkpoint epoch is stale");
  }
  if (input.expectedRevision !== undefined && input.expectedRevision !== loop.revision) {
    throw new CheckpointError("STALE_AUTHORITY", "Checkpoint revision is stale");
  }
  return { workspace, loop, attempt, task, lease };
}

function validateManifestPathRecord(record: CheckpointRecord): void {
  if (record.manifestPath !== manifestRelativePath(record.loopId, record.checkpointId)) {
    throw new CheckpointError("CORRUPT_MANIFEST", "Checkpoint manifest path does not match its record");
  }
}

function validateRepoPath(value: unknown): string {
  if (
    typeof value !== "string" || value.length === 0 || value.length > MAX_PATH ||
    CONTROL.test(value) || value.includes("\\") || value.startsWith("/") ||
    /^[A-Za-z]:/.test(value) || value.endsWith("/")
  ) {
    throw new CheckpointError("CORRUPT_MANIFEST", "Invalid path in checkpoint manifest");
  }
  for (const segment of value.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new CheckpointError("CORRUPT_MANIFEST", "Invalid path in checkpoint manifest");
    }
  }
  return value;
}

function validateStringArray(value: unknown, label: string, max: number): readonly string[] {
  if (!Array.isArray(value) || value.length > max) {
    throw new CheckpointError("CORRUPT_MANIFEST", `Invalid ${label} in checkpoint manifest`);
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > MAX_PATH) {
      throw new CheckpointError("CORRUPT_MANIFEST", `Invalid ${label} in checkpoint manifest`);
    }
    result.push(item);
  }
  return result;
}

function validateRefDigest(ref: unknown, digest: unknown, bytes: unknown): string {
  if (
    typeof ref !== "string" || typeof digest !== "string" || !DIGEST.test(digest) ||
    ref !== refFor(digest) || typeof bytes !== "number" ||
    !Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_CHECKPOINT_FILE_BYTES
  ) {
    throw new CheckpointError("CORRUPT_MANIFEST", "Invalid content reference in checkpoint manifest");
  }
  return digest;
}

function validateStagedContent(
  value: unknown,
  stagedFlag: boolean,
  unsafeRestore: boolean,
): SnapshotStagedContent | undefined {
  if (value === undefined) {
    if (stagedFlag) {
      throw new CheckpointError("CORRUPT_MANIFEST", "Staged path is missing staged content evidence");
    }
    return undefined;
  }
  if (!stagedFlag) {
    throw new CheckpointError("CORRUPT_MANIFEST", "Unstaged path carries staged content evidence");
  }
  if (!isRecord(value)) {
    throw new CheckpointError("CORRUPT_MANIFEST", "Invalid staged content entry");
  }
  for (const key of Object.keys(value)) {
    if (!["state", "ref", "digest", "bytes", "mode", "reason"].includes(key)) {
      throw new CheckpointError("CORRUPT_MANIFEST", "Invalid staged content entry");
    }
  }
  if (value.state === "captured") {
    const digest = validateRefDigest(value.ref, value.digest, value.bytes);
    if (
      typeof value.mode !== "number" || !Number.isSafeInteger(value.mode) ||
      value.mode < 0 || value.mode > 0o177777
    ) {
      throw new CheckpointError("CORRUPT_MANIFEST", "Invalid staged file mode");
    }
    return {
      state: "captured",
      ref: refFor(digest),
      digest,
      bytes: value.bytes as number,
      mode: value.mode,
    };
  }
  if (value.state === "deleted") {
    if (value.ref !== undefined || value.digest !== undefined ||
        value.bytes !== undefined || value.mode !== undefined || value.reason !== undefined) {
      throw new CheckpointError("CORRUPT_MANIFEST", "Invalid staged deletion entry");
    }
    return { state: "deleted" };
  }
  if (value.state === "uncaptured") {
    if (
      typeof value.reason !== "string" || value.reason.length === 0 ||
      value.reason.length > 64 || CONTROL.test(value.reason) ||
      value.ref !== undefined || value.digest !== undefined ||
      value.bytes !== undefined || value.mode !== undefined
    ) {
      throw new CheckpointError("CORRUPT_MANIFEST", "Invalid uncaptured staged content entry");
    }
    if (!unsafeRestore) {
      throw new CheckpointError("CORRUPT_MANIFEST", "Uncaptured staged content must flag unsafe restore");
    }
    return { state: "uncaptured", reason: value.reason };
  }
  throw new CheckpointError("CORRUPT_MANIFEST", "Invalid staged content state");
}

function validateManifest(
  value: unknown,
  record: CheckpointRecord,
  workspace: WorkspaceRecord,
): CheckpointManifest {
  if (!isRecord(value)) {
    throw new CheckpointError("CORRUPT_MANIFEST", "Checkpoint manifest is invalid");
  }
  const allowed = new Set([
    "version", "checkpointId", "workspaceId", "loopId", "runId", "taskId",
    "attemptId", "leaseId", "epoch", "kind", "project", "baseSha", "headSha",
    "branchRef", "index", "staged", "unstaged", "untracked", "files",
    "uncaptured", "pendingEffects", "handoff", "unsafeRestore",
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new CheckpointError("CORRUPT_MANIFEST", "Checkpoint manifest has unknown fields");
    }
  }
  if (value.version !== 1) {
    throw new CheckpointError("CORRUPT_MANIFEST", "Unsupported checkpoint manifest version");
  }
  if (typeof value.unsafeRestore !== "boolean") {
    throw new CheckpointError("CORRUPT_MANIFEST", "Invalid unsafe restore flag");
  }
  const fields: Array<[string, unknown, unknown]> = [
    ["checkpointId", value.checkpointId, record.checkpointId],
    ["workspaceId", value.workspaceId, record.workspaceId],
    ["loopId", value.loopId, record.loopId],
    ["runId", value.runId, record.runId],
    ["taskId", value.taskId, record.taskId],
    ["attemptId", value.attemptId, record.attemptId],
    ["leaseId", value.leaseId, record.leaseId],
    ["epoch", value.epoch, record.epoch],
    ["kind", value.kind, record.kind],
    ["baseSha", value.baseSha, record.baseSha],
    ["headSha", value.headSha, record.headSha],
    ["unsafeRestore", value.unsafeRestore, record.unsafeRestore],
  ];
  for (const [label, actual, expected] of fields) {
    if (actual !== expected) {
      throw new CheckpointError("CORRUPT_MANIFEST", `Checkpoint manifest ${label} mismatch`);
    }
  }
  if (
    typeof value.baseSha !== "string" || !OBJECT_ID.test(value.baseSha) ||
    typeof value.headSha !== "string" || !OBJECT_ID.test(value.headSha)
  ) {
    throw new CheckpointError("CORRUPT_MANIFEST", "Invalid commit in checkpoint manifest");
  }
  if (
    value.branchRef !== null &&
    (typeof value.branchRef !== "string" || !value.branchRef.startsWith("refs/heads/") ||
      CONTROL.test(value.branchRef))
  ) {
    throw new CheckpointError("CORRUPT_MANIFEST", "Invalid branch in checkpoint manifest");
  }
  const project = value.project;
  if (!isRecord(project) ||
      project.projectId !== workspace.projectId ||
      project.root !== workspace.projectRoot ||
      project.commonDir !== workspace.commonDir) {
    throw new CheckpointError("CORRUPT_MANIFEST", "Checkpoint project identity mismatch");
  }
  if (value.baseSha !== workspace.baseSha) {
    throw new CheckpointError("CORRUPT_MANIFEST", "Checkpoint base does not match workspace");
  }
  const pendingEffects = validateStringArray(value.pendingEffects, "pending effects", 64);
  if (canonicalJson(pendingEffects) !== canonicalJson(record.pendingEffects)) {
    throw new CheckpointError("CORRUPT_MANIFEST", "Checkpoint pending effects mismatch");
  }
  let handoff: CheckpointHandoff | null;
  try {
    if (canonicalJson(value.handoff ?? null) !== canonicalJson(record.handoff ?? null)) {
      throw new CheckpointError("CORRUPT_MANIFEST", "Checkpoint handoff mismatch");
    }
  } catch (error) {
    if (error instanceof CheckpointError) throw error;
    throw new CheckpointError("CORRUPT_MANIFEST", "Checkpoint handoff is invalid");
  }
  handoff = record.handoff;
  const staged = validateStringArray(value.staged, "staged paths", MAX_SNAPSHOT_PATHS);
  const unstaged = validateStringArray(value.unstaged, "unstaged paths", MAX_SNAPSHOT_PATHS);
  const untracked = validateStringArray(value.untracked, "untracked paths", MAX_SNAPSHOT_PATHS);
  for (const path of [...staged, ...unstaged, ...untracked]) validateRepoPath(path);
  const indexValue = value.index;
  if (!isRecord(indexValue) || typeof indexValue.captured !== "boolean") {
    throw new CheckpointError("CORRUPT_MANIFEST", "Invalid index entry in checkpoint manifest");
  }
  let index: SnapshotIndex;
  if (indexValue.captured) {
    const digest = validateRefDigest(indexValue.ref, indexValue.digest, indexValue.bytes);
    index = {
      captured: true,
      ref: refFor(digest),
      digest,
      bytes: indexValue.bytes as number,
    };
  } else {
    if (typeof indexValue.reason !== "string" || indexValue.reason.length === 0 ||
        indexValue.reason.length > 64 || CONTROL.test(indexValue.reason)) {
      throw new CheckpointError("CORRUPT_MANIFEST", "Invalid uncaptured index reason");
    }
    index = { captured: false, reason: indexValue.reason };
    if (!(value.unsafeRestore as boolean)) {
      throw new CheckpointError("CORRUPT_MANIFEST", "Uncaptured index must flag unsafe restore");
    }
  }
  const filesValue = value.files;
  if (!Array.isArray(filesValue) || filesValue.length > MAX_SNAPSHOT_PATHS) {
    throw new CheckpointError("CORRUPT_MANIFEST", "Invalid file manifest");
  }
  const files: SnapshotFileEntry[] = [];
  const seenPaths = new Set<string>();
  for (const entry of filesValue) {
    if (!isRecord(entry)) {
      throw new CheckpointError("CORRUPT_MANIFEST", "Invalid file entry in checkpoint manifest");
    }
    const path = validateRepoPath(entry.path);
    if (seenPaths.has(path)) {
      throw new CheckpointError("CORRUPT_MANIFEST", "Duplicate path in checkpoint manifest");
    }
    seenPaths.add(path);
    for (const flag of [entry.staged, entry.unstaged, entry.untracked]) {
      if (typeof flag !== "boolean") {
        throw new CheckpointError("CORRUPT_MANIFEST", "Invalid file flags in checkpoint manifest");
      }
    }
    const stagedContent = validateStagedContent(
      entry.stagedContent,
      entry.staged as boolean,
      value.unsafeRestore as boolean,
    );
    const stagedField = stagedContent === undefined ? {} : { stagedContent };
    if (entry.state === "captured") {
      const digest = validateRefDigest(entry.ref, entry.digest, entry.bytes);
      if (entry.mode !== undefined && (
        typeof entry.mode !== "number" || !Number.isSafeInteger(entry.mode) ||
        entry.mode < 0 || entry.mode > 0o7777
      )) {
        throw new CheckpointError("CORRUPT_MANIFEST", "Invalid file mode in checkpoint manifest");
      }
      files.push({
        path,
        staged: entry.staged as boolean,
        unstaged: entry.unstaged as boolean,
        untracked: entry.untracked as boolean,
        ...stagedField,
        state: "captured",
        ref: refFor(digest),
        digest,
        bytes: entry.bytes as number,
        ...(entry.mode === undefined ? {} : { mode: entry.mode as number }),
      });
    } else if (entry.state === "deleted") {
      files.push({
        path,
        staged: entry.staged as boolean,
        unstaged: entry.unstaged as boolean,
        untracked: entry.untracked as boolean,
        ...stagedField,
        state: "deleted",
      });
    } else if (entry.state === "uncaptured") {
      if (typeof entry.reason !== "string" || entry.reason.length === 0 ||
          entry.reason.length > 64 || CONTROL.test(entry.reason)) {
        throw new CheckpointError("CORRUPT_MANIFEST", "Invalid uncaptured file reason");
      }
      if (!(value.unsafeRestore as boolean)) {
        throw new CheckpointError("CORRUPT_MANIFEST", "Uncaptured file must flag unsafe restore");
      }
      files.push({
        path,
        staged: entry.staged as boolean,
        unstaged: entry.unstaged as boolean,
        untracked: entry.untracked as boolean,
        ...stagedField,
        state: "uncaptured",
        reason: entry.reason,
      });
    } else {
      throw new CheckpointError("CORRUPT_MANIFEST", "Invalid file state in checkpoint manifest");
    }
  }
  const uncapturedValue = value.uncaptured;
  if (!Array.isArray(uncapturedValue) || uncapturedValue.length > MAX_SNAPSHOT_PATHS) {
    throw new CheckpointError("CORRUPT_MANIFEST", "Invalid uncaptured list in checkpoint manifest");
  }
  const uncaptured: SnapshotUncaptured[] = [];
  for (const entry of uncapturedValue) {
    if (!isRecord(entry) || typeof entry.reason !== "string" || entry.reason.length === 0 ||
        entry.reason.length > 64 || CONTROL.test(entry.reason)) {
      throw new CheckpointError("CORRUPT_MANIFEST", "Invalid uncaptured entry in checkpoint manifest");
    }
    uncaptured.push({ path: validateRepoPath(entry.path), reason: entry.reason });
  }
  return {
    version: 1,
    checkpointId: record.checkpointId,
    workspaceId: record.workspaceId,
    loopId: record.loopId,
    runId: record.runId,
    taskId: record.taskId,
    attemptId: record.attemptId,
    leaseId: record.leaseId,
    epoch: record.epoch,
    kind: record.kind,
    project: {
      projectId: workspace.projectId,
      root: workspace.projectRoot,
      commonDir: workspace.commonDir,
    },
    baseSha: record.baseSha,
    headSha: record.headSha,
    branchRef: value.branchRef as string | null,
    index,
    staged,
    unstaged,
    untracked,
    files,
    uncaptured,
    pendingEffects: record.pendingEffects,
    handoff,
    unsafeRestore: record.unsafeRestore,
  };
}

function verifyManifestContent(
  home: string,
  manifest: CheckpointManifest,
): void {
  const blobs = createBlobStore(home, manifest.loopId);
  if (manifest.index.captured) {
    const digest = validateRefDigest(
      manifest.index.ref,
      manifest.index.digest,
      manifest.index.bytes,
    );
    blobs.read(digest, manifest.index.bytes);
  }
  for (const entry of manifest.files) {
    if (entry.state === "captured") {
      const digest = validateRefDigest(entry.ref, entry.digest, entry.bytes);
      blobs.read(digest, entry.bytes);
    }
    if (entry.stagedContent?.state === "captured") {
      const digest = validateRefDigest(
        entry.stagedContent.ref,
        entry.stagedContent.digest,
        entry.stagedContent.bytes,
      );
      blobs.read(digest, entry.stagedContent.bytes);
    }
  }
}

/**
 * Reads and verifies a committed checkpoint manifest and every referenced
 * content blob. Missing or tampered content fails closed.
 */
export function readCheckpoint(
  store: Store,
  homeInput: string,
  checkpointId: string,
): ReadCheckpointResult {
  try {
    assertSafeSegmentId(checkpointId, "checkpoint id");
  } catch {
    throw new CheckpointError("INVALID_INPUT", "Invalid checkpoint id");
  }
  const home = (() => {
    try {
      return validateRuntimeHome(homeInput);
    } catch (error) {
      throw scratchError(error, "INVALID_INPUT");
    }
  })();
  const record = store.getCheckpoint(checkpointId);
  if (record === undefined) {
    throw new CheckpointError("NOT_FOUND", "Checkpoint was not found");
  }
  validateManifestPathRecord(record);
  const workspace = store.getWorkspace(record.workspaceId);
  if (workspace === undefined) {
    throw new CheckpointError("CORRUPT_MANIFEST", "Checkpoint workspace is missing");
  }
  const raw = readOwnedFile(
    home,
    manifestSegments(record.loopId, record.checkpointId),
    MAX_MANIFEST_BYTES,
    "MISSING_MANIFEST",
    "CORRUPT_MANIFEST",
  );
  if (raw.length !== record.manifestBytes || sha256(raw) !== record.manifestDigest) {
    throw new CheckpointError("CORRUPT_MANIFEST", "Checkpoint manifest integrity check failed");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8")) as unknown;
  } catch {
    throw new CheckpointError("CORRUPT_MANIFEST", "Checkpoint manifest is not valid JSON");
  }
  const manifest = validateManifest(parsed, record, workspace);
  verifyManifestContent(home, manifest);
  return {
    checkpoint: record,
    manifest,
    restorable: !manifest.unsafeRestore,
  };
}

export function readActiveCheckpoint(
  store: Store,
  home: string,
  workspaceId: string,
): ReadCheckpointResult {
  let pointer: CheckpointPointer | undefined;
  try {
    pointer = store.getCheckpointPointer(workspaceId);
  } catch (error) {
    if (error instanceof StoreError && error.code === "INVALID_INPUT") {
      throw new CheckpointError("INVALID_INPUT", "Invalid workspace id");
    }
    throw error;
  }
  if (pointer === undefined) {
    throw new CheckpointError("NOT_FOUND", "Workspace has no committed checkpoint");
  }
  return readCheckpoint(store, home, pointer.checkpointId);
}

export function assertCheckpointRestorable(manifest: CheckpointManifest): void {
  if (manifest.unsafeRestore) {
    throw new CheckpointError(
      "UNSAFE_RESTORE",
      "Checkpoint contains uncaptured files and cannot be restored automatically",
    );
  }
}

export function readCheckpointContent(
  store: Store,
  homeInput: string,
  checkpointId: string,
  ref: string,
  options: { readonly maxBytes?: number } = {},
): Buffer {
  if (!isRecord(options) || Object.keys(options).some((key) => key !== "maxBytes")) {
    throw new CheckpointError("INVALID_INPUT", "Invalid checkpoint content options");
  }
  const maxBytes = options.maxBytes ?? MAX_CHECKPOINT_FILE_BYTES;
  if (
    typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 || maxBytes > MAX_CHECKPOINT_FILE_BYTES
  ) {
    throw new CheckpointError("INVALID_INPUT", "Invalid checkpoint content limit");
  }
  const read = readCheckpoint(store, homeInput, checkpointId);
  const match = REF.exec(ref);
  if (match === null) throw new CheckpointError("INVALID_INPUT", "Invalid content reference");
  const digest = match[1]!;
  const allowed = new Set<string>();
  if (read.manifest.index.captured && read.manifest.index.ref !== undefined) {
    allowed.add(read.manifest.index.ref);
  }
  for (const file of read.manifest.files) {
    if (file.state === "captured" && file.ref !== undefined) allowed.add(file.ref);
    if (file.stagedContent?.state === "captured" && file.stagedContent.ref !== undefined) {
      allowed.add(file.stagedContent.ref);
    }
  }
  if (!allowed.has(ref)) {
    throw new CheckpointError("INVALID_INPUT", "Content reference is not part of the checkpoint");
  }
  let home: string;
  try {
    home = validateRuntimeHome(homeInput);
  } catch (error) {
    throw scratchError(error, "INVALID_INPUT");
  }
  const blobs = createBlobStore(home, read.manifest.loopId);
  const bytes = blobs.read(digest, undefined, MAX_CHECKPOINT_FILE_BYTES);
  if (bytes.length > maxBytes) {
    throw new CheckpointError("TOO_LARGE", "Checkpoint content exceeds the read limit");
  }
  return bytes;
}

function stageManifest(
  home: string,
  loopId: string,
  checkpointId: string,
  manifest: CheckpointManifest,
): { readonly bytes: Buffer; readonly digest: string; readonly path: string } {
  const bytes = Buffer.from(JSON.stringify(manifest), "utf8");
  if (bytes.length > MAX_MANIFEST_BYTES) {
    throw new CheckpointError("TOO_LARGE", "Checkpoint manifest is too large");
  }
  const digest = sha256(bytes);
  writeManifest(home, loopId, checkpointId, bytes);
  return { bytes, digest, path: manifestRelativePath(loopId, checkpointId) };
}

/**
 * Captures and commits a checkpoint. File staging happens outside SQLite; the
 * pointer, handoff, optional usage reconciliation and task transition commit
 * atomically afterwards. Stale authority is rejected before and inside commit.
 */
export async function writeCheckpoint(
  store: Store,
  homeInput: string,
  input: WriteCheckpointInput,
): Promise<WriteCheckpointResult> {
  const record = assertInputObject(input);
  for (const key of ["checkpointId", "workspaceId", "attemptId", "leaseId", "epoch"]) {
    if (!Object.hasOwn(record, key)) throw new CheckpointError("INVALID_INPUT", `Missing ${key}`);
  }
  try {
    assertSafeSegmentId(record.checkpointId, "checkpoint id");
    assertSafeSegmentId(record.workspaceId, "workspace id");
  } catch (error) {
    throw scratchError(error, "INVALID_INPUT");
  }
  const identifier = /^[A-Za-z0-9._:-]{1,128}$/;
  if (
    typeof record.attemptId !== "string" || record.attemptId === "." ||
    record.attemptId === ".." || !identifier.test(record.attemptId) ||
    typeof record.leaseId !== "string" || record.leaseId === "." ||
    record.leaseId === ".." || !identifier.test(record.leaseId)
  ) {
    throw new CheckpointError("INVALID_INPUT", "Invalid attempt or lease id");
  }
  if (
    typeof record.epoch !== "number" || !Number.isSafeInteger(record.epoch) || record.epoch < 1
  ) {
    throw new CheckpointError("INVALID_INPUT", "Invalid checkpoint epoch");
  }
  const checkpointId = record.checkpointId as string;
  const workspaceId = record.workspaceId as string;
  const attemptId = record.attemptId;
  const leaseId = record.leaseId;
  const epoch = record.epoch;
  const expectedRevision = record.expectedRevision === undefined
    ? undefined
    : record.expectedRevision;
  if (
    expectedRevision !== undefined &&
    (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0)
  ) {
    throw new CheckpointError("INVALID_INPUT", "Invalid expected revision");
  }
  const kindInput = record.kind === undefined ? "checkpoint" : record.kind;
  if (kindInput !== "baseline" && kindInput !== "checkpoint") {
    throw new CheckpointError("INVALID_INPUT", "Invalid checkpoint kind");
  }
  const kind = kindInput;
  let handoff: CheckpointHandoff | null;
  let pendingEffects: readonly string[];
  try {
    handoff = normalizeCheckpointHandoff(record.handoff);
    pendingEffects = normalizePendingEffects(record.pendingEffects);
  } catch (error) {
    if (error instanceof StorageInputError) {
      throw new CheckpointError("HANDOFF_INVALID", error.message, { cause: error });
    }
    throw error;
  }
  const normalizedUsage = normalizeUsageRequest(record.usage);
  const usage = normalizedUsage.commit;
  const taskStatus = record.taskStatus;
  if (taskStatus !== undefined && (
    typeof taskStatus !== "string" || !TASK_STATUSES.has(taskStatus as TaskStatus)
  )) {
    throw new CheckpointError("INVALID_INPUT", "Invalid task status");
  }
  let requestDigest: string;
  try {
    requestDigest = sha256(Buffer.from(canonicalJson({
      version: 1,
      checkpointId,
      workspaceId,
      attemptId,
      leaseId,
      epoch,
      kind,
      expectedRevision: expectedRevision ?? null,
      handoff,
      pendingEffects,
      usage: normalizedUsage.identity,
      taskStatus: taskStatus ?? null,
    }), "utf8"));
  } catch (error) {
    throw new CheckpointError(
      "INVALID_INPUT",
      error instanceof Error ? error.message : "Invalid checkpoint request",
      { cause: error },
    );
  }
  const home = (() => {
    try {
      return validateRuntimeHome(homeInput);
    } catch (error) {
      throw scratchError(error, "INVALID_INPUT");
    }
  })();
  const existing = store.getCheckpoint(checkpointId);
  if (existing !== undefined) {
    if (
      existing.requestDigest !== requestDigest ||
      existing.workspaceId !== workspaceId || existing.attemptId !== attemptId ||
      existing.leaseId !== leaseId || existing.epoch !== epoch || existing.kind !== kind
    ) {
      throw new CheckpointError("CONFLICT", "Checkpoint id was used with a different request");
    }
    const read = readCheckpoint(store, home, checkpointId);
    const pointer: CheckpointPointer = {
      workspaceId: existing.workspaceId,
      checkpointId: existing.checkpointId,
      updatedAt: existing.createdAt,
    };
    return { ...read, pointer, replayed: true };
  }
  const workspace = store.getWorkspace(workspaceId);
  if (workspace === undefined) {
    throw new CheckpointError("NOT_FOUND", "Workspace was not found");
  }
  if (workspace.status !== "ready") {
    throw new CheckpointError("WORKSPACE_NOT_READY", "Workspace is not ready");
  }
  const authority = requireAuthority(store, workspace, {
    attemptId,
    leaseId,
    epoch,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
  });
  const expectedWorktree = join(home, "runs", workspace.loopId, "worktrees", workspace.workspaceId);
  if (workspace.worktreePath !== expectedWorktree) {
    throw new CheckpointError("UNSAFE_PATH", "Workspace worktree is outside the owned home");
  }
  try {
    checkOwnedDirectoryPath(home, ["runs", workspace.loopId, "worktrees", workspace.workspaceId]);
  } catch (error) {
    throw scratchError(error, "UNSAFE_PATH");
  }
  if (usage !== undefined) {
    for (const entry of usage) {
      if (!isRecord(entry)) {
        throw new CheckpointError("INVALID_INPUT", "Invalid usage settlement");
      }
      if (
        entry.loopId !== workspace.loopId || entry.attemptId !== authority.attempt.attemptId ||
        entry.epoch !== epoch
      ) {
        throw new CheckpointError("STALE_AUTHORITY", "Usage does not match checkpoint authority");
      }
    }
  }
  const blobs = createBlobStore(home, workspace.loopId);
  let snapshot;
  try {
    snapshot = await captureWorkspaceSnapshot(workspace.worktreePath, {
      writeBlob: (bytes) => blobs.write(bytes),
    });
  } catch (error) {
    if (error instanceof CheckpointError) throw error;
    if (error instanceof SnapshotError) {
      throw new CheckpointError("SNAPSHOT_FAILED", error.message, { cause: error });
    }
    throw new CheckpointError("SNAPSHOT_FAILED", "Failed to capture workspace snapshot", {
      cause: error,
    });
  }
  if (
    snapshot.projectId !== workspace.projectId ||
    snapshot.commonDir !== workspace.commonDir ||
    snapshot.branchRef !== workspace.branchRef
  ) {
    throw new CheckpointError("WRONG_WORKSPACE", "Worktree does not match its owned workspace");
  }
  const manifest: CheckpointManifest = {
    version: 1,
    checkpointId,
    workspaceId,
    loopId: workspace.loopId,
    runId: workspace.runId,
    taskId: authority.task.taskId,
    attemptId,
    leaseId,
    epoch,
    kind,
    project: {
      projectId: workspace.projectId,
      root: workspace.projectRoot,
      commonDir: workspace.commonDir,
    },
    baseSha: workspace.baseSha,
    headSha: snapshot.headSha,
    branchRef: snapshot.branchRef,
    index: snapshot.index,
    staged: snapshot.staged,
    unstaged: snapshot.unstaged,
    untracked: snapshot.untracked,
    files: snapshot.files,
    uncaptured: snapshot.uncaptured,
    pendingEffects,
    handoff,
    unsafeRestore: snapshot.unsafeRestore,
  };
  const staged = stageManifest(home, workspace.loopId, checkpointId, manifest);
  const commitInput: CommitCheckpointInput = {
    checkpointId,
    workspaceId,
    attemptId,
    leaseId,
    epoch,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    kind,
    baseSha: workspace.baseSha,
    headSha: snapshot.headSha,
    manifestPath: staged.path,
    manifestDigest: staged.digest,
    manifestBytes: staged.bytes.length,
    requestDigest,
    handoff,
    pendingEffects,
    unsafeRestore: snapshot.unsafeRestore,
    ...(usage === undefined ? {} : { usage }),
    ...(taskStatus === undefined ? {} : { taskStatus: taskStatus as TaskStatus }),
  };
  const payload = {
    checkpointId,
    workspaceId,
    attemptId,
    leaseId,
    epoch,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    kind,
    baseSha: workspace.baseSha,
    headSha: snapshot.headSha,
    manifestPath: staged.path,
    manifestDigest: staged.digest,
    manifestBytes: staged.bytes.length,
    requestDigest,
    pendingEffects,
    unsafeRestore: snapshot.unsafeRestore,
    ...(usage === undefined ? {} : { usage }),
    ...(taskStatus === undefined ? {} : { taskStatus }),
  };
  let result;
  try {
    result = store.applyOnce(
      "checkpoint",
      checkpointId,
      payload,
      (context) => context.commitCheckpoint(commitInput),
    );
  } catch (error) {
    if (error instanceof StoreError && error.code === "CONFLICT") {
      throw new CheckpointError("CONFLICT", error.message, { cause: error });
    }
    if (error instanceof StoreError && error.code === "INVALID_INPUT") {
      throw new CheckpointError("REJECTED", error.message, { cause: error });
    }
    throw error;
  }
  return {
    checkpoint: result.result.checkpoint,
    manifest,
    pointer: result.result.pointer,
    restorable: !manifest.unsafeRestore,
    replayed: result.replayed,
  };
}
