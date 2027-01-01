import { fork, spawnSync, type ChildProcess } from "node:child_process";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_WORKER_HEARTBEAT_INTERVAL_MS,
  MAX_WORKER_HANDOFFS,
  MAX_WORKER_MESSAGE_BYTES,
  MAX_WORKER_OBSERVATIONS,
  MAX_WORKER_USAGE_REPORTS,
  ProtocolError,
  WorkerMessageGate,
  encodeWorkerMessage,
  identifierSchema,
  validateWorkerAssignment,
  workerAbortReasonSchema,
  type ParentToWorkerMessage,
  type WorkerAbortReason,
  type WorkerAssignment,
  type WorkerHandoffMessage,
  type WorkerObservation,
  type WorkerObservationMessage,
  type WorkerSettledClaim,
  type WorkerUsageMessage,
} from "@looper/protocol";
import {
  DEFAULT_ABORT_GRACE_MS,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  DEFAULT_TERMINATION_TIMEOUT_MS,
  HeartbeatDeadline,
  MAX_DEADLINE_MS,
  MonotonicDeadline,
  defaultMonotonicClock,
  validateDurationMs,
} from "./deadlines.js";

const MANIFEST_FILE = "build-manifest.json";
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_PACKAGE_BYTES = 16 * 1024;
const EXPECTED_CLI_PACKAGE = "@looper/cli";
const EXPECTED_DAEMON_PACKAGE = "@looper/daemon";
const EXPECTED_WORKER_PACKAGE = "@looper/worker";
const EXPECTED_DAEMON_DIR = "daemon";
const EXPECTED_WORKER_DIR = "worker";
const EXPECTED_CLI_DIR = "cli";
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const DISCONNECT_EXIT_GRACE_MS = 50;
const GROUP_POLL_INTERVAL_MS = 10;

export type WorkerErrorReason =
  | "INVALID_INPUT"
  | "MANIFEST_INVALID"
  | "MISSING_WORKER"
  | "ENTRY_UNSAFE"
  | "SPAWN_FAILED";

export class WorkerError extends Error {
  constructor(
    readonly reason: WorkerErrorReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "WorkerError";
  }
}

export interface WorkerEnvironment {
  readonly home: string;
  readonly tmpdir?: string;
  readonly path?: string;
  readonly lang?: string;
}

export interface ForkWorkerOptions {
  readonly workerId: string;
  readonly assignment: WorkerAssignment;
  readonly environment: WorkerEnvironment;
  readonly handshakeTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly heartbeatTimeoutMs?: number;
  readonly deadlineMs?: number;
  readonly abortGraceMs?: number;
  readonly terminationTimeoutMs?: number;
  readonly onEvent?: (event: WorkerLifecycleEvent) => void;
}

export type WorkerSettlementReason =
  | "worker_settled"
  | "worker_exited"
  | "aborted"
  | "deadline_exceeded"
  | "heartbeat_timeout"
  | "handshake_timeout"
  | "protocol_violation"
  | "ipc_lost"
  | "spawn_failed";

export interface WorkerExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/**
 * Daemon-computed terminal result. `reason` is fixed once by daemon-observed
 * lifecycle facts: worker `settled` claims, late frames and exit codes never
 * change it. `safeForNextWriter` is true only after confirmed exit/cleanup;
 * otherwise the attempt is fenced/quarantined and must block a successor.
 */
export interface WorkerSettlement {
  readonly workerId: string;
  readonly assignmentId: string;
  readonly attemptId: string;
  readonly epoch: number;
  readonly reason: WorkerSettlementReason;
  readonly abortReason?: WorkerAbortReason;
  readonly adapter?: string;
  readonly spawned: boolean;
  readonly exitConfirmed: boolean;
  readonly exit: WorkerExitInfo | null;
  readonly containment: "confirmed" | "fenced_quarantine";
  readonly safeForNextWriter: boolean;
  readonly claim?: WorkerSettledClaim;
  readonly observations: readonly WorkerObservation[];
  readonly usage: readonly WorkerUsageMessage[];
  readonly handoff: WorkerHandoffMessage | null;
  readonly heartbeatCount: number;
  readonly duplicatesIgnored: number;
  readonly lateMessagesIgnored: number;
  readonly duplicateSettlementsIgnored: number;
  readonly lateUsage: readonly WorkerUsageMessage[];
  readonly lateHandoffs: readonly WorkerHandoffMessage[];
  readonly lateCompletionsIgnored: number;
}

export type WorkerLifecycleEvent =
  | { readonly type: "worker.spawned"; readonly workerId: string; readonly pid: number }
  | { readonly type: "worker.ready"; readonly workerId: string; readonly adapter: string }
  | {
    readonly type: "worker.assigned"; readonly workerId: string;
    readonly assignmentId: string; readonly attemptId: string; readonly epoch: number;
  }
  | {
    readonly type: "worker.abort"; readonly workerId: string;
    readonly reason: WorkerAbortReason; readonly cooperative: boolean;
  }
  | { readonly type: "worker.hard_kill"; readonly workerId: string }
  | {
    readonly type: "worker.exit"; readonly workerId: string;
    readonly code: number | null; readonly signal: NodeJS.Signals | null;
  }
  | {
    readonly type: "worker.late_message"; readonly workerId: string;
    readonly kind: "usage" | "handoff" | "settled" | "heartbeat" | "observation"
      | "ready" | "invalid" | "other";
    readonly retained: boolean;
  }
  | { readonly type: "worker.settled"; readonly settlement: WorkerSettlement };

export interface ForkedWorker {
  readonly workerId: string;
  readonly assignment: WorkerAssignment;
  readonly pid: number | undefined;
  readonly settled: Promise<WorkerSettlement>;
  abort(reason?: WorkerAbortReason): void;
  dispose(): Promise<WorkerSettlement>;
}

export interface ProcessOwnership {
  readonly pid: number;
  readonly pgid: number;
  readonly startToken: string;
}

export type OwnedGroupState = "owned" | "gone" | "uncertain";

interface ProcessTableEntry {
  readonly pid: number;
  readonly pgid: number;
  readonly startToken: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertKeys(value: unknown, label: string, allowed: readonly string[]): Record<string, unknown> {
  if (!isRecord(value)) throw new WorkerError("INVALID_INPUT", `Invalid ${label}`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new WorkerError("INVALID_INPUT", `Invalid ${label}`);
  }
  return value;
}

function readBoundedRegularFile(
  file: string,
  maxBytes: number,
  label: string,
  reason: WorkerErrorReason,
): string {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new WorkerError(reason, `Unable to read ${label}`);
  }
  try {
    let stat;
    try {
      stat = fstatSync(fd);
    } catch {
      throw new WorkerError(reason, `Unable to inspect ${label}`);
    }
    if (!stat.isFile() || (stat.mode & 0o022) !== 0 || stat.size > maxBytes) {
      throw new WorkerError(reason, `Unsafe ${label}`);
    }
    const bytes = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      let count: number;
      try {
        count = readSync(fd, bytes, size, bytes.length - size, null);
      } catch {
        throw new WorkerError(reason, `Unable to read ${label}`);
      }
      if (count === 0) break;
      size += count;
    }
    if (size > maxBytes) throw new WorkerError(reason, `${label} is too large`);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
    } catch {
      throw new WorkerError(reason, `Invalid UTF-8 in ${label}`);
    }
  } finally {
    try {
      closeSync(fd);
    } catch {
      // The descriptor is closing anyway.
    }
  }
}

function readJsonFile(
  file: string,
  maxBytes: number,
  label: string,
  reason: WorkerErrorReason,
): unknown {
  const text = readBoundedRegularFile(file, maxBytes, label, reason);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new WorkerError(reason, `Invalid JSON in ${label}`);
  }
}

function readPackageIdentity(
  packageDir: string,
  label: string,
): { readonly name: string; readonly version: string } {
  const value = readJsonFile(
    join(packageDir, "package.json"),
    MAX_PACKAGE_BYTES,
    `${label} package identity`,
    "MANIFEST_INVALID",
  );
  if (!isRecord(value)) throw new WorkerError("MANIFEST_INVALID", `Invalid ${label} package identity`);
  const name = value.name;
  const version = value.version;
  if (
    typeof name !== "string" || name.length === 0 || name.length > 128 ||
    typeof version !== "string" || !VERSION.test(version)
  ) {
    throw new WorkerError("MANIFEST_INVALID", `Invalid ${label} package identity`);
  }
  return { name, version };
}

interface ManifestEntry {
  readonly name: string;
  readonly version: string;
  readonly path: string;
}

interface BuildManifest {
  readonly manifestVersion: 1;
  readonly version: string;
  readonly entries: {
    readonly cli: ManifestEntry;
    readonly daemon: ManifestEntry;
    readonly worker: ManifestEntry;
  };
}

function parseManifestEntry(value: unknown, label: string): ManifestEntry {
  if (!isRecord(value)) throw new WorkerError("MANIFEST_INVALID", `Invalid ${label} manifest entry`);
  for (const key of Object.keys(value)) {
    if (!["name", "version", "path"].includes(key)) {
      throw new WorkerError("MANIFEST_INVALID", `Invalid ${label} manifest entry`);
    }
  }
  const { name, version, path } = value;
  if (
    typeof name !== "string" || !/^@looper\/[a-z-]+$/.test(name) ||
    typeof version !== "string" || !VERSION.test(version) ||
    typeof path !== "string" || path.length === 0 || path.length > 512 ||
    path.includes("\0") || isAbsolute(path) || path.includes("\\") ||
    CONTROL.test(path) ||
    path.split("/").some((segment) => segment === "" || segment === ".")
  ) {
    throw new WorkerError("MANIFEST_INVALID", `Invalid ${label} manifest entry`);
  }
  return { name, version, path };
}

function readBuildManifest(manifestDir: string): BuildManifest {
  const raw = readJsonFile(
    join(manifestDir, MANIFEST_FILE),
    MAX_MANIFEST_BYTES,
    "build manifest",
    "MANIFEST_INVALID",
  );
  if (!isRecord(raw)) throw new WorkerError("MANIFEST_INVALID", "Invalid build manifest");
  for (const key of Object.keys(raw)) {
    if (!["manifestVersion", "version", "entries"].includes(key)) {
      throw new WorkerError("MANIFEST_INVALID", "Invalid build manifest");
    }
  }
  if (
    raw.manifestVersion !== 1 ||
    typeof raw.version !== "string" || !VERSION.test(raw.version) ||
    !isRecord(raw.entries)
  ) {
    throw new WorkerError("MANIFEST_INVALID", "Invalid build manifest");
  }
  for (const key of Object.keys(raw.entries)) {
    if (key !== "cli" && key !== "daemon" && key !== "worker") {
      throw new WorkerError("MANIFEST_INVALID", "Invalid build manifest entry");
    }
  }
  const cli = parseManifestEntry(raw.entries.cli, "cli");
  const daemon = parseManifestEntry(raw.entries.daemon, "daemon");
  if (raw.entries.worker === undefined) {
    throw new WorkerError("MISSING_WORKER", "Worker manifest entry is missing");
  }
  const worker = parseManifestEntry(raw.entries.worker, "worker");
  if (
    cli.version !== raw.version || daemon.version !== raw.version ||
    worker.version !== raw.version ||
    cli.name === daemon.name || cli.name === worker.name || daemon.name === worker.name ||
    cli.path === daemon.path || cli.path === worker.path || daemon.path === worker.path
  ) {
    throw new WorkerError("MANIFEST_INVALID", "Invalid build manifest entries");
  }
  return { manifestVersion: 1, version: raw.version, entries: { cli, daemon, worker } };
}

function resolveExpectedEntry(
  entry: ManifestEntry,
  manifestDir: string,
  expected: { readonly name: string; readonly version: string; readonly path: string },
): string {
  if (entry.name !== expected.name || entry.version !== expected.version) {
    throw new WorkerError("MANIFEST_INVALID", "Manifest entry identity mismatch");
  }
  const portableRelative = relative(manifestDir, expected.path).split(sep).join("/");
  if (entry.path !== portableRelative) {
    throw new WorkerError("MANIFEST_INVALID", "Manifest entry path mismatch");
  }
  let stat;
  try {
    stat = lstatSync(expected.path);
  } catch {
    throw new WorkerError("ENTRY_UNSAFE", "Build entry is missing");
  }
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o022) !== 0) {
    throw new WorkerError("ENTRY_UNSAFE", "Unsafe build entry");
  }
  let real: string;
  try {
    real = realpathSync.native(expected.path);
  } catch {
    throw new WorkerError("ENTRY_UNSAFE", "Unable to verify build entry");
  }
  if (real !== expected.path) {
    throw new WorkerError("ENTRY_UNSAFE", "Redirected build entry");
  }
  return real;
}

/**
 * Resolves and validates the installed worker executable from the versioned
 * build manifest adjacent to the daemon distribution. Independent of the CLI.
 */
export function resolveInstalledWorkerEntry(): string {
  let modulePath: string;
  try {
    modulePath = realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    throw new WorkerError("MANIFEST_INVALID", "Unable to locate daemon installation");
  }
  const distDir = dirname(modulePath);
  const daemonDir = dirname(distDir);
  const packagesDir = dirname(daemonDir);
  if (
    basename(distDir) !== "dist" || basename(daemonDir) !== EXPECTED_DAEMON_DIR ||
    basename(packagesDir) !== "packages"
  ) {
    throw new WorkerError("MANIFEST_INVALID", "Unexpected daemon installation layout");
  }
  const manifestDir = join(packagesDir, EXPECTED_CLI_DIR, "dist");
  const manifest = readBuildManifest(manifestDir);
  const cliIdentity = readPackageIdentity(join(packagesDir, EXPECTED_CLI_DIR), "CLI");
  if (cliIdentity.name !== EXPECTED_CLI_PACKAGE || cliIdentity.version !== manifest.version) {
    throw new WorkerError("MANIFEST_INVALID", "CLI package identity mismatch");
  }
  const daemonIdentity = readPackageIdentity(join(packagesDir, EXPECTED_DAEMON_DIR), "daemon");
  if (
    daemonIdentity.name !== EXPECTED_DAEMON_PACKAGE ||
    daemonIdentity.version !== manifest.version
  ) {
    throw new WorkerError("MANIFEST_INVALID", "Daemon package identity mismatch");
  }
  const workerIdentity = readPackageIdentity(join(packagesDir, EXPECTED_WORKER_DIR), "worker");
  if (
    workerIdentity.name !== EXPECTED_WORKER_PACKAGE ||
    workerIdentity.version !== manifest.version
  ) {
    throw new WorkerError("MANIFEST_INVALID", "Worker package identity mismatch");
  }
  const expectedCli = join(manifestDir, "main.js");
  const expectedDaemon = join(packagesDir, EXPECTED_DAEMON_DIR, "dist", "main.js");
  const expectedWorker = join(packagesDir, EXPECTED_WORKER_DIR, "dist", "main.js");
  resolveExpectedEntry(manifest.entries.cli, manifestDir, {
    name: EXPECTED_CLI_PACKAGE, version: manifest.version, path: expectedCli,
  });
  resolveExpectedEntry(manifest.entries.daemon, manifestDir, {
    name: EXPECTED_DAEMON_PACKAGE, version: manifest.version, path: expectedDaemon,
  });
  return resolveExpectedEntry(manifest.entries.worker, manifestDir, {
    name: EXPECTED_WORKER_PACKAGE, version: manifest.version, path: expectedWorker,
  });
}

function readProcessTable(): ProcessTableEntry[] | null {
  for (const binary of ["/bin/ps", "/usr/bin/ps"]) {
    let result;
    try {
      result = spawnSync(binary, ["-eo", "pid=,pgid=,lstart="], {
        encoding: "utf8",
        env: { LC_ALL: "C", PATH: "/usr/bin:/bin" },
        maxBuffer: 1024 * 1024,
        timeout: 2_000,
      });
    } catch {
      continue;
    }
    if (result.error !== undefined || result.status !== 0 || typeof result.stdout !== "string") {
      continue;
    }
    const entries: ProcessTableEntry[] = [];
    let valid = true;
    for (const line of result.stdout.split("\n")) {
      if (line.trim() === "") continue;
      const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      if (match === null) {
        valid = false;
        break;
      }
      const pid = Number(match[1]);
      const pgid = Number(match[2]);
      const startToken = match[3]!.trim();
      if (
        !Number.isSafeInteger(pid) || pid < 1 || !Number.isSafeInteger(pgid) || pgid < 1 ||
        startToken.length === 0 || startToken.length > 128
      ) {
        valid = false;
        break;
      }
      entries.push({ pid, pgid, startToken });
    }
    if (valid) return entries;
  }
  return null;
}

function validateOwnership(value: unknown): ProcessOwnership {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => key !== "pid" && key !== "pgid" && key !== "startToken")
  ) {
    throw new TypeError("Invalid process ownership record");
  }
  const { pid, pgid, startToken } = value;
  if (
    typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1 ||
    typeof pgid !== "number" || !Number.isSafeInteger(pgid) || pgid < 1 ||
    typeof startToken !== "string" || startToken.length === 0 || startToken.length > 128 ||
    CONTROL.test(startToken)
  ) {
    throw new TypeError("Invalid process ownership record");
  }
  return { pid, pgid, startToken };
}

/** Captures OS-backed identity for a process group leader. */
function ownProcessGroup(table: readonly ProcessTableEntry[]): number | undefined {
  return table.find((entry) => entry.pid === process.pid)?.pgid;
}

function isDedicatedGroupRecord(
  record: ProcessOwnership,
  table: readonly ProcessTableEntry[],
): boolean {
  if (record.pid !== record.pgid || record.pid <= 1 || record.pid === process.pid) {
    return false;
  }
  const ownGroup = ownProcessGroup(table);
  return ownGroup !== undefined && record.pgid !== ownGroup;
}

export function captureOwnedProcessGroup(pid: number): ProcessOwnership | null {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new TypeError("Invalid process id");
  if (pid <= 1) return null;
  const table = readProcessTable();
  if (table === null) return null;
  const entry = table.find((item) => item.pid === pid);
  if (entry === undefined) return null;
  if (entry.pid !== entry.pgid || entry.pid <= 1 || entry.pid === process.pid) {
    return null;
  }
  const ownGroup = ownProcessGroup(table);
  if (ownGroup === undefined || entry.pgid === ownGroup) return null;
  return { pid: entry.pid, pgid: entry.pgid, startToken: entry.startToken };
}

/** Verifies a dedicated leader identity before any signal is sent. */
export function inspectOwnedProcessGroup(ownership: ProcessOwnership): OwnedGroupState {
  let record: ProcessOwnership;
  try {
    record = validateOwnership(ownership);
  } catch {
    return "uncertain";
  }
  const table = readProcessTable();
  if (table === null) return "uncertain";
  if (!isDedicatedGroupRecord(record, table)) return "uncertain";
  const leader = table.find((entry) => entry.pid === record.pid);
  if (leader !== undefined) {
    if (leader.pgid !== record.pgid || leader.startToken !== record.startToken) {
      return "uncertain";
    }
    return "owned";
  }
  if (table.some((entry) => entry.pgid === record.pgid)) {
    return "uncertain";
  }
  return "gone";
}

/**
 * Read-only scan used only after a leader exits without a captured
 * ownership record (for example a very short-lived check whose leader
 * exited before the first process-table capture). Returns true when any
 * process still sits in `pgid`, false when the scan proves the group is
 * empty at that instant, and null when no safe determination is possible.
 * This never signals: presence of members is not proof they are the
 * leader's descendants, so callers must not signal by this ID alone.
 */
export function processGroupHasMembers(pgid: number): boolean | null {
  if (!Number.isSafeInteger(pgid) || pgid < 2) return null;
  const table = readProcessTable();
  if (table === null) return null;
  const ownGroup = ownProcessGroup(table);
  if (ownGroup === undefined || pgid === ownGroup) return null;
  return table.some((entry) => entry.pgid === pgid);
}

/**
 * Signals an owned process group only after verifying the leader identity.
 * PID reuse or missing identity yields an uncertain result and no signal.
 */
export function signalOwnedProcessGroup(
  ownership: ProcessOwnership,
  signal: NodeJS.Signals,
): "sent" | "gone" | "uncertain" {
  if (typeof signal !== "string" || signal.length === 0) {
    throw new TypeError("Invalid process signal");
  }
  let record: ProcessOwnership;
  try {
    record = validateOwnership(ownership);
  } catch {
    return "uncertain";
  }
  const state = inspectOwnedProcessGroup(record);
  if (state === "uncertain") return "uncertain";
  if (state === "gone") return "gone";
  try {
    process.kill(-record.pgid, signal);
    return "sent";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "gone";
    if (code === "EPERM") return "uncertain";
    throw error;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    const timer = setTimeout(resolveDelay, ms);
    timer.unref?.();
  });
}

export interface TerminateOwnedGroupOptions {
  readonly timeoutMs?: number;
}

/** Hard-terminates a verified owned group and reports whether exit is confirmed. */
export async function terminateOwnedProcessGroup(
  ownership: ProcessOwnership,
  options: TerminateOwnedGroupOptions = {},
): Promise<"confirmed" | "fenced_quarantine"> {
  if (!isRecord(options) || Object.keys(options).some((key) => key !== "timeoutMs")) {
    throw new TypeError("Invalid owned process termination options");
  }
  const timeoutInput = options.timeoutMs;
  if (
    timeoutInput !== undefined &&
    (typeof timeoutInput !== "number" || !Number.isSafeInteger(timeoutInput) ||
      timeoutInput < 1 || timeoutInput > MAX_DEADLINE_MS)
  ) {
    throw new TypeError("Invalid owned process termination options");
  }
  let record: ProcessOwnership;
  try {
    record = validateOwnership(ownership);
  } catch {
    return "fenced_quarantine";
  }
  const timeoutMs = (timeoutInput as number | undefined) ?? DEFAULT_TERMINATION_TIMEOUT_MS;
  const first = signalOwnedProcessGroup(record, "SIGKILL");
  if (first === "uncertain") return "fenced_quarantine";
  if (first === "gone") return "confirmed";
  const deadline = defaultMonotonicClock.now() + timeoutMs;
  while (defaultMonotonicClock.now() < deadline) {
    const state = inspectOwnedProcessGroup(record);
    if (state === "gone") return "confirmed";
    if (state === "owned") {
      const again = signalOwnedProcessGroup(record, "SIGKILL");
      if (again === "gone") return "confirmed";
    }
    await delay(GROUP_POLL_INTERVAL_MS);
  }
  return inspectOwnedProcessGroup(record) === "gone" ? "confirmed" : "fenced_quarantine";
}

function validateEnvironment(value: unknown): {
  readonly home: string;
  readonly tmpdir: string;
  readonly path: string;
  readonly lang: string;
} {
  const record = assertKeys(value, "worker environment", ["home", "tmpdir", "path", "lang"]);
  if (
    typeof record.home !== "string" || record.home.length < 2 ||
    record.home.length > 4096 || !isAbsolute(record.home) || CONTROL.test(record.home) ||
    record.home === parse(record.home).root
  ) {
    throw new WorkerError("INVALID_INPUT", "Invalid worker home");
  }
  let homeStat;
  try {
    homeStat = lstatSync(record.home);
  } catch {
    throw new WorkerError("INVALID_INPUT", "Invalid worker home");
  }
  if (!homeStat.isDirectory() || homeStat.isSymbolicLink()) {
    throw new WorkerError("INVALID_INPUT", "Invalid worker home");
  }
  let homeReal: string;
  try {
    homeReal = realpathSync.native(record.home);
  } catch {
    throw new WorkerError("INVALID_INPUT", "Invalid worker home");
  }
  if (homeReal !== record.home) {
    throw new WorkerError("INVALID_INPUT", "Invalid worker home");
  }
  const validateOptionalPath = (input: unknown, label: string, fallback: string): string => {
    if (input === undefined) return fallback;
    if (
      typeof input !== "string" || input.length === 0 || input.length > 4096 ||
      !isAbsolute(input) || CONTROL.test(input)
    ) {
      throw new WorkerError("INVALID_INPUT", `Invalid worker ${label}`);
    }
    return input;
  };
  const tmpdir = validateOptionalPath(record.tmpdir, "tmpdir", "/tmp");
  const path = validateOptionalPath(
    record.path,
    "path",
    "/usr/bin:/bin",
  );
  const lang = record.lang === undefined ? "C" : record.lang;
  if (typeof lang !== "string" || !/^[A-Za-z0-9_.@-]{1,32}$/.test(lang)) {
    throw new WorkerError("INVALID_INPUT", "Invalid worker locale");
  }
  for (const entry of path.split(":")) {
    if (entry.length === 0 || !isAbsolute(entry)) {
      throw new WorkerError("INVALID_INPUT", "Invalid worker path");
    }
  }
  return { home: homeReal, tmpdir, path, lang };
}

function validateCwd(value: unknown): string {
  if (
    typeof value !== "string" || value.length < 2 || value.length > 4096 ||
    !isAbsolute(value) || CONTROL.test(value) || value === parse(value).root
  ) {
    throw new WorkerError("INVALID_INPUT", "Invalid worker working directory");
  }
  let stat;
  try {
    stat = lstatSync(value);
  } catch {
    throw new WorkerError("INVALID_INPUT", "Invalid worker working directory");
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new WorkerError("INVALID_INPUT", "Invalid worker working directory");
  }
  let real: string;
  try {
    real = realpathSync.native(value);
  } catch {
    throw new WorkerError("INVALID_INPUT", "Invalid worker working directory");
  }
  if (real !== value) {
    throw new WorkerError("INVALID_INPUT", "Invalid worker working directory");
  }
  return real;
}

function validateDurationOption(
  value: unknown,
  fallback: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  try {
    return validateDurationMs(value, label);
  } catch {
    throw new WorkerError("INVALID_INPUT", `Invalid ${label}`);
  }
}

function normalizeOptions(options: ForkWorkerOptions): {
  readonly workerId: string;
  readonly assignment: WorkerAssignment;
  readonly environment: {
    readonly home: string;
    readonly tmpdir: string;
    readonly path: string;
    readonly lang: string;
  };
  readonly cwd: string;
  readonly handshakeTimeoutMs: number;
  readonly heartbeatIntervalMs: number;
  readonly heartbeatTimeoutMs: number;
  readonly deadlineMs: number;
  readonly abortGraceMs: number;
  readonly terminationTimeoutMs: number;
  readonly onEvent: ((event: WorkerLifecycleEvent) => void) | undefined;
} {
  const record = assertKeys(options, "fork worker options", [
    "workerId", "assignment", "environment", "handshakeTimeoutMs",
    "heartbeatIntervalMs", "heartbeatTimeoutMs", "deadlineMs",
    "abortGraceMs", "terminationTimeoutMs", "onEvent",
  ]);
  if (!identifierSchema.safeParse(record.workerId).success) {
    throw new WorkerError("INVALID_INPUT", "Invalid worker id");
  }
  let assignment: WorkerAssignment;
  try {
    assignment = validateWorkerAssignment(record.assignment);
  } catch {
    throw new WorkerError("INVALID_INPUT", "Invalid worker assignment");
  }
  const environment = validateEnvironment(record.environment);
  const cwd = validateCwd(assignment.cwd);
  const handshakeTimeoutMs = validateDurationOption(
    record.handshakeTimeoutMs,
    DEFAULT_HANDSHAKE_TIMEOUT_MS,
    "handshake timeout",
  );
  const heartbeatIntervalMs = validateDurationOption(
    record.heartbeatIntervalMs,
    DEFAULT_WORKER_HEARTBEAT_INTERVAL_MS,
    "heartbeat interval",
  );
  if (heartbeatIntervalMs < 10 || heartbeatIntervalMs > 60_000) {
    throw new WorkerError("INVALID_INPUT", "Invalid heartbeat interval");
  }
  const heartbeatTimeoutMs = validateDurationOption(
    record.heartbeatTimeoutMs,
    Math.max(DEFAULT_HEARTBEAT_TIMEOUT_MS, heartbeatIntervalMs * 2),
    "heartbeat timeout",
  );
  if (heartbeatTimeoutMs < heartbeatIntervalMs) {
    throw new WorkerError("INVALID_INPUT", "Invalid heartbeat timeout");
  }
  const deadlineMs = validateDurationOption(
    record.deadlineMs,
    assignment.limits.maxDurationMs,
    "worker deadline",
  );
  if (deadlineMs > assignment.limits.maxDurationMs) {
    throw new WorkerError("INVALID_INPUT", "Worker deadline exceeds assignment limit");
  }
  const abortGraceMs = validateDurationOption(
    record.abortGraceMs,
    DEFAULT_ABORT_GRACE_MS,
    "abort grace",
  );
  const terminationTimeoutMs = validateDurationOption(
    record.terminationTimeoutMs,
    DEFAULT_TERMINATION_TIMEOUT_MS,
    "termination timeout",
  );
  if (record.onEvent !== undefined && typeof record.onEvent !== "function") {
    throw new WorkerError("INVALID_INPUT", "Invalid worker event listener");
  }
  return {
    workerId: record.workerId as string,
    assignment,
    environment,
    cwd,
    handshakeTimeoutMs,
    heartbeatIntervalMs,
    heartbeatTimeoutMs,
    deadlineMs,
    abortGraceMs,
    terminationTimeoutMs,
    onEvent: record.onEvent as ((event: WorkerLifecycleEvent) => void) | undefined,
  };
}

interface NormalizedOptions {
  readonly workerId: string;
  readonly assignment: WorkerAssignment;
  readonly environment: {
    readonly home: string;
    readonly tmpdir: string;
    readonly path: string;
    readonly lang: string;
  };
  readonly cwd: string;
  readonly handshakeTimeoutMs: number;
  readonly heartbeatIntervalMs: number;
  readonly heartbeatTimeoutMs: number;
  readonly deadlineMs: number;
  readonly abortGraceMs: number;
  readonly terminationTimeoutMs: number;
  readonly onEvent: ((event: WorkerLifecycleEvent) => void) | undefined;
}

/** Forks one version-pinned worker in an owned process group with bounded deadlines. */
export function forkWorker(options: ForkWorkerOptions): ForkedWorker {
  const normalized = normalizeOptions(options) as NormalizedOptions;
  const workerEntry = resolveInstalledWorkerEntry();
  const {
    workerId, assignment, environment, cwd, handshakeTimeoutMs, heartbeatIntervalMs,
    heartbeatTimeoutMs, deadlineMs, abortGraceMs, terminationTimeoutMs, onEvent,
  } = normalized;
  const binding = {
    assignmentId: assignment.assignmentId,
    attemptId: assignment.attemptId,
    epoch: assignment.epoch,
  } as const;

  let settlementResolved = false;
  let resolveSettlement!: (settlement: WorkerSettlement) => void;
  const settled = new Promise<WorkerSettlement>((resolvePromise) => {
    resolveSettlement = resolvePromise;
  });

  let child: ChildProcess | undefined;
  let ownership: ProcessOwnership | undefined;
  let spawned = false;
  let exitInfo: WorkerExitInfo | null = null;
  let terminalReason: WorkerSettlementReason | undefined;
  let abortReason: WorkerAbortReason | undefined;
  let adapterName: string | undefined;
  let readyReceived = false;
  let assignmentSent = false;
  let claim: WorkerSettledClaim | undefined;
  let heartbeatCount = 0;
  let duplicatesIgnored = 0;
  let lateMessagesIgnored = 0;
  let duplicateSettlementsIgnored = 0;
  let lateCompletionsIgnored = 0;
  const observations: WorkerObservation[] = [];
  const usage: WorkerUsageMessage[] = [];
  const lateUsage: WorkerUsageMessage[] = [];
  const lateHandoffs: WorkerHandoffMessage[] = [];
  let handoff: WorkerHandoffMessage | null = null;
  let handoffCount = 0;
  let daemonSequence = 0;
  let forceKillStarted = false;
  let containment: "confirmed" | "fenced_quarantine" = "confirmed";
  let handshakeDeadline: MonotonicDeadline | undefined;
  let hardDeadline: MonotonicDeadline | undefined;
  let heartbeatDeadline: HeartbeatDeadline | undefined;
  let abortGraceDeadline: MonotonicDeadline | undefined;
  let terminationDeadline: MonotonicDeadline | undefined;
  let disconnectGraceTimer: NodeJS.Timeout | undefined;
  let pendingGroupCheck = false;

  const gate = new WorkerMessageGate({ sender: "worker", workerId });

  const emit = (event: WorkerLifecycleEvent): void => {
    if (onEvent === undefined) return;
    try {
      onEvent(event);
    } catch {
      // Observers must not alter lifecycle decisions.
    }
  };

  const clearDeadlines = (): void => {
    handshakeDeadline?.cancel();
    handshakeDeadline = undefined;
    hardDeadline?.cancel();
    hardDeadline = undefined;
    heartbeatDeadline?.stop();
    heartbeatDeadline = undefined;
    abortGraceDeadline?.cancel();
    abortGraceDeadline = undefined;
    terminationDeadline?.cancel();
    terminationDeadline = undefined;
    if (disconnectGraceTimer !== undefined) {
      clearTimeout(disconnectGraceTimer);
      disconnectGraceTimer = undefined;
    }
  };

  const buildSettlement = (reason: WorkerSettlementReason): WorkerSettlement => {
    const exitConfirmed = exitInfo !== null;
    const safeForNextWriter = containment === "confirmed" &&
      (exitConfirmed || (reason === "spawn_failed" && !spawned));
    return {
      workerId,
      assignmentId: binding.assignmentId,
      attemptId: binding.attemptId,
      epoch: binding.epoch,
      reason,
      ...(abortReason === undefined ? {} : { abortReason }),
      ...(adapterName === undefined ? {} : { adapter: adapterName }),
      spawned,
      exitConfirmed,
      exit: exitInfo === null ? null : { ...exitInfo },
      containment,
      safeForNextWriter,
      ...(claim === undefined ? {} : { claim }),
      observations: Object.freeze([...observations]),
      usage: Object.freeze([...usage]),
      handoff,
      heartbeatCount,
      duplicatesIgnored,
      lateMessagesIgnored,
      duplicateSettlementsIgnored,
      lateUsage: Object.freeze([...lateUsage]),
      lateHandoffs: Object.freeze([...lateHandoffs]),
      lateCompletionsIgnored,
    };
  };

  const resolveOnce = (reason: WorkerSettlementReason): void => {
    if (settlementResolved) return;
    settlementResolved = true;
    clearDeadlines();
    const settlement = buildSettlement(reason);
    emit({ type: "worker.settled", settlement });
    resolveSettlement(settlement);
  };

  const waitForGroupGone = async (record: ProcessOwnership): Promise<void> => {
    const deadline = defaultMonotonicClock.now() + terminationTimeoutMs;
    while (defaultMonotonicClock.now() < deadline) {
      if (inspectOwnedProcessGroup(record) === "gone") return;
      await delay(GROUP_POLL_INTERVAL_MS);
    }
  };

  const finalizeAfterExit = async (reason: WorkerSettlementReason): Promise<void> => {
    if (pendingGroupCheck || settlementResolved) return;
    pendingGroupCheck = true;
    clearDeadlines();
    if (ownership !== undefined) {
      await waitForGroupGone(ownership);
      containment = inspectOwnedProcessGroup(ownership) === "gone"
        ? "confirmed"
        : "fenced_quarantine";
    } else {
      containment = "fenced_quarantine";
    }
    resolveOnce(reason);
  };

  const forceKill = (): void => {
    if (forceKillStarted || settlementResolved) return;
    forceKillStarted = true;
    abortGraceDeadline?.cancel();
    abortGraceDeadline = undefined;
    heartbeatDeadline?.stop();
    heartbeatDeadline = undefined;
    emit({ type: "worker.hard_kill", workerId });
    if (exitInfo !== null) return;
    if (ownership === undefined) {
      containment = "fenced_quarantine";
      try {
        child?.disconnect();
      } catch {
        // The channel may already be closed.
      }
      terminationDeadline = new MonotonicDeadline({
        durationMs: terminationTimeoutMs,
        onExpire: () => {
          if (terminalReason !== undefined) resolveOnce(terminalReason);
        },
      });
      return;
    }
    const result = signalOwnedProcessGroup(ownership, "SIGKILL");
    if (result === "uncertain") {
      containment = "fenced_quarantine";
    }
    terminationDeadline = new MonotonicDeadline({
      durationMs: terminationTimeoutMs,
      onExpire: () => {
        if (terminalReason === undefined) return;
        containment = "fenced_quarantine";
        resolveOnce(terminalReason);
      },
    });
  };

  const sendParentMessage = (
    build: (sequence: number) => ParentToWorkerMessage,
  ): boolean => {
    if (child === undefined || !child.connected) return false;
    const sequence = daemonSequence + 1;
    let encoded: string;
    try {
      encoded = encodeWorkerMessage(build(sequence), "daemon");
    } catch {
      return false;
    }
    try {
      child.send(encoded, (error) => {
        if (error && !settlementResolved) {
          if (terminalReason === undefined) {
            beginTermination("ipc_lost", { cooperative: false });
          } else {
            forceKill();
          }
        }
      });
    } catch {
      return false;
    }
    daemonSequence = sequence;
    return true;
  };

  const beginTermination = (
    reason: WorkerSettlementReason,
    options: { readonly abortReason?: WorkerAbortReason; readonly cooperative: boolean },
  ): void => {
    if (terminalReason !== undefined || settlementResolved) return;
    terminalReason = reason;
    if (options.abortReason !== undefined) abortReason = options.abortReason;
    handshakeDeadline?.cancel();
    handshakeDeadline = undefined;
    hardDeadline?.cancel();
    hardDeadline = undefined;
    heartbeatDeadline?.stop();
    heartbeatDeadline = undefined;
    if (disconnectGraceTimer !== undefined) {
      clearTimeout(disconnectGraceTimer);
      disconnectGraceTimer = undefined;
    }
    const abort: WorkerAbortReason = options.abortReason ??
      (reason === "deadline_exceeded"
        ? "deadline"
        : reason === "heartbeat_timeout"
          ? "heartbeat_timeout"
          : reason === "handshake_timeout"
            ? "deadline"
            : reason === "protocol_violation"
              ? "protocol_error"
              : reason === "ipc_lost"
                ? "daemon_shutdown"
                : "user");
    if (
      options.cooperative && assignmentSent && child !== undefined && child.connected &&
      ownership !== undefined && exitInfo === null
    ) {
      const sent = sendParentMessage((sequence) => ({
        v: 1,
        kind: "abort",
        sequence,
        workerId,
        assignmentId: binding.assignmentId,
        attemptId: binding.attemptId,
        epoch: binding.epoch,
        reason: abort,
      }));
      emit({ type: "worker.abort", workerId, reason: abort, cooperative: sent });
      if (sent) {
        abortGraceDeadline = new MonotonicDeadline({
          durationMs: abortGraceMs,
          onExpire: () => forceKill(),
        });
        return;
      }
    }
    emit({ type: "worker.abort", workerId, reason: abort, cooperative: false });
    forceKill();
  };

  const protocolViolation = (): void => {
    if (terminalReason !== undefined || settlementResolved) return;
    beginTermination("protocol_violation", {
      abortReason: "protocol_error",
      cooperative: false,
    });
  };

  const handleDisconnect = (): void => {
    if (settlementResolved || terminalReason !== undefined || exitInfo !== null) return;
    if (disconnectGraceTimer !== undefined) return;
    disconnectGraceTimer = setTimeout(() => {
      disconnectGraceTimer = undefined;
      if (exitInfo === null && terminalReason === undefined && !settlementResolved) {
        beginTermination("ipc_lost", { cooperative: false });
      }
    }, DISCONNECT_EXIT_GRACE_MS);
    disconnectGraceTimer.unref?.();
  };

  const handleMessage = (
    kind:
      | "heartbeat"
      | "observation"
      | "usage"
      | "handoff"
      | "settled",
    message: unknown,
  ): void => {
    if (kind === "heartbeat") {
      heartbeatCount += 1;
      heartbeatDeadline?.beat();
      return;
    }
    if (kind === "observation") {
      if (observations.length >= MAX_WORKER_OBSERVATIONS) {
        throw new ProtocolError("INVALID_INPUT", "Too many worker observations");
      }
      observations.push((message as WorkerObservationMessage).observation);
      return;
    }
    if (kind === "usage") {
      if (usage.length >= MAX_WORKER_USAGE_REPORTS) {
        throw new ProtocolError("INVALID_INPUT", "Too many worker usage reports");
      }
      usage.push(message as WorkerUsageMessage);
      return;
    }
    if (kind === "handoff") {
      handoffCount += 1;
      if (handoffCount > MAX_WORKER_HANDOFFS) {
        throw new ProtocolError("INVALID_INPUT", "Too many worker handoffs");
      }
      handoff = message as WorkerHandoffMessage;
      return;
    }
    const settled = message as { readonly claim: WorkerSettledClaim };
    if (claim !== undefined) {
      duplicateSettlementsIgnored += 1;
      return;
    }
    claim = settled.claim;
  };

  const lateKind = (
    kind: string,
  ): "usage" | "handoff" | "settled" | "heartbeat" | "observation"
    | "ready" | "invalid" | "other" => {
    if (
      kind === "usage" || kind === "handoff" || kind === "settled" ||
      kind === "heartbeat" || kind === "observation" || kind === "ready"
    ) {
      return kind;
    }
    return "other";
  };

  const handleLateRaw = (raw: unknown): void => {
    let accepted;
    try {
      accepted = gate.push(raw);
    } catch {
      lateMessagesIgnored += 1;
      emit({
        type: "worker.late_message",
        workerId,
        kind: "invalid",
        retained: false,
      });
      return;
    }
    const message = accepted.message;
    const kind = lateKind(message.kind);
    if (accepted.duplicate) {
      duplicatesIgnored += 1;
      lateMessagesIgnored += 1;
      emit({ type: "worker.late_message", workerId, kind, retained: false });
      return;
    }
    if (message.kind === "usage") {
      if (usage.length >= MAX_WORKER_USAGE_REPORTS) {
        lateMessagesIgnored += 1;
        emit({ type: "worker.late_message", workerId, kind: "usage", retained: false });
        return;
      }
      const { decision: _decision, ...accounting } = message;
      usage.push(accounting);
      lateUsage.push(accounting);
      emit({ type: "worker.late_message", workerId, kind: "usage", retained: true });
      return;
    }
    if (message.kind === "handoff") {
      if (handoffCount >= MAX_WORKER_HANDOFFS) {
        lateMessagesIgnored += 1;
        emit({ type: "worker.late_message", workerId, kind: "handoff", retained: false });
        return;
      }
      handoffCount += 1;
      lateHandoffs.push(message);
      emit({ type: "worker.late_message", workerId, kind: "handoff", retained: true });
      return;
    }
    if (message.kind === "settled") {
      lateCompletionsIgnored += 1;
      lateMessagesIgnored += 1;
      emit({ type: "worker.late_message", workerId, kind: "settled", retained: false });
      return;
    }
    lateMessagesIgnored += 1;
    emit({ type: "worker.late_message", workerId, kind, retained: false });
  };

  const handleRaw = (raw: unknown): void => {
    if (settlementResolved) return;
    if (terminalReason !== undefined) {
      handleLateRaw(raw);
      return;
    }
    let accepted;
    try {
      accepted = gate.push(raw);
    } catch (error) {
      if (error instanceof ProtocolError) {
        protocolViolation();
        return;
      }
      protocolViolation();
      return;
    }
    if (accepted.duplicate) {
      duplicatesIgnored += 1;
      return;
    }
    const message = accepted.message;
    try {
      if (message.kind === "ready") {
        if (readyReceived) {
          throw new ProtocolError("INVALID_INPUT", "Duplicate worker ready");
        }
        readyReceived = true;
        adapterName = message.adapter;
        handshakeDeadline?.cancel();
        handshakeDeadline = undefined;
        emit({ type: "worker.ready", workerId, adapter: message.adapter });
        const sent = sendParentMessage((sequence) => ({
          v: 1,
          kind: "assign",
          sequence,
          workerId,
          heartbeatIntervalMs,
          assignment,
        }));
        if (!sent) {
          beginTermination("ipc_lost", { cooperative: false });
          return;
        }
        assignmentSent = true;
        gate.bindAssignment(assignment);
        heartbeatDeadline = new HeartbeatDeadline({
          timeoutMs: heartbeatTimeoutMs,
          onExpire: () => beginTermination("heartbeat_timeout", {
            abortReason: "heartbeat_timeout",
            cooperative: true,
          }),
        });
        emit({
          type: "worker.assigned",
          workerId,
          assignmentId: binding.assignmentId,
          attemptId: binding.attemptId,
          epoch: binding.epoch,
        });
        return;
      }
      handleMessage(message.kind, message);
    } catch (error) {
      if (error instanceof ProtocolError) {
        protocolViolation();
      } else {
        protocolViolation();
      }
    }
  };

  const handleExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (exitInfo !== null) return;
    exitInfo = { code, signal };
    if (disconnectGraceTimer !== undefined) {
      clearTimeout(disconnectGraceTimer);
      disconnectGraceTimer = undefined;
    }
    if (terminalReason === undefined) {
      terminalReason = claim === undefined ? "worker_exited" : "worker_settled";
    }
    emit({ type: "worker.exit", workerId, code, signal });
    void finalizeAfterExit(terminalReason);
  };

  const handleSpawnFailure = (): void => {
    if (settlementResolved) return;
    if (spawned) {
      beginTermination("ipc_lost", { cooperative: false });
      return;
    }
    if (terminalReason === undefined) terminalReason = "spawn_failed";
    containment = "confirmed";
    resolveOnce("spawn_failed");
  };

  const env: NodeJS.ProcessEnv = {
    PATH: environment.path,
    HOME: environment.home,
    TMPDIR: environment.tmpdir,
    LANG: environment.lang,
    LC_ALL: environment.lang,
    LOOPER_WORKER_ID: workerId,
  };
  try {
    child = fork(workerEntry, [], {
      cwd,
      env,
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      serialization: "json",
      detached: true,
      windowsHide: true,
    });
  } catch (error) {
    throw new WorkerError("SPAWN_FAILED", "Unable to start worker process", { cause: error });
  }

  child.once("spawn", () => {
    spawned = true;
    if (child?.pid !== undefined) {
      ownership = captureOwnedProcessGroup(child.pid) ?? undefined;
      emit({ type: "worker.spawned", workerId, pid: child.pid });
      if (forceKillStarted && terminalReason !== undefined && ownership !== undefined &&
          exitInfo === null) {
        const result = signalOwnedProcessGroup(ownership, "SIGKILL");
        if (result === "uncertain") containment = "fenced_quarantine";
      }
    }
  });
  child.on("message", handleRaw);
  child.on("disconnect", handleDisconnect);
  child.on("error", handleSpawnFailure);
  child.on("exit", handleExit);

  handshakeDeadline = new MonotonicDeadline({
    durationMs: handshakeTimeoutMs,
    onExpire: () => beginTermination("handshake_timeout", { cooperative: false }),
  });
  hardDeadline = new MonotonicDeadline({
    durationMs: deadlineMs,
    onExpire: () => beginTermination("deadline_exceeded", {
      abortReason: "deadline",
      cooperative: true,
    }),
  });

  const handle: ForkedWorker = {
    workerId,
    assignment,
    get pid(): number | undefined {
      return child?.pid;
    },
    settled,
    abort(reason: WorkerAbortReason = "user"): void {
      if (!workerAbortReasonSchema.safeParse(reason).success) {
        throw new TypeError("Invalid worker abort reason");
      }
      if (terminalReason !== undefined || settlementResolved) return;
      beginTermination("aborted", {
        abortReason: reason,
        cooperative: reason !== "emergency_stop",
      });
    },
    async dispose(): Promise<WorkerSettlement> {
      handle.abort("daemon_shutdown");
      return await settled;
    },
  };
  return handle;
}

export const MAX_WORKER_MESSAGE_SIZE_BYTES = MAX_WORKER_MESSAGE_BYTES;
