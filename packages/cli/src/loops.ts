import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync,
} from "node:fs";
import { resolve } from "node:path";
import {
  ClientError, createClient, type LooperClient,
} from "@looper/client";
import {
  MAX_CONTRACT_BYTES,
  type LoopGoalSource,
  type LoopInspectResult,
  type LoopListResult,
  type LoopLogsResult,
  type LoopPauseResult,
  type LoopPreviewResult,
  type LoopResumeResult,
  type LoopStartResult,
  type LoopStopResult,
} from "@looper/protocol";
import { resolveTarget } from "./daemon.js";
import {
  CLI_EXIT_CODES, writeDiagnostic, writeJsonResult, type CliIO,
} from "./output.js";

class LoopArgumentError extends Error {
  constructor(message = "Invalid loop arguments") {
    super(message);
    this.name = "LoopArgumentError";
  }
}

interface LoopFlags {
  json: boolean;
  help: boolean;
  yes: boolean;
  emergency: boolean;
  instance: string | undefined;
  home: string | undefined;
  contract: string | undefined;
  project: string | undefined;
  cursor: number | undefined;
  limit: number | undefined;
  revision: number | undefined;
  acceptances: Array<{ id: string; statement: string }>;
  checks: Array<{ id?: string; argv: string[]; timeoutMs?: number }>;
  provider: string | undefined;
  model: string | undefined;
  modelSpec: string | undefined;
  limits: string | undefined;
  maxAttempts: number | undefined;
  maxIterations: number | undefined;
  maxToolCalls: number | undefined;
  maxDurationMs: number | undefined;
  maxCostMicros: number | undefined;
  review: string | undefined;
  policy: string | undefined;
  positionals: string[];
}

function readInteger(value: string, label: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new LoopArgumentError(`Invalid ${label}`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new LoopArgumentError(`Invalid ${label}`);
  return parsed;
}

function parseLoopFlags(
  argv: readonly string[],
  command: "start" | "list" | "inspect" | "logs" | "pause" | "resume" | "stop",
): LoopFlags {
  const flags: LoopFlags = {
    json: false,
    help: false,
    yes: false,
    emergency: false,
    instance: undefined,
    home: undefined,
    contract: undefined,
    project: undefined,
    cursor: undefined,
    limit: undefined,
    revision: undefined,
    acceptances: [],
    checks: [],
    provider: undefined,
    model: undefined,
    modelSpec: undefined,
    limits: undefined,
    maxAttempts: undefined,
    maxIterations: undefined,
    maxToolCalls: undefined,
    maxDurationMs: undefined,
    maxCostMicros: undefined,
    review: undefined,
    policy: undefined,
    positionals: [],
  };
  const valueFor = (index: number, flag: string): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new LoopArgumentError(`Missing value for ${flag}`);
    }
    return value;
  };
  const startOnly = (flag: string): void => {
    if (command !== "start") throw new LoopArgumentError(`Unsupported flag ${flag}`);
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--help" || argument === "-h") {
      if (flags.help) throw new LoopArgumentError();
      flags.help = true;
      continue;
    }
    if (argument === "--json") {
      if (flags.json) throw new LoopArgumentError();
      flags.json = true;
      continue;
    }
    if (argument === "--yes") {
      startOnly(argument);
      if (flags.yes) throw new LoopArgumentError();
      flags.yes = true;
      continue;
    }
    if (argument === "--emergency") {
      if (command !== "stop") throw new LoopArgumentError();
      if (flags.emergency) throw new LoopArgumentError();
      flags.emergency = true;
      continue;
    }
    if (argument === "--instance" || argument === "--home") {
      const value = valueFor(index, argument);
      index += 1;
      if (argument === "--instance") {
        if (flags.instance !== undefined) throw new LoopArgumentError();
        flags.instance = value;
      } else {
        if (flags.home !== undefined) throw new LoopArgumentError();
        flags.home = value;
      }
      continue;
    }
    if (argument === "--contract") {
      startOnly(argument);
      if (flags.contract !== undefined) throw new LoopArgumentError();
      flags.contract = valueFor(index, argument);
      index += 1;
      continue;
    }
    if (argument === "--project") {
      if (flags.project !== undefined) throw new LoopArgumentError();
      flags.project = valueFor(index, argument);
      index += 1;
      continue;
    }
    if (argument === "--cursor") {
      if (command !== "logs" || flags.cursor !== undefined) throw new LoopArgumentError();
      flags.cursor = readInteger(valueFor(index, argument), "cursor");
      index += 1;
      continue;
    }
    if (argument === "--limit") {
      if ((command !== "logs" && command !== "list") || flags.limit !== undefined) {
        throw new LoopArgumentError();
      }
      flags.limit = readInteger(valueFor(index, argument), "limit");
      index += 1;
      continue;
    }
    if (argument === "--revision") {
      if (!["pause", "resume", "stop"].includes(command) || flags.revision !== undefined) {
        throw new LoopArgumentError();
      }
      flags.revision = readInteger(valueFor(index, argument), "revision");
      index += 1;
      continue;
    }
    if (argument === "--acceptance") {
      startOnly(argument);
      const value = valueFor(index, argument);
      index += 1;
      const separator = value.indexOf("=");
      if (separator <= 0) throw new LoopArgumentError("Invalid acceptance");
      flags.acceptances.push({
        id: value.slice(0, separator),
        statement: value.slice(separator + 1),
      });
      continue;
    }
    if (argument === "--check") {
      startOnly(argument);
      const value = valueFor(index, argument);
      index += 1;
      const separator = value.indexOf("=");
      const id = separator > 0 ? value.slice(0, separator) : undefined;
      const json = separator > 0 ? value.slice(separator + 1) : value;
      let parsed: unknown;
      try {
        parsed = JSON.parse(json) as unknown;
      } catch {
        throw new LoopArgumentError("Invalid check arguments");
      }
      if (!Array.isArray(parsed) || parsed.length === 0 ||
          parsed.some((item) => typeof item !== "string")) {
        throw new LoopArgumentError("Invalid check arguments");
      }
      flags.checks.push({
        ...(id === undefined ? {} : { id }),
        argv: parsed as string[],
      });
      continue;
    }
    if (argument === "--provider") {
      startOnly(argument);
      if (flags.provider !== undefined) throw new LoopArgumentError();
      flags.provider = valueFor(index, argument);
      index += 1;
      continue;
    }
    if (argument === "--model") {
      startOnly(argument);
      if (flags.model !== undefined || flags.modelSpec !== undefined) throw new LoopArgumentError();
      const value = valueFor(index, argument);
      index += 1;
      if (value.includes("/")) flags.modelSpec = value;
      else flags.model = value;
      continue;
    }
    if (argument === "--limits") {
      startOnly(argument);
      if (flags.limits !== undefined) throw new LoopArgumentError();
      flags.limits = valueFor(index, argument);
      index += 1;
      continue;
    }
    if (argument === "--max-attempts") {
      startOnly(argument);
      if (flags.maxAttempts !== undefined) throw new LoopArgumentError();
      flags.maxAttempts = readInteger(valueFor(index, argument), "max attempts");
      index += 1;
      continue;
    }
    if (argument === "--max-iterations") {
      startOnly(argument);
      if (flags.maxIterations !== undefined) throw new LoopArgumentError();
      flags.maxIterations = readInteger(valueFor(index, argument), "max iterations");
      index += 1;
      continue;
    }
    if (argument === "--max-tool-calls") {
      startOnly(argument);
      if (flags.maxToolCalls !== undefined) throw new LoopArgumentError();
      flags.maxToolCalls = readInteger(valueFor(index, argument), "max tool calls");
      index += 1;
      continue;
    }
    if (argument === "--max-duration-ms") {
      startOnly(argument);
      if (flags.maxDurationMs !== undefined) throw new LoopArgumentError();
      flags.maxDurationMs = readInteger(valueFor(index, argument), "max duration");
      index += 1;
      continue;
    }
    if (argument === "--max-cost-micros") {
      startOnly(argument);
      if (flags.maxCostMicros !== undefined) throw new LoopArgumentError();
      flags.maxCostMicros = readInteger(valueFor(index, argument), "max cost");
      index += 1;
      continue;
    }
    if (argument === "--review") {
      startOnly(argument);
      if (flags.review !== undefined) throw new LoopArgumentError();
      flags.review = valueFor(index, argument);
      index += 1;
      continue;
    }
    if (argument === "--policy") {
      startOnly(argument);
      if (flags.policy !== undefined) throw new LoopArgumentError();
      flags.policy = valueFor(index, argument);
      index += 1;
      continue;
    }
    if (argument.startsWith("--")) throw new LoopArgumentError();
    flags.positionals.push(argument);
  }
  return flags;
}

function readContractFile(fileInput: string): string {
  const file = resolve(fileInput);
  let stats;
  try {
    stats = lstatSync(file);
  } catch {
    throw new LoopArgumentError("Contract file is unavailable");
  }
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_CONTRACT_BYTES) {
    throw new LoopArgumentError("Contract file is invalid");
  }
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new LoopArgumentError("Contract file is unavailable");
  }
  try {
    const current = fstatSync(fd);
    if (!current.isFile() || current.size > MAX_CONTRACT_BYTES) {
      throw new LoopArgumentError("Contract file is invalid");
    }
    const bytes = Buffer.alloc(MAX_CONTRACT_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size > MAX_CONTRACT_BYTES) throw new LoopArgumentError("Contract file is too large");
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
    } catch {
      throw new LoopArgumentError("Contract file is not valid UTF-8");
    }
  } finally {
    closeSync(fd);
  }
}

function assertContractSourceNotMixed(flags: LoopFlags): void {
  if (flags.contract === undefined) return;
  const hasInlineSource = flags.positionals.length > 0 ||
    flags.acceptances.length > 0 ||
    flags.checks.length > 0 ||
    flags.review !== undefined ||
    flags.policy !== undefined ||
    flags.provider !== undefined ||
    flags.model !== undefined ||
    flags.modelSpec !== undefined ||
    flags.limits !== undefined ||
    flags.maxAttempts !== undefined ||
    flags.maxIterations !== undefined ||
    flags.maxToolCalls !== undefined ||
    flags.maxDurationMs !== undefined ||
    flags.maxCostMicros !== undefined;
  if (hasInlineSource) {
    throw new LoopArgumentError("Use either --contract or inline goal options");
  }
}

function buildGoalSource(flags: LoopFlags): LoopGoalSource {
  if (flags.contract !== undefined) {
    assertContractSourceNotMixed(flags);
    return { kind: "yaml", content: readContractFile(flags.contract) };
  }
  const goal = flags.positionals.join(" ").trim();
  if (goal.length === 0) throw new LoopArgumentError("A goal or --contract is required");
  const source: Record<string, unknown> = { kind: "plain", goal };
  if (flags.acceptances.length > 0) source.acceptance = flags.acceptances;
  if (flags.checks.length > 0) source.checks = flags.checks;
  if (flags.review !== undefined) source.review = { path: flags.review };
  if (flags.policy !== undefined) {
    if (flags.policy !== "local") throw new LoopArgumentError("Only --policy local is supported");
    source.policy = { mode: "goal", delivery: "local" };
  }
  let provider = flags.provider;
  let model = flags.model;
  if (flags.modelSpec !== undefined) {
    if (provider !== undefined || model !== undefined) throw new LoopArgumentError();
    const slash = flags.modelSpec.indexOf("/");
    if (slash <= 0 || slash === flags.modelSpec.length - 1) {
      throw new LoopArgumentError("Invalid model");
    }
    provider = flags.modelSpec.slice(0, slash);
    model = flags.modelSpec.slice(slash + 1);
  }
  if (provider !== undefined || model !== undefined) {
    source.model = {
      ...(provider === undefined ? {} : { provider }),
      ...(model === undefined ? {} : { model }),
    };
  }
  const limits: Record<string, unknown> = {};
  if (flags.limits !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(flags.limits) as unknown;
    } catch {
      throw new LoopArgumentError("Invalid limits JSON");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new LoopArgumentError("Invalid limits JSON");
    }
    Object.assign(limits, parsed as Record<string, unknown>);
  }
  if (flags.maxAttempts !== undefined) limits.maxAttempts = flags.maxAttempts;
  if (flags.maxIterations !== undefined) limits.maxIterations = flags.maxIterations;
  if (flags.maxToolCalls !== undefined) limits.maxToolCalls = flags.maxToolCalls;
  if (flags.maxDurationMs !== undefined) limits.maxDurationMs = flags.maxDurationMs;
  if (flags.maxCostMicros !== undefined) limits.maxCostMicros = flags.maxCostMicros;
  if (Object.keys(limits).length > 0) source.limits = limits;
  return source as unknown as LoopGoalSource;
}

function sanitize(value: unknown): string {
  if (value === undefined || value === null) return "";
  return String(value).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 1024);
}

function formatPreview(preview: LoopPreviewResult): string {
  const contract = preview.contract;
  const lines = [
    `confirmationRequired: ${preview.confirmationRequired}`,
    `executionStarted: ${preview.executionStarted}`,
    `contentDigest: ${preview.contentDigest}`,
    ...(preview.configDigest === undefined ? [] : [`configDigest: ${preview.configDigest}`]),
    `contractRevision: ${contract.revision}`,
    `source: ${contract.source}`,
    `goal: ${sanitize(contract.goal)}`,
    `project: ${contract.project.projectId} ${sanitize(contract.project.root)}`,
    `baseSha: ${contract.baseSha}`,
    `model: ${contract.model.provider}/${contract.model.model}`,
    `policy: ${contract.policy.mode}/${contract.policy.delivery}`,
    `review: ${contract.review.path}`,
    `limits: attempts=${contract.limits.maxAttempts} iterations=${contract.limits.maxIterations} toolCalls=${contract.limits.maxToolCalls} durationMs=${contract.limits.maxDurationMs} costMicros=${contract.limits.maxCostMicros}`,
    "acceptance:",
    ...contract.acceptance.map((item) =>
      `  ${item.id}: ${sanitize(item.statement)}`),
    "checks:",
    ...contract.checks.map((check) =>
      `  ${check.id}: ${safeArgv(check.argv)} (timeoutMs=${check.timeoutMs})`),
    `excludedDirtyPaths: ${contract.excludedDirtyPaths.length === 0 ? "(none)" : contract.excludedDirtyPaths.map(sanitize).join(", ")}`,
  ];
  return `${lines.join("\n")}\n`;
}

function safeArgv(argv: readonly string[]): string {
  return argv.map((item) => JSON.stringify(sanitize(item))).join(" ");
}

function formatStartResult(result: LoopStartResult): string {
  return [
    `loopId: ${result.loopId}`,
    `runId: ${result.runId}`,
    `revision: ${result.revision}`,
    `contentDigest: ${result.contentDigest}`,
    `desired: ${result.desired}`,
    `observed: ${result.observed}`,
  ].join("\n") + "\n";
}

function formatList(result: LoopListResult): string {
  if (result.loops.length === 0) return `loops: (none)\nlastSequence: ${result.lastSequence}\n`;
  const lines = result.loops.map((loop) =>
    `${loop.loopId} desired=${loop.desired} observed=${loop.observed} revision=${loop.revision} contractRevision=${loop.contractRevision} project=${loop.projectId} digest=${loop.contentDigest} ${sanitize(loop.goal)}`);
  lines.push(`lastSequence: ${result.lastSequence}`);
  if (result.truncated === true) lines.push("truncated: true");
  return `${lines.join("\n")}\n`;
}

function formatInspect(result: LoopInspectResult): string {
  const evidence = result.latestEvidence === null
    ? "(none)"
    : `${result.latestEvidence.id} decision=${result.latestEvidence.decision} current=${result.latestEvidence.current} complete=${result.latestEvidence.complete} subject=${result.latestEvidence.subjectDigest}`;
  const stop = result.stop === null
    ? "(none)"
    : `emergency=${result.stop.emergency}${result.stop.reason === undefined ? "" : ` reason=${sanitize(result.stop.reason)}`}`;
  const workspace = result.workspace === undefined || result.workspace === null
    ? "(none)"
    : `${result.workspace.workspaceId} branch=${sanitize(result.workspace.branchRef)} status=${result.workspace.status}`;
  const commit = result.commit === undefined || result.commit === null
    ? "(none)"
    : `${result.commit.operationId} status=${result.commit.status} branch=${sanitize(result.commit.branchRef)}${result.commit.commitSha === undefined ? "" : ` commit=${result.commit.commitSha}`}${result.commit.changed === undefined ? "" : ` changed=${result.commit.changed}`}`;
  return [
    `loopId: ${result.loopId}`,
    `project: ${result.project.projectId} ${sanitize(result.project.root)}`,
    `contractRevision: ${result.contract.revision}`,
    `contentDigest: ${result.contract.contentDigest}`,
    `revision: ${result.revision}`,
    `desired: ${result.desired}`,
    `observed: ${result.observed}`,
    `usage: attempts=${result.usage.attempts} iterations=${result.usage.iterations} toolCalls=${result.usage.toolCalls} durationMs=${result.usage.durationMs} costMicros=${result.usage.costMicros}`,
    `latestEvidence: ${evidence}`,
    `pendingEffects: ${result.pendingEffects.length === 0 ? "(none)" : result.pendingEffects.map(sanitize).join(", ")}${result.pendingEffectsTruncated === true ? " (truncated)" : ""}`,
    `stop: ${stop}`,
    `blockedReason: ${result.blockedReason === null ? "(none)" : sanitize(result.blockedReason)}`,
    `workspace: ${workspace}`,
    `commit: ${commit}`,
    `lastSequence: ${result.lastSequence}`,
  ].join("\n") + "\n";
}

function formatLogs(result: LoopLogsResult): string {
  const lines = result.entries.map((entry) =>
    `${entry.sequence} ${sanitize(entry.timestamp)} ${entry.type} ${sanitize(entry.summary)}`);
  lines.push(`nextCursor: ${result.nextCursor}`);
  lines.push(`lastSequence: ${result.lastSequence}`);
  return `${lines.join("\n")}\n`;
}

function formatControl(
  result: LoopPauseResult | LoopResumeResult | LoopStopResult,
): string {
  return [
    `loopId: ${result.loopId}`,
    `revision: ${result.revision}`,
    `desired: ${result.desired}`,
    `observed: ${result.observed}`,
    ...("emergency" in result ? [`emergency: ${result.emergency}`] : []),
  ].join("\n") + "\n";
}

function classifyClientError(error: unknown): {
  readonly exitCode: number;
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

interface TargetLike {
  readonly socketPath: string;
  readonly installation: import("@looper/protocol").Installation;
}

function resolveLoopTarget(flags: LoopFlags, io: CliIO): TargetLike {
  return resolveTarget(flags.instance ?? "stable", flags.home, io);
}

async function withClient<T>(
  target: TargetLike,
  action: (client: LooperClient) => Promise<T>,
): Promise<T> {
  const client = await createClient({
    socketPath: target.socketPath,
    installation: target.installation,
    client: "cli",
  });
  try {
    return await action(client);
  } finally {
    await client.close().catch(() => undefined);
  }
}

export function renderLoopsHelp(): string {
  return `\nLoop commands
  looper start <goal> [--contract <file>] [--yes] [--json] [--instance stable|dev|test] [--home <path>]
  looper list [--limit <n>] [--json]
  looper inspect <loopId> [--json]
  looper logs <loopId> [--cursor <n>] [--limit <n>] [--json]
  looper pause <loopId> [--revision <n>] [--json]
  looper resume <loopId> [--revision <n>] [--json]
  looper stop <loopId> [--revision <n>] [--emergency] [--json]

Preview is shown by default. Non-interactive start requires --yes; --yes never
fills missing required contract fields. Supplying --contract reads a bounded
YAML contract file. Plain goals accept explicit --acceptance <id=text>,
--check <id=json-argv>, --model <provider>/<model>, --limits <json>,
--review independent and --policy local flags; nothing is defaulted.
Closing a client never stops work; receipts make repeated mutations idempotent.
Exit codes follow daemon commands (0 ok, 2 usage/consent, 10 unavailable,
11 incompatible, 12 deadline/unknown, 13 remote error, 14 internal failure).
`;
}

export async function runLoopsCommand(
  argv: readonly string[],
  io: CliIO,
): Promise<number> {
  const [command, ...rest] = argv;
  if (
    command !== "start" && command !== "list" && command !== "inspect" &&
    command !== "logs" && command !== "pause" && command !== "resume" &&
    command !== "stop"
  ) {
    writeDiagnostic(io.stderr, "INVALID_ARGUMENT", "Unknown loop command");
    return CLI_EXIT_CODES.USAGE;
  }
  let flags: LoopFlags;
  try {
    flags = parseLoopFlags(rest, command);
  } catch (error) {
    writeDiagnostic(
      io.stderr,
      "INVALID_ARGUMENT",
      error instanceof Error ? error.message : "Invalid loop arguments",
    );
    return CLI_EXIT_CODES.USAGE;
  }
  if (flags.help) {
    io.stdout.write(renderLoopsHelp());
    return CLI_EXIT_CODES.OK;
  }
  try {
    assertContractSourceNotMixed(flags);
  } catch (error) {
    writeDiagnostic(
      io.stderr,
      "INVALID_ARGUMENT",
      error instanceof Error ? error.message : "Invalid loop arguments",
    );
    return CLI_EXIT_CODES.USAGE;
  }
  let target: TargetLike;
  try {
    target = resolveLoopTarget(flags, io);
  } catch {
    writeDiagnostic(io.stderr, "INVALID_TARGET", "Invalid daemon target");
    return CLI_EXIT_CODES.USAGE;
  }
  try {
    return await withClient(target, async (client) => {
      switch (command) {
        case "start":
          return await runStart(client, flags, io);
        case "list": {
          if (flags.positionals.length > 0) throw new LoopArgumentError();
          const limit = flags.limit ?? 50;
          const result = await client.listLoops({ limit });
          if (flags.json) writeJsonResult(io.stdout, result);
          else io.stdout.write(formatList(result));
          return CLI_EXIT_CODES.OK;
        }
        case "inspect": {
          if (flags.positionals.length !== 1) throw new LoopArgumentError();
          const result = await client.inspectLoop({ loopId: flags.positionals[0]! });
          if (flags.json) writeJsonResult(io.stdout, result);
          else io.stdout.write(formatInspect(result));
          return CLI_EXIT_CODES.OK;
        }
        case "logs": {
          if (flags.positionals.length !== 1) throw new LoopArgumentError();
          const limit = flags.limit ?? 50;
          const result = await client.readLoopLogs({
            loopId: flags.positionals[0]!,
            ...(flags.cursor === undefined ? {} : { cursor: flags.cursor }),
            limit,
          });
          if (flags.json) writeJsonResult(io.stdout, result);
          else io.stdout.write(formatLogs(result));
          return CLI_EXIT_CODES.OK;
        }
        case "pause":
        case "resume":
        case "stop": {
          if (flags.positionals.length !== 1) throw new LoopArgumentError();
          const loopId = flags.positionals[0]!;
          const revision = flags.revision ??
            (await client.inspectLoop({ loopId })).revision;
          const result = command === "pause"
            ? await client.pauseLoop({ loopId, expectedRevision: revision })
            : command === "resume"
              ? await client.resumeLoop({ loopId, expectedRevision: revision })
              : await client.stopLoop({
                loopId,
                expectedRevision: revision,
                emergency: flags.emergency,
              });
          if (flags.json) writeJsonResult(io.stdout, result);
          else io.stdout.write(formatControl(result));
          return CLI_EXIT_CODES.OK;
        }
      }
    });
  } catch (error) {
    if (error instanceof LoopArgumentError) {
      writeDiagnostic(io.stderr, "INVALID_ARGUMENT", error.message);
      return CLI_EXIT_CODES.USAGE;
    }
    const failure = classifyClientError(error);
    writeDiagnostic(io.stderr, failure.code, failure.message);
    return failure.exitCode;
  }
}

async function runStart(
  client: LooperClient,
  flags: LoopFlags,
  io: CliIO,
): Promise<number> {
  if (flags.positionals.length === 0 && flags.contract === undefined) {
    throw new LoopArgumentError("A goal or --contract is required");
  }
  const source = buildGoalSource(flags);
  let projectPath: string;
  try {
    projectPath = realpathSync.native(resolve(flags.project ?? process.cwd()));
  } catch {
    throw new LoopArgumentError("Invalid project path");
  }
  let preview: LoopPreviewResult;
  try {
    preview = await client.previewLoop({ projectPath, source });
  } catch (error) {
    const failure = classifyClientError(error);
    writeDiagnostic(io.stderr, failure.code, failure.message);
    return failure.exitCode;
  }
  if (!flags.yes) {
    if (flags.json) writeJsonResult(io.stdout, preview);
    else io.stdout.write(formatPreview(preview));
    writeDiagnostic(
      io.stderr,
      "CONFIRMATION_REQUIRED",
      "Explicit confirmation is required; pass --yes to start",
    );
    return CLI_EXIT_CODES.USAGE;
  }
  try {
    const result = await client.startLoop({
      projectPath,
      source,
      confirmedDigest: preview.contentDigest,
      ...(preview.configDigest === undefined
        ? {}
        : { configDigest: preview.configDigest }),
      confirm: true,
    });
    if (flags.json) writeJsonResult(io.stdout, result);
    else io.stdout.write(formatStartResult(result));
    return CLI_EXIT_CODES.OK;
  } catch (error) {
    const failure = classifyClientError(error);
    writeDiagnostic(io.stderr, failure.code, failure.message);
    return failure.exitCode;
  }
}
