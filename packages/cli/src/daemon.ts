import { spawn, type ChildProcess } from "node:child_process";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ClientError, createClient, type LooperClient,
} from "@looper/client";
import {
  defaultInstallationId, MAX_FRAME_BYTES, type DaemonStatus, type Installation,
} from "@looper/protocol";
import { isAlias, isMap, isSeq, parseDocument, visit } from "yaml";
import {
  CLI_EXIT_CODES, formatStatus, renderDaemonHelp, writeDiagnostic, writeJsonResult,
  type CliExitCode, type CliIO,
} from "./output.js";

const INSTANCES: readonly Installation["instance"][] = ["stable", "dev", "test"];
const MANIFEST_FILE = "build-manifest.json";
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_PACKAGE_BYTES = 16 * 1024;
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_QUEUE_BYTES = 8 * MAX_FRAME_BYTES;
const EXPECTED_CLI_PACKAGE = "@looper/cli";
// Kept as data rather than an import so package-boundary fences stay explicit.
const EXPECTED_DAEMON_PACKAGE = "@looper" + "/" + "daemon";
const EXPECTED_DAEMON_DIR = "daemon";
const EXPECTED_WORKER_PACKAGE = "@looper" + "/" + "worker";
const EXPECTED_WORKER_DIR = "worker";

class TargetError extends Error {
  constructor() {
    super("Invalid daemon target");
    this.name = "TargetError";
  }
}

class ManifestError extends Error {
  constructor(message = "Invalid build manifest") {
    super(message);
    this.name = "ManifestError";
  }
}

interface Target {
  readonly instance: Installation["instance"];
  readonly home: string;
  readonly socketPath: string;
  readonly installation: Installation;
}

interface ParsedFlags {
  json: boolean;
  foreground: boolean;
  help: boolean;
  instance: string | undefined;
  home: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalPath(input: string, errorType: new () => Error): string {
  let parent = resolve(input);
  const missing: string[] = [];
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    const next = dirname(parent);
    if (next === parent) throw new errorType();
    missing.unshift(basename(parent));
    parent = next;
  }
  let stat;
  try {
    stat = statSync(parent);
  } catch {
    throw new errorType();
  }
  if (!stat.isDirectory()) throw new errorType();
  let real: string;
  try {
    real = realpathSync.native(parent);
  } catch {
    throw new errorType();
  }
  return join(real, ...missing);
}

interface ConfigPin {
  readonly instance?: Installation["instance"];
  readonly home?: string;
  readonly installationId?: string;
}

function readConfigValue(home: string): Record<string, unknown> {
  const file = join(home, "config.yaml");
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new TargetError();
  }
  let text: string;
  try {
    let stat;
    try {
      stat = fstatSync(fd);
    } catch {
      throw new TargetError();
    }
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) throw new TargetError();
    const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      let count: number;
      try {
        count = readSync(fd, bytes, size, bytes.length - size, null);
      } catch {
        throw new TargetError();
      }
      if (count === 0) break;
      size += count;
    }
    if (size > MAX_CONFIG_BYTES) throw new TargetError();
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
    } catch {
      throw new TargetError();
    }
  } finally {
    try {
      closeSync(fd);
    } catch {
      // The descriptor is closing anyway.
    }
  }
  let doc;
  try {
    doc = parseDocument(text, {
      schema: "core", merge: false, resolveKnownTags: false, stringKeys: true,
      prettyErrors: false,
    });
  } catch {
    throw new TargetError();
  }
  if (doc.errors.length || doc.warnings.length || doc.directives.yaml.version !== "1.2") {
    throw new TargetError();
  }
  visit(doc, {
    Node(_, node, parents) {
      if (
        isAlias(node) || isSeq(node) || node.tag || node.anchor ||
        (isMap(node) && parents.length > 3)
      ) {
        throw new TargetError();
      }
    },
  });
  let value: unknown;
  try {
    value = doc.contents === null ? {} : doc.toJS({ maxAliasCount: 0 });
  } catch {
    throw new TargetError();
  }
  if (
    !isRecord(value) || Object.hasOwn(value, "__proto__") ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  ) {
    throw new TargetError();
  }
  for (const key of Object.keys(value)) {
    if (!["instance", "home", "installation_id", "transport", "storage"].includes(key)) {
      throw new TargetError();
    }
  }
  return value;
}

function readConfigPin(home: string): ConfigPin {
  const value = readConfigValue(home);
  const pin: {
    instance?: Installation["instance"];
    home?: string;
    installationId?: string;
  } = {};
  if (value.instance !== undefined) {
    if (
      typeof value.instance !== "string" ||
      !(INSTANCES as readonly string[]).includes(value.instance)
    ) {
      throw new TargetError();
    }
    pin.instance = value.instance as Installation["instance"];
  }
  if (value.home !== undefined) {
    if (
      typeof value.home !== "string" || value.home.length > 4096 ||
      !isAbsolute(value.home) || /[\x00-\x1f]/.test(value.home)
    ) {
      throw new TargetError();
    }
    pin.home = value.home;
  }
  if (value.installation_id !== undefined) {
    if (
      typeof value.installation_id !== "string" ||
      !/^[a-zA-Z0-9._:-]{1,128}$/.test(value.installation_id)
    ) {
      throw new TargetError();
    }
    pin.installationId = value.installation_id;
  }
  if (value.transport !== undefined) {
    if (!isRecord(value.transport)) throw new TargetError();
    for (const key of Object.keys(value.transport)) {
      if (key !== "max_frame_bytes" && key !== "max_queue_bytes") throw new TargetError();
    }
    const frame = value.transport.max_frame_bytes;
    const queue = value.transport.max_queue_bytes;
    if (
      frame !== undefined &&
      (!Number.isSafeInteger(frame) || (frame as number) < 1024 ||
        (frame as number) > MAX_FRAME_BYTES)
    ) {
      throw new TargetError();
    }
    if (
      queue !== undefined &&
      (!Number.isSafeInteger(queue) || (queue as number) < 1 ||
        (queue as number) > MAX_QUEUE_BYTES)
    ) {
      throw new TargetError();
    }
    const effectiveFrame = (frame as number | undefined) ?? MAX_FRAME_BYTES;
    const effectiveQueue = (queue as number | undefined) ?? MAX_QUEUE_BYTES;
    if (effectiveQueue < effectiveFrame + 1) throw new TargetError();
  }
  if (value.storage !== undefined) {
    if (!isRecord(value.storage)) throw new TargetError();
    for (const key of Object.keys(value.storage)) {
      if (key !== "max_bytes" && key !== "min_free_bytes") throw new TargetError();
    }
    for (const field of ["max_bytes", "min_free_bytes"] as const) {
      const item = value.storage[field];
      if (item !== undefined && (!Number.isSafeInteger(item) || (item as number) < 1)) {
        throw new TargetError();
      }
    }
  }
  return pin;
}

export function resolveTarget(
  instance: string,
  explicitHome: string | undefined,
  io: CliIO,
): Target {
  if (!(INSTANCES as readonly string[]).includes(instance)) throw new TargetError();
  const selectedInstance = instance as Installation["instance"];
  if (
    explicitHome !== undefined &&
    (!isAbsolute(explicitHome) || explicitHome.includes("\0"))
  ) {
    throw new TargetError();
  }
  if (selectedInstance === "test" && explicitHome === undefined) throw new TargetError();
  const envHome = io.env.LOOPER_HOME;
  // An explicit --home wins outright, so an invalid inherited LOOPER_HOME is ignored.
  if (
    explicitHome === undefined && envHome !== undefined &&
    (!isAbsolute(envHome) || envHome.includes("\0"))
  ) {
    throw new TargetError();
  }
  const userHome = canonicalPath(io.userHome, TargetError);
  const stable = join(userHome, ".looper");
  const dev = join(userHome, ".looper-dev");
  const selected = explicitHome ?? envHome ?? (selectedInstance === "dev" ? dev : stable);
  const home = canonicalPath(selected, TargetError);
  if (home === parse(home).root || home === userHome) throw new TargetError();
  for (const reserved of [
    selectedInstance !== "stable" ? canonicalPath(stable, TargetError) : undefined,
    selectedInstance !== "dev" ? canonicalPath(dev, TargetError) : undefined,
  ]) {
    if (reserved !== undefined && (home === reserved || home.startsWith(reserved + sep))) {
      throw new TargetError();
    }
  }
  if (selectedInstance === "test") {
    let roots: string[];
    try {
      roots = [canonicalPath(tmpdir(), TargetError), canonicalPath("/tmp", TargetError)];
    } catch {
      throw new TargetError();
    }
    const existing = lstatSync(home, { throwIfNoEntry: false });
    const temporary = !roots.includes(home) &&
      roots.some((root) => home.startsWith(root + sep));
    if (!temporary || existing === undefined || !existing.isDirectory()) {
      throw new TargetError();
    }
  }
  const pin = readConfigPin(home);
  if (pin.instance !== undefined && pin.instance !== selectedInstance) throw new TargetError();
  if (pin.home !== undefined && canonicalPath(pin.home, TargetError) !== home) {
    throw new TargetError();
  }
  const socketPath = join(home, "looper.sock");
  if (Buffer.byteLength(socketPath) > 103) throw new TargetError();
  return {
    instance: selectedInstance,
    home,
    socketPath,
    installation: {
      instance: selectedInstance,
      installationId: pin.installationId ?? defaultInstallationId(home),
    },
  };
}

function parseFlags(
  argv: readonly string[],
  allowed: { readonly json: boolean; readonly foreground: boolean },
): ParsedFlags {
  const flags: ParsedFlags = {
    json: false,
    foreground: false,
    help: false,
    instance: undefined,
    home: undefined,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--help" || argument === "-h") {
      if (flags.help) throw new TargetError();
      flags.help = true;
      continue;
    }
    if (argument === "--json") {
      if (!allowed.json || flags.json) throw new TargetError();
      flags.json = true;
      continue;
    }
    if (argument === "--foreground") {
      if (!allowed.foreground || flags.foreground) throw new TargetError();
      flags.foreground = true;
      continue;
    }
    if (argument === "--instance" || argument === "--home") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new TargetError();
      index += 1;
      if (argument === "--instance") {
        if (flags.instance !== undefined) throw new TargetError();
        flags.instance = value;
      } else {
        if (flags.home !== undefined) throw new TargetError();
        flags.home = value;
      }
      continue;
    }
    throw new TargetError();
  }
  return flags;
}

function readBoundedFile(file: string, maxBytes: number, errorType: new () => Error): string {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new errorType();
  }
  try {
    let stat;
    try {
      stat = fstatSync(fd);
    } catch {
      throw new errorType();
    }
    if (!stat.isFile() || (stat.mode & 0o022) !== 0) throw new errorType();
    if (stat.size > maxBytes) throw new errorType();
    const bytes = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      let count: number;
      try {
        count = readSync(fd, bytes, size, bytes.length - size, null);
      } catch {
        throw new errorType();
      }
      if (count === 0) break;
      size += count;
    }
    if (size > maxBytes) throw new errorType();
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
    } catch {
      throw new errorType();
    }
  } finally {
    try {
      closeSync(fd);
    } catch {
      // The descriptor is closing anyway.
    }
  }
}

function readJsonFile(file: string, maxBytes: number, errorType: new () => Error): unknown {
  const text = readBoundedFile(file, maxBytes, errorType);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new errorType();
  }
}

function readPackageIdentity(packageJson: string): { readonly name: string; readonly version: string } {
  const value = readJsonFile(packageJson, MAX_PACKAGE_BYTES, ManifestError);
  if (!isRecord(value)) throw new ManifestError();
  const name = value.name;
  const version = value.version;
  if (
    typeof name !== "string" || name.length === 0 || name.length > 128 ||
    typeof version !== "string" || version.length === 0 || version.length > 128
  ) {
    throw new ManifestError();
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
    readonly worker?: ManifestEntry;
  };
}

function parseEntry(value: unknown): ManifestEntry {
  if (!isRecord(value)) throw new ManifestError();
  for (const key of Object.keys(value)) {
    if (!["name", "version", "path"].includes(key)) throw new ManifestError();
  }
  const { name, version, path } = value;
  if (
    typeof name !== "string" || !/^@looper\/[a-z-]+$/.test(name) ||
    typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version) ||
    typeof path !== "string" || path.length === 0 || path.length > 512 ||
    path.includes("\0") || path.includes("\\") || isAbsolute(path)
  ) {
    throw new ManifestError();
  }
  return { name, version, path };
}

function readManifest(manifestDir: string): BuildManifest {
  const raw = readJsonFile(join(manifestDir, MANIFEST_FILE), MAX_MANIFEST_BYTES, ManifestError);
  if (!isRecord(raw)) throw new ManifestError();
  for (const key of Object.keys(raw)) {
    if (!["manifestVersion", "version", "entries"].includes(key)) throw new ManifestError();
  }
  if (raw.manifestVersion !== 1) throw new ManifestError();
  if (
    typeof raw.version !== "string" ||
    !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(raw.version) ||
    !isRecord(raw.entries)
  ) {
    throw new ManifestError();
  }
  for (const key of Object.keys(raw.entries)) {
    if (key !== "cli" && key !== "daemon" && key !== "worker") throw new ManifestError();
  }
  const cli = parseEntry(raw.entries.cli);
  const daemon = parseEntry(raw.entries.daemon);
  const worker = raw.entries.worker === undefined
    ? undefined
    : parseEntry(raw.entries.worker);
  const entries = [cli, daemon, ...(worker === undefined ? [] : [worker])];
  if (
    entries.some((entry) => entry.version !== raw.version) ||
    new Set(entries.map((entry) => entry.name)).size !== entries.length ||
    new Set(entries.map((entry) => entry.path)).size !== entries.length
  ) {
    throw new ManifestError();
  }
  return {
    manifestVersion: 1,
    version: raw.version,
    entries: { cli, daemon, ...(worker === undefined ? {} : { worker }) },
  };
}

function resolveExpectedEntry(
  entry: ManifestEntry,
  manifestDir: string,
  expected: { readonly name: string; readonly version: string; readonly path: string },
): string {
  if (entry.name !== expected.name || entry.version !== expected.version) {
    throw new ManifestError();
  }
  if (entry.path.includes("\0") || isAbsolute(entry.path)) throw new ManifestError();
  const expectedRelative = relative(manifestDir, expected.path).split(sep).join("/");
  if (entry.path !== expectedRelative) throw new ManifestError();
  const resolved = resolve(manifestDir, entry.path);
  if (resolved !== expected.path) throw new ManifestError();
  let stat;
  try {
    stat = lstatSync(expected.path);
  } catch {
    throw new ManifestError();
  }
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o022) !== 0) {
    throw new ManifestError();
  }
  let real: string;
  try {
    real = realpathSync.native(expected.path);
  } catch {
    throw new ManifestError();
  }
  if (real !== expected.path) throw new ManifestError();
  return real;
}

function resolveDaemonEntry(): string {
  const modulePath = realpathSync.native(fileURLToPath(import.meta.url));
  const distDir = dirname(modulePath);
  const cliPackageDir = dirname(distDir);
  const packagesDir = dirname(cliPackageDir);
  if (
    basename(distDir) !== "dist" || basename(cliPackageDir) !== "cli" ||
    basename(packagesDir) !== "packages"
  ) {
    throw new ManifestError();
  }
  const manifest = readManifest(distDir);
  const cliIdentity = readPackageIdentity(join(cliPackageDir, "package.json"));
  if (cliIdentity.name !== EXPECTED_CLI_PACKAGE || cliIdentity.version !== manifest.version) {
    throw new ManifestError();
  }
  const daemonPackageDir = join(packagesDir, EXPECTED_DAEMON_DIR);
  const daemonIdentity = readPackageIdentity(join(daemonPackageDir, "package.json"));
  if (
    daemonIdentity.name !== EXPECTED_DAEMON_PACKAGE ||
    daemonIdentity.version !== manifest.version
  ) {
    throw new ManifestError();
  }
  const expectedCliEntry = join(distDir, "main.js");
  const expectedDaemonEntry = join(daemonPackageDir, "dist", "main.js");
  resolveExpectedEntry(manifest.entries.cli, distDir, {
    name: EXPECTED_CLI_PACKAGE,
    version: manifest.version,
    path: expectedCliEntry,
  });
  const daemonEntry = resolveExpectedEntry(manifest.entries.daemon, distDir, {
    name: EXPECTED_DAEMON_PACKAGE,
    version: manifest.version,
    path: expectedDaemonEntry,
  });
  if (manifest.entries.worker !== undefined) {
    const workerPackageDir = join(packagesDir, EXPECTED_WORKER_DIR);
    const workerIdentity = readPackageIdentity(join(workerPackageDir, "package.json"));
    if (
      workerIdentity.name !== EXPECTED_WORKER_PACKAGE ||
      workerIdentity.version !== manifest.version
    ) {
      throw new ManifestError();
    }
    resolveExpectedEntry(manifest.entries.worker, distDir, {
      name: EXPECTED_WORKER_PACKAGE,
      version: manifest.version,
      path: join(workerPackageDir, "dist", "main.js"),
    });
  }
  return daemonEntry;
}

function classifyClientError(error: unknown): {
  readonly exitCode: CliExitCode;
  readonly code: string;
  readonly message: string;
} {
  if (!(error instanceof ClientError)) {
    return { exitCode: CLI_EXIT_CODES.INTERNAL, code: "INTERNAL", message: "CLI failed" };
  }
  switch (error.code) {
    case "INCOMPATIBLE":
      return { exitCode: CLI_EXIT_CODES.INCOMPATIBLE, code: error.code, message: error.message };
    case "DEADLINE":
    case "UNKNOWN_OUTCOME":
      return { exitCode: CLI_EXIT_CODES.DEADLINE, code: error.code, message: error.message };
    case "UNAVAILABLE":
    case "DISCONNECTED":
    case "CLOSED":
      return {
        exitCode: CLI_EXIT_CODES.UNAVAILABLE,
        code: error.code,
        message: error.code === "UNAVAILABLE" ? "Daemon is unavailable" : error.message,
      };
    default:
      return { exitCode: CLI_EXIT_CODES.REMOTE, code: error.code, message: error.message };
  }
}

async function runStatusCommand(argv: readonly string[], io: CliIO): Promise<number> {
  let flags: ParsedFlags;
  try {
    flags = parseFlags(argv, { json: true, foreground: false });
  } catch {
    writeDiagnostic(io.stderr, "INVALID_ARGUMENT", "Invalid daemon status arguments");
    return CLI_EXIT_CODES.USAGE;
  }
  if (flags.help) {
    io.stdout.write(renderDaemonHelp());
    return CLI_EXIT_CODES.OK;
  }
  let target: Target;
  try {
    target = resolveTarget(flags.instance ?? "stable", flags.home, io);
  } catch {
    writeDiagnostic(io.stderr, "INVALID_TARGET", "Invalid daemon target");
    return CLI_EXIT_CODES.USAGE;
  }
  let client: LooperClient | undefined;
  try {
    client = await createClient({
      socketPath: target.socketPath,
      installation: target.installation,
      client: "cli",
    });
    const status: DaemonStatus = await client.status();
    if (flags.json) writeJsonResult(io.stdout, status);
    else io.stdout.write(formatStatus(status));
    return CLI_EXIT_CODES.OK;
  } catch (error) {
    const failure = classifyClientError(error);
    writeDiagnostic(io.stderr, failure.code, failure.message);
    return failure.exitCode;
  } finally {
    if (client !== undefined) await client.close().catch(() => undefined);
  }
}

function launchForeground(daemonEntry: string, args: readonly string[], io: CliIO): Promise<number> {
  return new Promise<number>((resolveExit) => {
    let settled = false;
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, [daemonEntry, ...args], {
        stdio: "inherit",
        env: process.env,
        shell: false,
      });
    } catch {
      writeDiagnostic(io.stderr, "EXECUTION_FAILED", "Unable to start daemon process");
      resolveExit(CLI_EXIT_CODES.INTERNAL);
      return;
    }
    const forward = (signal: NodeJS.Signals): void => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill(signal);
        } catch {
          // The child has already exited.
        }
      }
    };
    const onSigint = (): void => forward("SIGINT");
    const onSigterm = (): void => forward("SIGTERM");
    const onSighup = (): void => forward("SIGHUP");
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      process.off("SIGHUP", onSighup);
      resolveExit(code);
    };
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    process.on("SIGHUP", onSighup);
    child.once("error", () => {
      writeDiagnostic(io.stderr, "EXECUTION_FAILED", "Unable to start daemon process");
      finish(CLI_EXIT_CODES.INTERNAL);
    });
    child.once("exit", (code, signal) => {
      if (code !== null) finish(code);
      else if (signal !== null) finish(1);
      else finish(CLI_EXIT_CODES.INTERNAL);
    });
  });
}

async function runForegroundCommand(argv: readonly string[], io: CliIO): Promise<number> {
  let flags: ParsedFlags;
  try {
    flags = parseFlags(argv, { json: false, foreground: true });
  } catch {
    writeDiagnostic(io.stderr, "INVALID_ARGUMENT", "Invalid daemon run arguments");
    return CLI_EXIT_CODES.USAGE;
  }
  if (flags.help) {
    io.stdout.write(renderDaemonHelp());
    return CLI_EXIT_CODES.OK;
  }
  if (!flags.foreground) {
    writeDiagnostic(io.stderr, "INVALID_ARGUMENT", "Only foreground launch is supported; pass --foreground");
    return CLI_EXIT_CODES.USAGE;
  }
  const instance = flags.instance ?? "stable";
  if (!(INSTANCES as readonly string[]).includes(instance)) {
    writeDiagnostic(io.stderr, "INVALID_ARGUMENT", "Invalid daemon instance");
    return CLI_EXIT_CODES.USAGE;
  }
  if (
    flags.home !== undefined &&
    (!isAbsolute(flags.home) || flags.home.includes("\0"))
  ) {
    writeDiagnostic(io.stderr, "INVALID_ARGUMENT", "Invalid daemon home");
    return CLI_EXIT_CODES.USAGE;
  }
  let daemonEntry: string;
  try {
    daemonEntry = resolveDaemonEntry();
  } catch {
    writeDiagnostic(io.stderr, "INVALID_MANIFEST", "Unable to resolve daemon executable");
    return CLI_EXIT_CODES.INTERNAL;
  }
  const args = ["--instance", instance];
  if (flags.home !== undefined) args.push("--home", flags.home);
  return await launchForeground(daemonEntry, args, io);
}

export async function runDaemonCommand(argv: readonly string[], io: CliIO): Promise<number> {
  const [subcommand, ...rest] = argv;
  if (
    subcommand === undefined || subcommand === "--help" || subcommand === "-h" ||
    subcommand === "help"
  ) {
    io.stdout.write(renderDaemonHelp());
    return CLI_EXIT_CODES.OK;
  }
  if (subcommand === "status") return await runStatusCommand(rest, io);
  if (subcommand === "run") return await runForegroundCommand(rest, io);
  writeDiagnostic(io.stderr, "INVALID_ARGUMENT", "Unknown daemon command");
  return CLI_EXIT_CODES.USAGE;
}
