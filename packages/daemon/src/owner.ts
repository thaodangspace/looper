import {
  closeSync, constants, fstatSync, lstatSync, openSync, realpathSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type DaemonErrorCode =
  | "INVALID_CONFIG"
  | "UNSAFE_HOME"
  | "UNSAFE_PERMISSIONS"
  | "OWNER_BUSY"
  | "OWNER_FAILED"
  | "SOCKET_PATH_TOO_LONG"
  | "UNSAFE_SOCKET_PATH"
  | "LIVE_SOCKET"
  | "SOCKET_PREPARE_FAILED"
  | "STORE_SCHEMA_NEWER"
  | "STORE_MIGRATION_FAILED"
  | "STORE_FAILED"
  | "RECOVERY_FAILED"
  | "LISTEN_FAILED"
  | "ABORTED"
  | "INTERNAL";

export class DaemonError extends Error {
  constructor(
    readonly code: DaemonErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "DaemonError";
  }
}

export const OWNER_LOCK_FILE = "looper.lock";
export const SOCKET_FILE = "looper.sock";
// Same byte length as SOCKET_FILE so socket path limits stay unchanged.
export const STAGING_SOCKET_FILE = ".looper.tmp";

// Keep the limit conservative across macOS (104-byte sun_path) and Linux.
const SOCKET_PATH_MAX_BYTES = 103;
// Tiny SQLite retry handles transient lock-initialization races while staying fast.
const OWNER_BUSY_TIMEOUT_MS = 50;

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

export function assertPrivateHome(home: string): string {
  if (typeof home !== "string" || !isAbsolute(home) || home.includes("\0")) {
    throw new DaemonError("UNSAFE_HOME", "Home must be an absolute path");
  }
  let stat;
  try {
    stat = lstatSync(home);
  } catch {
    throw new DaemonError("UNSAFE_HOME", "Home directory is unavailable");
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new DaemonError("UNSAFE_HOME", "Home must be a real directory");
  }
  const uid = currentUid();
  if (uid !== undefined && stat.uid !== uid) {
    throw new DaemonError("UNSAFE_HOME", "Home must be owned by the current user");
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new DaemonError("UNSAFE_PERMISSIONS", "Home directory must be owner-only");
  }
  let canonical: string;
  try {
    canonical = realpathSync.native(home);
  } catch {
    throw new DaemonError("UNSAFE_HOME", "Home directory is unavailable");
  }
  if (canonical !== home) {
    throw new DaemonError("UNSAFE_HOME", "Home path must be canonical");
  }
  return home;
}

export function socketPathFor(home: string): string {
  return join(home, SOCKET_FILE);
}

export function stagingSocketPathFor(home: string): string {
  return join(home, STAGING_SOCKET_FILE);
}

export function assertSocketPathLength(socketPath: string): void {
  if (Buffer.byteLength(socketPath, "utf8") > SOCKET_PATH_MAX_BYTES) {
    throw new DaemonError("SOCKET_PATH_TOO_LONG", "Unix socket path exceeds platform limit");
  }
}

function ensureLockFile(lockPath: string): void {
  const uid = currentUid();
  const verify = (stat: { isFile(): boolean; isSymbolicLink(): boolean; uid: number; mode: number }): void => {
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new DaemonError("UNSAFE_PERMISSIONS", "Ownership lock must be a regular file");
    }
    if (uid !== undefined && stat.uid !== uid) {
      throw new DaemonError("UNSAFE_PERMISSIONS", "Ownership lock has the wrong owner");
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new DaemonError("UNSAFE_PERMISSIONS", "Ownership lock must be owner-only");
    }
  };
  let existing;
  try {
    existing = lstatSync(lockPath, { throwIfNoEntry: false });
  } catch {
    throw new DaemonError("OWNER_FAILED", "Unable to inspect ownership lock");
  }
  if (existing !== undefined) {
    verify(existing);
    return;
  }
  let fd: number;
  try {
    fd = openSync(
      lockPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      // Another contender created it first; inspect and let the database lock decide.
      try {
        const raced = lstatSync(lockPath);
        verify(raced);
        return;
      } catch (inner) {
        if (inner instanceof DaemonError) throw inner;
        throw new DaemonError("OWNER_FAILED", "Unable to inspect ownership lock");
      }
    }
    throw new DaemonError("OWNER_FAILED", "Unable to create ownership lock");
  }
  try {
    verify(fstatSync(fd));
  } finally {
    closeSync(fd);
  }
}

function isBusyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { errcode?: unknown; message?: unknown };
  if (record.errcode === 5 || record.errcode === 6) return true;
  return typeof record.message === "string" && /locked|busy/i.test(record.message);
}

export interface HomeOwnership {
  readonly home: string;
  readonly lockPath: string;
  release(): void;
}

/**
 * Kernel-held exclusive ownership via a SQLite write transaction on the
 * private lock file. Process death releases the POSIX lock without cleanup.
 */
export function acquireHomeOwnership(home: string): HomeOwnership {
  const canonicalHome = assertPrivateHome(home);
  const lockPath = join(canonicalHome, OWNER_LOCK_FILE);
  ensureLockFile(lockPath);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(lockPath);
  } catch {
    throw new DaemonError("OWNER_FAILED", "Unable to open ownership lock");
  }
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    try {
      if (db.isTransaction) db.exec("ROLLBACK");
    } catch {
      // Closing the connection still releases the OS lock.
    }
    try {
      db.close();
    } catch {
      // Release is idempotent and must not hide the original outcome.
    }
  };
  try {
    db.exec(`PRAGMA busy_timeout = ${OWNER_BUSY_TIMEOUT_MS}`);
    db.exec("BEGIN EXCLUSIVE");
    db.exec(
      "CREATE TABLE IF NOT EXISTS owner (singleton INTEGER PRIMARY KEY CHECK (singleton = 1)) STRICT",
    );
    db.exec("INSERT OR REPLACE INTO owner (singleton) VALUES (1)");
  } catch (error) {
    release();
    if (isBusyError(error)) {
      throw new DaemonError("OWNER_BUSY", "Another daemon owns this home");
    }
    throw new DaemonError("OWNER_FAILED", "Unable to acquire home ownership");
  }
  return { home: canonicalHome, lockPath, release };
}
