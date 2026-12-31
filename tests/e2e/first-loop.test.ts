import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ClientError, createClient, type LooperClient } from "@looper/client";
import {
  captureOwnedProcessGroup, inspectOwnedProcessGroup, openStore,
  terminateOwnedProcessGroup, type OutboxIntent, type ProcessOwnership,
} from "@looper/daemon";
import type { LoopContractView, LoopGoalSource } from "@looper/protocol";
import { createDaemonHome, type DaemonHome } from "../support/daemon.js";
import { createGitRepoFixture, type GitRepoFixture } from "../support/repo.js";
import {
  LIVE_ENV, LIVE_GATE_BOUNDS, LIVE_PROVIDER_PROFILES, LiveGateError,
  assertCleanDetachedCandidate, assertNoLiveCredentialText, buildLiveWorkerResourceFiles,
  liveKeyDigest, liveSecretVariants, parseLiveGate, removeLiveWorkerCredentials,
  sanitizeLiveText, writeLiveWorkerResources,
  type CandidateIdentity, type LiveGateConfig, type LiveWorkerResourcePaths,
} from "../support/live.js";
import { describe, expect, test } from "vitest";

const CANDIDATE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const LIVE_TEST_TIMEOUT_MS = 1_200_000;

function validEnv(): Record<string, string> {
  return {
    [LIVE_ENV.consent]: "1",
    [LIVE_ENV.account]: "test-looper-e2e",
    [LIVE_ENV.provider]: "openai",
    [LIVE_ENV.model]: "gpt-test-mini",
    [LIVE_ENV.apiKey]: "sk-synthetic-live-guard-0123456789",
    [LIVE_ENV.candidateSha]: "a".repeat(40),
    [LIVE_ENV.maxAttempts]: "3",
    [LIVE_ENV.maxIterations]: "8",
    [LIVE_ENV.maxToolCalls]: "12",
    [LIVE_ENV.maxDurationMs]: "120000",
    [LIVE_ENV.maxCostMicros]: "1000000",
    [LIVE_ENV.contextWindow]: "16000",
    [LIVE_ENV.maxOutputTokens]: "256",
    [LIVE_ENV.priceInput]: "3000000",
    [LIVE_ENV.priceOutput]: "15000000",
    [LIVE_ENV.priceCacheRead]: "300000",
    [LIVE_ENV.priceCacheWrite]: "3750000",
  };
}

describe("live gate guard (offline synthetic inputs)", () => {
  test("requires exact LOOPER_LIVE=1 before reading the credential", () => {
    const secret = "sk-synthetic-live-guard-0123456789";
    const reads: string[] = [];
    const target = { ...validEnv(), [LIVE_ENV.consent]: undefined };
    const env = new Proxy(target, {
      get(object, property, receiver) {
        if (typeof property === "string") reads.push(property);
        return Reflect.get(object, property, receiver) as unknown;
      },
    });

    let error: unknown;
    try {
      parseLiveGate(env);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(LiveGateError);
    expect((error as LiveGateError).code).toBe("LIVE_CONSENT_REQUIRED");
    expect((error as Error).message).toContain("LIVE_CONSENT_REQUIRED");
    expect((error as Error).message).toContain("LOOPER_LIVE");
    expect((error as Error).message).toContain("missing");
    expect((error as Error).message).not.toContain(secret);
    expect(reads).toEqual([LIVE_ENV.consent]);

    for (const value of ["true", "0", "01", " 1", "1 ", "yes", ""]) {
      const wrongReads: string[] = [];
      const wrong = new Proxy(
        { ...validEnv(), [LIVE_ENV.consent]: value },
        {
          get(object, property, receiver) {
            if (typeof property === "string") wrongReads.push(property);
            return Reflect.get(object, property, receiver) as unknown;
          },
        },
      );
      let wrongError: unknown;
      try {
        parseLiveGate(wrong);
      } catch (caught) {
        wrongError = caught;
      }
      expect(wrongError).toBeInstanceOf(LiveGateError);
      expect((wrongError as LiveGateError).code).toBe("LIVE_CONSENT_REQUIRED");
      expect((wrongError as Error).message).not.toContain(value || "empty");
      expect((wrongError as Error).message).not.toContain(secret);
      expect(wrongReads).toEqual([LIVE_ENV.consent]);
    }
  });

  test("accepts a complete synthetic configuration and emits fixed private worker resources", () => {
    const env = validEnv();
    const config = parseLiveGate(env);
    expect(config).toMatchObject({
      account: "test-looper-e2e",
      model: "gpt-test-mini",
      candidateSha: "a".repeat(40),
      caps: {
        maxAttempts: 3,
        maxIterations: 8,
        maxToolCalls: 12,
        maxDurationMs: 120000,
        maxCostMicros: 1000000,
      },
      modelLimits: { contextWindow: 16000, maxOutputTokens: 256 },
    });
    expect(config.provider).toEqual({
      id: "openai",
      baseUrl: LIVE_PROVIDER_PROFILES.openai.baseUrl,
      api: LIVE_PROVIDER_PROFILES.openai.api,
    });

    for (const provider of ["openai", "anthropic"] as const) {
      const candidate = parseLiveGate({ ...env, [LIVE_ENV.provider]: provider });
      expect(candidate.provider).toEqual({
        id: provider,
        baseUrl: LIVE_PROVIDER_PROFILES[provider].baseUrl,
        api: LIVE_PROVIDER_PROFILES[provider].api,
      });
      const files = buildLiveWorkerResourceFiles(candidate);
      expect(files.resources.tools).toEqual({
        worker: ["read", "edit"],
        reviewer: ["read"],
      });
      expect(Object.keys(files.auth)).toEqual([provider]);
      expect(Object.keys(files.models.providers)).toEqual([provider]);
      const providerConfig = files.models.providers[provider]!;
      expect(Object.keys(providerConfig).sort()).toEqual(["api", "baseUrl", "models"]);
      expect(providerConfig.baseUrl).toBe(LIVE_PROVIDER_PROFILES[provider].baseUrl);
      expect(providerConfig.api).toBe(LIVE_PROVIDER_PROFILES[provider].api);
      const [model] = providerConfig.models;
      expect(model).toMatchObject({
        id: "gpt-test-mini",
        name: "gpt-test-mini",
        reasoning: false,
        input: ["text"],
        contextWindow: 16000,
        maxTokens: 256,
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      });
      expect(Object.keys(model!).sort()).toEqual([
        "contextWindow", "cost", "id", "input", "maxTokens", "name", "reasoning",
      ]);
      expect(Object.keys(model!.cost).sort()).toEqual([
        "cacheRead", "cacheWrite", "input", "output",
      ]);
      const nonSecret = JSON.stringify({ resources: files.resources, models: files.models });
      expect(nonSecret).not.toContain(candidate.apiKey);
      expect(nonSecret).not.toContain("headers");
      expect(nonSecret).not.toContain("compat");
      expect(nonSecret).not.toContain("modelOverrides");
      expect(nonSecret).not.toContain("bash");
    }
  });

  test("rejects missing, malformed, out-of-range and unknown inputs without echoing values", () => {
    const expectInvalid = (
      overrides: Record<string, string | undefined>,
      pattern: RegExp,
      forbidden?: readonly string[],
    ): void => {
      const env: Record<string, string | undefined> = { ...validEnv(), ...overrides };
      let error: unknown;
      try {
        parseLiveGate(env);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(LiveGateError);
      const gateError = error as LiveGateError;
      expect(gateError.code).toBe("LIVE_CONFIG_INVALID");
      expect(gateError.message).toMatch(pattern);
      for (const value of forbidden ?? []) {
        expect(gateError.message).not.toContain(value);
      }
    };

    const canary = "sk-synthetic-secret-value-do-not-echo-0123456789";
    expectInvalid({ [LIVE_ENV.account]: undefined }, /LOOPER_LIVE_ACCOUNT/);
    expectInvalid({ [LIVE_ENV.account]: "bad account" }, /LOOPER_LIVE_ACCOUNT/, ["bad account"]);
    for (const account of ["prod-looper", "looper-production", "looper.prod"]) {
      expectInvalid({ [LIVE_ENV.account]: account }, /LOOPER_LIVE_ACCOUNT/, [account]);
    }
    expectInvalid({ [LIVE_ENV.provider]: undefined }, /LOOPER_LIVE_PROVIDER/);
    expectInvalid(
      { [LIVE_ENV.provider]: "https://evil.invalid/v1" },
      /LOOPER_LIVE_PROVIDER/,
      ["evil.invalid"],
    );
    expectInvalid({ [LIVE_ENV.model]: undefined }, /LOOPER_LIVE_MODEL/);
    expectInvalid({ [LIVE_ENV.model]: "bad model" }, /LOOPER_LIVE_MODEL/, ["bad model"]);
    expectInvalid({ [LIVE_ENV.candidateSha]: undefined }, /LOOPER_LIVE_CANDIDATE_SHA/);
    for (const sha of ["abc", "A".repeat(40), "a".repeat(39), "a".repeat(41)]) {
      expectInvalid({ [LIVE_ENV.candidateSha]: sha }, /LOOPER_LIVE_CANDIDATE_SHA/, [sha]);
    }

    const integerFields = [
      [LIVE_ENV.maxAttempts, LIVE_GATE_BOUNDS.maxAttempts],
      [LIVE_ENV.maxIterations, LIVE_GATE_BOUNDS.maxIterations],
      [LIVE_ENV.maxToolCalls, LIVE_GATE_BOUNDS.maxToolCalls],
      [LIVE_ENV.maxDurationMs, LIVE_GATE_BOUNDS.maxDurationMs],
      [LIVE_ENV.maxCostMicros, LIVE_GATE_BOUNDS.maxCostMicros],
      [LIVE_ENV.contextWindow, LIVE_GATE_BOUNDS.contextWindow],
      [LIVE_ENV.maxOutputTokens, LIVE_GATE_BOUNDS.maxOutputTokens],
      [LIVE_ENV.priceInput, LIVE_GATE_BOUNDS.priceInput],
      [LIVE_ENV.priceOutput, LIVE_GATE_BOUNDS.priceOutput],
      [LIVE_ENV.priceCacheRead, LIVE_GATE_BOUNDS.priceCache],
      [LIVE_ENV.priceCacheWrite, LIVE_GATE_BOUNDS.priceCache],
    ] as const;
    for (const [key, bounds] of integerFields) {
      expectInvalid({ [key]: undefined }, new RegExp(key));
      for (const malformed of ["02", "2.0", "+2", " 2", "2 ", "-1", "1e3", "NaN"]) {
        expectInvalid({ [key]: malformed }, new RegExp(key));
      }
      const marker = "7.7.7-raw-value-canary";
      expectInvalid({ [key]: marker }, new RegExp(key), [marker]);
      if (bounds.min > 0) {
        expectInvalid({ [key]: String(bounds.min - 1) }, new RegExp(key));
        expectInvalid({ [key]: String(bounds.max + 1) }, new RegExp(key));
      } else {
        expectInvalid({ [key]: "-1" }, new RegExp(key));
        expectInvalid({ [key]: String(bounds.max + 1) }, new RegExp(key));
      }
    }

    for (const badKey of ["short", "!command", `line\nbreak`, " padded-key ", `!${canary}`]) {
      expectInvalid({ [LIVE_ENV.apiKey]: badKey }, new RegExp(LIVE_ENV.apiKey), [badKey]);
    }
    expectInvalid({ [LIVE_ENV.apiKey]: undefined }, new RegExp(LIVE_ENV.apiKey));

    expectInvalid(
      { LOOPER_LIVE_BASE_URL: canary },
      /LOOPER_LIVE_BASE_URL/,
      [canary],
    );
    expectInvalid(
      { LOOPER_LIVE_API: "openai-completions" },
      /LOOPER_LIVE_API/,
    );
    expectInvalid(
      { LOOPER_LIVE_HEADERS: canary },
      /LOOPER_LIVE_HEADERS/,
      [canary],
    );

    let credentialReads = 0;
    const envWithInvalidCap = new Proxy(
      { ...validEnv(), [LIVE_ENV.maxAttempts]: "1" },
      {
        get(object, property, receiver) {
          if (property === LIVE_ENV.apiKey) credentialReads += 1;
          return Reflect.get(object, property, receiver) as unknown;
        },
      },
    );
    let capError: unknown;
    try {
      parseLiveGate(envWithInvalidCap);
    } catch (caught) {
      capError = caught;
    }
    expect(capError).toBeInstanceOf(LiveGateError);
    expect((capError as Error).message).not.toContain(validEnv()[LIVE_ENV.apiKey]!);
    expect(credentialReads).toBe(0);
  });

  test("fails closed on secret/hash collisions in public metadata and escaped output", () => {
    const key = validEnv()[LIVE_ENV.apiKey]!;
    const digest = liveKeyDigest(key);
    const expectCollision = (
      overrides: Record<string, string>,
      secret: string,
      hash?: string,
    ): void => {
      let error: unknown;
      try {
        parseLiveGate({ ...validEnv(), ...overrides });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(LiveGateError);
      const gateError = error as LiveGateError;
      expect(gateError.code).toBe("LIVE_CONFIG_INVALID");
      expect(gateError.message).toContain("collides");
      expect(gateError.message).not.toContain(secret);
      if (hash !== undefined) expect(gateError.message).not.toContain(hash);
    };

    expectCollision({ [LIVE_ENV.account]: `test-${key}` }, key, digest);
    expectCollision({ [LIVE_ENV.account]: digest }, key, digest);
    expectCollision({ [LIVE_ENV.model]: key }, key, digest);
    expectCollision({ [LIVE_ENV.model]: `m-${digest}` }, key, digest);
    expectCollision({ [LIVE_ENV.candidateSha]: digest }, key, digest);
    const numericKey = "12345678";
    const numericDigest = liveKeyDigest(numericKey);
    expectCollision({
      [LIVE_ENV.apiKey]: numericKey,
      [LIVE_ENV.priceInput]: numericKey,
    }, numericKey, numericDigest);

    const quotedSecret = "opaque\"quoted\\key1234567890";
    const escaped = JSON.stringify(quotedSecret).slice(1, -1);
    expect(liveSecretVariants([quotedSecret])).toContain(escaped);
    expect(() => assertNoLiveCredentialText(
      `prefix ${quotedSecret}`,
      "synthetic output",
      [quotedSecret],
    )).toThrow(/Live credential material/);
    expect(() => assertNoLiveCredentialText(
      `prefix ${escaped}`,
      "synthetic output",
      [quotedSecret],
    )).toThrow(/Live credential material/);
    expect(() => assertNoLiveCredentialText(
      `prefix ${digest}`,
      "synthetic output",
      [key, digest],
    )).toThrow(/Live credential material/);
    expect(() => assertNoLiveCredentialText(
      "clean output",
      "synthetic output",
      [quotedSecret],
    )).not.toThrow();
  });

  test("sanitizes and bounds live diagnostics", () => {
    const secret = "opaqueGuardSecretValue987654321";
    const cleaned = sanitizeLiveText(
      `first line\n${secret} repeated ${secret}\ntrailing`,
      { secrets: [secret], maxBytes: 96 },
    );
    expect(cleaned).not.toContain(secret);
    expect(cleaned).toContain("[REDACTED]");
    expect(Buffer.byteLength(cleaned, "utf8")).toBeLessThanOrEqual(96);
    expect(cleaned).not.toMatch(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/);
  });
});

function assertLive(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function errorMessage(error: unknown, secrets: readonly string[]): string {
  const raw = error instanceof ClientError
    ? `${error.code}: ${error.message}`
    : error instanceof Error
      ? error.message
      : "Live gate failed";
  return sanitizeLiveText(raw, { secrets, maxBytes: 1024 });
}

function liveChildEnv(userHome: string): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin",
    HOME: userHome,
    TMPDIR: "/tmp",
    LANG: "C",
  };
}

function liveDaemonEnv(home: DaemonHome): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home.userHome,
    TMPDIR: "/tmp",
    LANG: "C",
  };
}

interface LiveDaemonExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

interface OwnedLiveDaemon {
  readonly child: ChildProcess;
  readonly home: DaemonHome;
  readonly ready: Promise<void>;
  readonly exited: Promise<LiveDaemonExit>;
  readonly stdoutLines: string[];
  readonly stderrLines: string[];
  ownership: ProcessOwnership | null;
  mayHaveWorkers: boolean;
  started: boolean;
  spawnError: Error | undefined;
}

function consumeDaemonLines(
  stream: NodeJS.ReadableStream | null,
  lines: string[],
  onLine?: (line: string) => void,
): void {
  if (stream === null) return;
  let pending = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    pending += chunk;
    let index = pending.indexOf("\n");
    while (index !== -1) {
      const line = pending.slice(0, index);
      pending = pending.slice(index + 1);
      if (lines.length < 512) lines.push(line);
      onLine?.(line);
      index = pending.indexOf("\n");
    }
  });
}

function spawnLiveDaemon(entry: string, home: DaemonHome): OwnedLiveDaemon {
  const child = spawn(
    process.execPath,
    [entry, "--instance", "test", "--home", home.home],
    {
      cwd: home.root,
      env: liveDaemonEnv(home),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      windowsHide: true,
    },
  );
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  let readySettled = false;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => undefined);
  let resolveExited!: (result: LiveDaemonExit) => void;
  const exited = new Promise<LiveDaemonExit>((resolve) => {
    resolveExited = resolve;
  });
  let exitSettled = false;
  const daemon: OwnedLiveDaemon = {
    child,
    home,
    ready,
    exited,
    stdoutLines,
    stderrLines,
    ownership: null,
    mayHaveWorkers: false,
    started: false,
    spawnError: undefined,
  };
  const finishExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (exitSettled) return;
    exitSettled = true;
    if (!readySettled) {
      readySettled = true;
      rejectReady(new Error(
        `Live daemon exited before ready (code=${code === null ? "null" : String(code)}, ` +
        `signal=${signal === null ? "null" : signal})`,
      ));
    }
    resolveExited({ code, signal });
  };
  child.once("spawn", () => {
    daemon.started = true;
  });
  child.once("exit", (code, signal) => finishExit(code, signal));
  child.once("error", (error) => {
    daemon.spawnError = error;
    if (!daemon.started) finishExit(null, null);
  });
  consumeDaemonLines(child.stdout, stdoutLines);
  consumeDaemonLines(child.stderr, stderrLines, (line) => {
    if (readySettled) return;
    try {
      const parsed: unknown = JSON.parse(line);
      if (
        typeof parsed === "object" && parsed !== null &&
        (parsed as { event?: unknown }).event === "daemon.ready"
      ) {
        readySettled = true;
        resolveReady();
      }
    } catch {
      // Non-JSON diagnostics are retained for post-stop redaction checks only.
    }
  });
  return daemon;
}

async function waitForDaemonReady(daemon: OwnedLiveDaemon, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      daemon.ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Live daemon did not become ready before its deadline"));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function waitForTerminal(
  client: LooperClient,
  loopId: string,
  timeoutMs: number,
): Promise<Awaited<ReturnType<LooperClient["inspectLoop"]>>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const inspected = await client.inspectLoop({ loopId });
    if (
      inspected.observed === "completed" || inspected.observed === "blocked" ||
      inspected.observed === "stopped"
    ) {
      return inspected;
    }
    if (Date.now() >= deadline) {
      throw new Error("Live loop did not reach a terminal state before its explicit deadline");
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 250);
    });
  }
}

interface ProcessTreeRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly startToken: string;
}

function readProcessTree(): ProcessTreeRow[] | null {
  for (const binary of ["/bin/ps", "/usr/bin/ps"]) {
    const result = spawnSync(binary, ["-eo", "pid=,ppid=,pgid=,lstart="], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      shell: false,
      timeout: 2_000,
      maxBuffer: 1024 * 1024,
    });
    if (result.error !== undefined || result.status !== 0 || typeof result.stdout !== "string") {
      continue;
    }
    const rows: ProcessTreeRow[] = [];
    let valid = true;
    for (const line of result.stdout.split("\n")) {
      if (line.trim() === "") continue;
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      if (match === null) {
        valid = false;
        break;
      }
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      const pgid = Number(match[3]);
      const startToken = match[4]!.trim();
      if (
        !Number.isSafeInteger(pid) || pid < 1 ||
        !Number.isSafeInteger(ppid) || ppid < 0 ||
        !Number.isSafeInteger(pgid) || pgid < 1 ||
        startToken.length === 0 || startToken.length > 128 ||
        /[\x00-\x1f\x7f]/.test(startToken)
      ) {
        valid = false;
        break;
      }
      rows.push({ pid, ppid, pgid, startToken });
    }
    if (valid) return rows;
  }
  return null;
}

/**
 * Captures production-verified ownership of dedicated descendant process
 * groups (workers) while the owned daemon is still alive. Never signals here;
 * null means enumeration or ownership proof failed closed.
 */
function captureDescendantOwnerships(
  rootPid: number,
  rootOwnership: ProcessOwnership,
): ProcessOwnership[] | null {
  const table = readProcessTree();
  if (table === null) return null;
  const ownRow = table.find((row) => row.pid === process.pid);
  if (ownRow === undefined) return null;
  const children = new Map<number, number[]>();
  for (const row of table) {
    const list = children.get(row.ppid) ?? [];
    list.push(row.pid);
    children.set(row.ppid, list);
  }
  const descendants: ProcessTreeRow[] = [];
  const pending = [rootPid];
  const seen = new Set<number>([rootPid]);
  while (pending.length > 0) {
    const current = pending.shift()!;
    for (const child of children.get(current) ?? []) {
      if (seen.has(child) || child === process.pid) continue;
      seen.add(child);
      const row = table.find((entry) => entry.pid === child);
      if (row === undefined) return null;
      descendants.push(row);
      pending.push(child);
    }
  }
  const groups = new Map<number, ProcessTreeRow[]>();
  for (const row of descendants) {
    if (row.pgid === ownRow.pgid) return null;
    if (row.pgid === rootOwnership.pgid) continue;
    const list = groups.get(row.pgid) ?? [];
    list.push(row);
    groups.set(row.pgid, list);
  }
  const ownerships: ProcessOwnership[] = [];
  for (const [pgid] of groups) {
    const leader = descendants.find((row) => row.pid === pgid && row.pgid === pgid);
    if (leader === undefined || leader.pid !== leader.pgid || leader.pid === process.pid) {
      return null;
    }
    const ownership = captureOwnedProcessGroup(pgid);
    if (ownership === null) {
      const after = readProcessTree();
      if (after === null) return null;
      if (after.some((row) => row.pgid === pgid)) return null;
      continue;
    }
    if (
      ownership.pid !== pgid || ownership.pgid !== pgid ||
      ownership.startToken !== leader.startToken
    ) {
      return null;
    }
    ownerships.push(ownership);
  }
  return ownerships;
}

function waitForExitWithin(
  exited: Promise<LiveDaemonExit>,
  timeoutMs: number,
): Promise<LiveDaemonExit | undefined> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    exited,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function stopDaemonChild(daemon: OwnedLiveDaemon, graceMs: number): Promise<void> {
  const child = daemon.child;
  if (!daemon.started) {
    if (daemon.spawnError !== undefined) {
      const exit = await waitForExitWithin(daemon.exited, 1_000);
      if (exit === undefined) throw new Error("Live daemon spawn failure exit is unproven");
      return;
    }
    throw new Error("Live daemon process start state is unproven");
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    const exit = await waitForExitWithin(daemon.exited, 1_000);
    if (exit === undefined || (exit.code === null && exit.signal === null)) {
      throw new Error("Live daemon exit state is unproven");
    }
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Escalation below still uses the owned ChildProcess or verified group.
  }
  let exit = await waitForExitWithin(daemon.exited, graceMs);
  if (exit === undefined) {
    if (daemon.ownership !== null) {
      const terminated = await terminateOwnedProcessGroup(daemon.ownership, {
        timeoutMs: 3_000,
      });
      if (terminated !== "confirmed") {
        throw new Error("Live daemon termination could not be confirmed");
      }
    } else {
      try {
        child.kill("SIGKILL");
      } catch {
        throw new Error("Live daemon could not be terminated");
      }
    }
    exit = await waitForExitWithin(daemon.exited, 3_000);
    if (exit === undefined) throw new Error("Live daemon exit could not be confirmed");
  }
  if (
    (exit.code === null && exit.signal === null) ||
    (child.exitCode === null && child.signalCode === null)
  ) {
    throw new Error("Live daemon exit state is unproven");
  }
}

async function stopOwnedDaemon(daemon: OwnedLiveDaemon, graceMs: number): Promise<void> {
  const child = daemon.child;
  if (!daemon.started) {
    await stopDaemonChild(daemon, graceMs);
    return;
  }
  if (daemon.ownership === null) {
    await stopDaemonChild(daemon, graceMs);
    throw new Error("Live daemon process group ownership was not verified");
  }
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  let workerGroups: ProcessOwnership[] = [];
  if (alreadyExited) {
    await stopDaemonChild(daemon, graceMs);
    if (daemon.mayHaveWorkers) {
      throw new Error("Live daemon exited before teardown; worker leftovers are unproven");
    }
  } else {
    if (child.pid === undefined) {
      throw new Error("Live daemon process identity is unavailable");
    }
    const captured = captureDescendantOwnerships(child.pid, daemon.ownership);
    if (captured === null) {
      await stopDaemonChild(daemon, graceMs);
      throw new Error("Live worker process ownership could not be verified");
    }
    workerGroups = captured;
    await stopDaemonChild(daemon, graceMs);
  }
  const daemonState = inspectOwnedProcessGroup(daemon.ownership);
  if (daemonState === "uncertain") {
    throw new Error("Live daemon process group cleanup is unproven");
  }
  if (daemonState === "owned") {
    const result = await terminateOwnedProcessGroup(daemon.ownership, { timeoutMs: 3_000 });
    if (result !== "confirmed" || inspectOwnedProcessGroup(daemon.ownership) !== "gone") {
      throw new Error("Live daemon process group cleanup is unproven");
    }
  }
  for (const ownership of workerGroups) {
    const state = inspectOwnedProcessGroup(ownership);
    if (state === "gone") continue;
    if (state === "uncertain") {
      throw new Error("Live worker process cleanup is unproven");
    }
    const result = await terminateOwnedProcessGroup(ownership, { timeoutMs: 3_000 });
    if (result !== "confirmed" || inspectOwnedProcessGroup(ownership) !== "gone") {
      throw new Error("Live worker process cleanup is unproven");
    }
  }
}

function listLoopIntents(
  store: ReturnType<typeof openStore>,
  loopId: string,
): OutboxIntent[] {
  const intents: OutboxIntent[] = [];
  let afterSequence = 0;
  for (;;) {
    const page = store.listOutboxForLoop(loopId, {
      afterSequence,
      limit: 200,
      includeReconciled: true,
    });
    intents.push(...page.intents);
    if (!page.hasMore) return intents;
    if (page.nextSequence <= afterSequence) {
      throw new Error("Loop outbox pagination stalled");
    }
    afterSequence = page.nextSequence;
  }
}

function assertNoPersistedCredentialMaterial(
  root: string,
  secrets: readonly string[],
): void {
  if (!existsSync(root)) return;
  const needles = liveSecretVariants(secrets).map((value) => Buffer.from(value, "utf8"));
  const visit = (directory: string, relativeDir: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const relative = relativeDir === "" ? name : `${relativeDir}/${name}`;
      const full = join(directory, name);
      const stats = lstatSync(full);
      if (stats.isSymbolicLink()) {
        const target = readlinkSync(full);
        assertNoLiveCredentialText(target, "persisted symlink", secrets);
        continue;
      }
      if (stats.isDirectory()) {
        visit(full, relative);
        continue;
      }
      if (stats.isFile()) {
        const bytes = readFileSync(full);
        for (const needle of needles) {
          if (bytes.includes(needle)) {
            throw new Error("Live credential material persisted in the live home");
          }
        }
      }
    }
  };
  visit(root, "");
}

function expectedCapsView(config: LiveGateConfig): LoopContractView["limits"] {
  return {
    maxAttempts: config.caps.maxAttempts,
    maxIterations: config.caps.maxIterations,
    maxToolCalls: config.caps.maxToolCalls,
    maxDurationMs: config.caps.maxDurationMs,
    maxCostMicros: config.caps.maxCostMicros,
  };
}

describe("opt-in live first loop", () => {
  test(
    "A1.5: real authorized model fixes deterministic fixture with verified local commit and bounded usage",
    async () => {
      let config: LiveGateConfig;
      let identity: CandidateIdentity;
      try {
        config = parseLiveGate(process.env);
        identity = assertCleanDetachedCandidate(CANDIDATE_ROOT, config.candidateSha);
      } catch (error) {
        if (error instanceof LiveGateError) throw new Error(error.message);
        throw new Error("LIVE_CONFIG_INVALID: Live gate inputs could not be verified");
      }

      const secretHash = liveKeyDigest(config.apiKey);
      const secrets = [config.apiKey, secretHash] as const;
      let home: DaemonHome | undefined;
      let repo: GitRepoFixture | undefined;
      let daemon: OwnedLiveDaemon | undefined;
      let client: LooperClient | undefined;
      let resourcePaths: LiveWorkerResourcePaths | undefined;
      let failure: unknown;
      let cleanupFailure: unknown;
      let evidenceLine: string | undefined;

      try {
        home = createDaemonHome("lo-");
        resourcePaths = writeLiveWorkerResources(home.home, config);
        for (const file of [
          resourcePaths.resourcesPath,
          resourcePaths.authPath,
          resourcePaths.modelsPath,
        ]) {
          const stats = lstatSync(file);
          assertLive(
            stats.isFile() && !stats.isSymbolicLink() && (stats.mode & 0o077) === 0,
            "Live worker resource file is not private",
          );
        }
        for (const directory of [
          resourcePaths.workerHome,
          join(resourcePaths.workerHome, ".looper"),
          resourcePaths.resourceDir,
        ]) {
          const stats = lstatSync(directory);
          assertLive(
            stats.isDirectory() && !stats.isSymbolicLink() && (stats.mode & 0o077) === 0,
            "Live worker resource directory is not private",
          );
        }
        assertNoLiveCredentialText(
          readFileSync(resourcePaths.resourcesPath, "utf8") +
            readFileSync(resourcePaths.modelsPath, "utf8"),
          "non-secret worker resource files",
          secrets,
        );

        repo = createGitRepoFixture({
          prefix: "lo-e2e-",
          initialFiles: {
            "value.txt": "broken\n",
            "README.md": "base readme\n",
            "guide.txt": "base guide\n",
          },
        });
        assertLive(
          repo.git(["remote"]).stdout.trim() === "",
          "Live fixture repository must not have remotes",
        );
        const initialBranch = repo.branch();
        assertLive(initialBranch === "main", "Live fixture branch is unexpected");
        const baseSha = repo.headSha();
        repo.write("README.md", "user staged readme edit\n");
        repo.stage("README.md");
        repo.write("guide.txt", "user unstaged guide edit\n");
        repo.write("scratch.txt", "user untracked scratch\n");
        const statusBefore = repo.git(["status", "--porcelain=v1", "-uall"]).stdout;
        const snapshotBefore = repo.snapshotSource();

        const checkScript = [
          "const fs = require('node:fs');",
          "let value = '';",
          "try { value = fs.readFileSync('value.txt', 'utf8'); } catch { process.exit(1); }",
          "process.exit(value === 'fixed\\n' ? 0 : 1);",
        ].join(" ");
        const checkArgv = [process.execPath, "-e", checkScript];
        const initialCheck = spawnSync(checkArgv[0]!, checkArgv.slice(1), {
          cwd: repo.projectRoot,
          env: liveChildEnv(home.userHome),
          encoding: "utf8",
          shell: false,
          timeout: 5_000,
        });
        assertLive(
          initialCheck.status === 1,
          "Deterministic fixture must fail the trusted check before the live run",
        );

        daemon = spawnLiveDaemon(identity.entries.daemon, home);
        assertNoLiveCredentialText(
          daemon.child.spawnargs.join("\0"),
          "daemon arguments",
          secrets,
        );
        await waitForDaemonReady(daemon, 10_000);
        const daemonOwnership = daemon.child.pid === undefined
          ? null
          : captureOwnedProcessGroup(daemon.child.pid);
        assertLive(
          daemonOwnership !== null,
          "Live daemon process group ownership could not be verified",
        );
        daemon.ownership = daemonOwnership;
        client = await createClient({
          socketPath: home.socketPath,
          installation: home.config.installation,
          client: "test",
          deadlineMs: 10_000,
        });
        const status = await client.status();
        assertLive(status.ready === true, "Live daemon did not report ready");

        const source: LoopGoalSource = {
          kind: "plain",
          goal:
            "Read value.txt and use the edit tool to replace the line `broken` with `fixed` so that " +
            "value.txt contains exactly `fixed` followed by a newline. Do not modify any other file.",
          acceptance: [{
            id: "A1",
            statement: "Committed value.txt contains exactly fixed followed by one newline",
          }],
          checks: [{
            id: "deterministic-check",
            argv: checkArgv,
            timeoutMs: 5_000,
          }],
          review: { path: "independent", required: true },
          policy: { mode: "goal", delivery: "local" },
          limits: expectedCapsView(config),
          model: { provider: config.provider.id, model: config.model },
        };

        const preview = await client.previewLoop({ projectPath: repo.projectRoot, source });
        assertLive(
          preview.confirmationRequired === true && preview.executionStarted === false,
          "Live preview must require confirmation and not execute work",
        );
        assertLive(
          preview.contentDigest === preview.contract.contentDigest,
          "Live preview content digest is inconsistent",
        );
        assertLive(
          /^[0-9a-f]{64}$/.test(preview.configDigest ?? ""),
          "Live preview configuration digest is missing",
        );
        assertLive(
          preview.contract.model.provider === config.provider.id &&
            preview.contract.model.model === config.model,
          "Live preview model does not match the approved profile",
        );
        const previewLimits = preview.contract.limits;
        assertLive(
          previewLimits.maxAttempts === config.caps.maxAttempts &&
            previewLimits.maxIterations === config.caps.maxIterations &&
            previewLimits.maxToolCalls === config.caps.maxToolCalls &&
            previewLimits.maxDurationMs === config.caps.maxDurationMs &&
            previewLimits.maxCostMicros === config.caps.maxCostMicros,
          "Live preview limits do not match the explicit caps",
        );
        assertLive(
          preview.contract.baseSha === baseSha,
          "Live preview base does not match the fixture commit",
        );
        assertLive(
          JSON.stringify(preview.contract.excludedDirtyPaths) ===
            JSON.stringify(["README.md", "guide.txt", "scratch.txt"]),
          "Live preview exclusions do not match the dirty fixture",
        );
        assertNoLiveCredentialText(
          JSON.stringify(preview),
          "preview response",
          secrets,
        );

        const rechecked = assertCleanDetachedCandidate(CANDIDATE_ROOT, config.candidateSha);
        assertLive(
          rechecked.sha === identity.sha && rechecked.root === identity.root &&
            rechecked.entries.daemon === identity.entries.daemon,
          "Candidate identity changed before dispatch",
        );
        daemon.mayHaveWorkers = true;
        const started = await client.startLoop({
          projectPath: repo.projectRoot,
          source,
          confirmedDigest: preview.contentDigest,
          configDigest: preview.configDigest!,
          confirm: true,
        }, { key: "live-e2e-start" });
        assertLive(
          started.loopId.length > 0 && started.runId.length > 0,
          "Live loop did not return stable identifiers",
        );

        const waitMs = Math.min(
          1_100_000,
          Math.max(30_000, config.caps.maxDurationMs * (config.caps.maxAttempts + 2) + 30_000),
        );
        const inspected = await waitForTerminal(client, started.loopId, waitMs);
        if (inspected.observed !== "completed") {
          throw new Error(
            sanitizeLiveText(
              `Live loop did not complete (observed=${inspected.observed}; ` +
                `reason=${inspected.blockedReason ?? "none"})`,
              { secrets, maxBytes: 512 },
            ),
          );
        }
        assertLive(inspected.desired === "completed", "Live loop desired state is not completed");
        assertLive(
          inspected.latestEvidence !== null &&
            inspected.latestEvidence.decision === "passed" &&
            inspected.latestEvidence.current === true &&
            inspected.latestEvidence.complete === true,
          "Live loop evidence is not a current complete pass",
        );
        assertLive(
          inspected.pendingEffects.length === 0 &&
            inspected.pendingEffectsTruncated !== true,
          "Live loop has unresolved or truncated pending effects",
        );
        const inspectedWorkspace = inspected.workspace;
        assertLive(
          inspectedWorkspace !== null && inspectedWorkspace !== undefined &&
            inspectedWorkspace.status === "ready",
          "Live loop workspace is not ready",
        );
        const inspectedCommit = inspected.commit;
        assertLive(
          inspectedCommit !== null && inspectedCommit !== undefined &&
            inspectedCommit.status === "committed" &&
            inspectedCommit.changed === true &&
            typeof inspectedCommit.commitSha === "string",
          "Live loop did not report a committed changed local tree",
        );
        const commitSha = inspectedCommit.commitSha;
        const branchRef = inspectedWorkspace.branchRef;
        assertNoLiveCredentialText(JSON.stringify(inspected), "loop inspection", secrets);

        const listed = await client.listLoops({
          projectId: preview.contract.project.projectId,
          limit: 10,
        });
        assertLive(
          listed.loops.some((loop) =>
            loop.loopId === started.loopId && loop.observed === "completed"),
          "Live loop is not visible as completed in the loop list",
        );
        assertNoLiveCredentialText(JSON.stringify(listed), "loop list", secrets);
        const logs = await client.readLoopLogs({ loopId: started.loopId, limit: 200 });
        assertLive(logs.entries.length > 0, "Live loop logs are empty");
        assertLive(
          logs.entries.some((entry) => entry.type === "worker.handoff") &&
            logs.entries.some((entry) => entry.type === "evidence.recorded") &&
            logs.entries.some((entry) => entry.type === "goal.completed"),
          "Live loop logs are missing expected lifecycle events",
        );
        assertNoLiveCredentialText(JSON.stringify(logs), "loop logs", secrets);

        const expectedBranchRef = `refs/heads/looper/${inspectedWorkspace.workspaceId}`;
        assertLive(
          branchRef === expectedBranchRef,
          "Live commit is not on the exact owned workspace branch",
        );
        const branchHead = repo.git(["rev-parse", "--verify", expectedBranchRef]).stdout.trim();
        assertLive(branchHead === commitSha, "Exact owned branch head does not match the commit");
        const workspaceBranches = repo.git([
          "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/looper",
        ]).stdout.trim().split("\n").filter((line) => line.length > 0);
        assertLive(
          workspaceBranches.length === 1 &&
            workspaceBranches[0] === `${expectedBranchRef} ${commitSha}`,
          "Live workspace branch references are not exact",
        );
        const parentLine = repo.git([
          "rev-list", "--parents", "-n", "1", commitSha,
        ]).stdout.trim();
        assertLive(
          parentLine === `${commitSha} ${baseSha}`,
          "Live commit must have exactly the single confirmed base parent",
        );
        const parentSha = baseSha;
        assertLive(
          repo.git([
            "rev-list", "--count", `${baseSha}..${expectedBranchRef}`,
          ]).stdout.trim() === "1",
          "Live workspace branch must contain exactly one commit",
        );
        const changedPaths = repo.git([
          "diff-tree", "--no-commit-id", "--name-status", "-r", baseSha, commitSha,
        ]).stdout.trim();
        assertLive(changedPaths === "M\tvalue.txt", "Live commit changed unexpected paths");
        const rawDiffLines = repo.git([
          "diff-tree", "--raw", "--no-commit-id", "-r", baseSha, commitSha,
        ]).stdout.trim().split("\n").filter((line) => line.length > 0);
        assertLive(rawDiffLines.length === 1, "Live commit raw diff is not singular");
        const rawDiff = /^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) M\tvalue\.txt$/
          .exec(rawDiffLines[0]!);
        assertLive(rawDiff !== null, "Live commit raw diff shape is not exact");
        assertLive(
          rawDiff[1] === "100644" && rawDiff[2] === "100644",
          "Live commit blob modes are not exactly 100644",
        );
        const baseValueBlob = repo.git(["rev-parse", `${baseSha}:value.txt`]).stdout.trim();
        const committedValueBlob = rawDiff[4]!;
        assertLive(
          rawDiff[3] === baseValueBlob && committedValueBlob !== baseValueBlob,
          "Live commit blob identities do not match the base and candidate",
        );
        const treeLines = repo.git(["ls-tree", "-r", commitSha]).stdout.trim()
          .split("\n").filter((line) => line.length > 0);
        assertLive(treeLines.length === 3, "Live commit tree entry count is not exact");
        const treeBlobs = new Map<string, string>();
        for (const line of treeLines) {
          const match = /^(\d{6}) blob ([0-9a-f]{40,64})\t(.+)$/.exec(line);
          assertLive(
            match !== null && match[1] === "100644",
            "Live commit tree blob mode or shape is not exact",
          );
          const path = match[3]!;
          const blob = match[2]!;
          assertLive(!treeBlobs.has(path), "Live commit tree contains duplicate paths");
          treeBlobs.set(path, blob);
        }
        assertLive(
          [...treeBlobs.keys()].sort().join("\n") === "README.md\nguide.txt\nvalue.txt",
          "Live commit file set differs from the fixture tree",
        );
        assertLive(
          treeBlobs.get("value.txt") === committedValueBlob,
          "Live commit tree value blob differs from the raw diff",
        );
        assertLive(
          treeBlobs.get("README.md") ===
            repo.git(["rev-parse", `${baseSha}:README.md`]).stdout.trim() &&
            treeBlobs.get("guide.txt") ===
            repo.git(["rev-parse", `${baseSha}:guide.txt`]).stdout.trim(),
          "Live commit changed an untouched tracked blob",
        );
        const committedValue = repo.git(["cat-file", "blob", `${commitSha}:value.txt`]).stdout;
        assertLive(committedValue === "fixed\n", "Committed value.txt does not satisfy the oracle");
        assertLive(
          repo.git(["cat-file", "blob", `${commitSha}:README.md`]).stdout === "base readme\n",
          "Committed README differs from the base tree",
        );
        assertLive(
          repo.git(["cat-file", "blob", `${commitSha}:guide.txt`]).stdout === "base guide\n",
          "Committed guide differs from the base tree",
        );
        const oracleDir = join(home.root, "oracle");
        mkdirSync(oracleDir, { mode: 0o700 });
        writeFileSync(join(oracleDir, "value.txt"), committedValue, { mode: 0o600 });
        const oracleCheck = spawnSync(checkArgv[0]!, checkArgv.slice(1), {
          cwd: oracleDir,
          env: liveChildEnv(home.userHome),
          encoding: "utf8",
          shell: false,
          timeout: 5_000,
        });
        assertLive(
          oracleCheck.status === 0,
          "Trusted deterministic check failed on committed content",
        );

        const snapshotAfter = repo.snapshotSource();
        assertLive(
          snapshotAfter.branch === initialBranch && snapshotAfter.branch === snapshotBefore.branch,
          "Primary checkout branch changed",
        );
        assertLive(
          snapshotAfter.headSha === baseSha && snapshotAfter.headSha === snapshotBefore.headSha,
          "Primary checkout HEAD changed",
        );
        assertLive(
          snapshotBefore.index !== null && snapshotAfter.index !== null &&
            snapshotAfter.index.equals(snapshotBefore.index),
          "Primary checkout index bytes changed",
        );
        assertLive(
          snapshotAfter.files.length === snapshotBefore.files.length &&
            snapshotAfter.files.every((entry, index) => {
              const before = snapshotBefore.files[index]!;
              if (
                entry.path !== before.path || entry.type !== before.type ||
                entry.mode !== before.mode
              ) {
                return false;
              }
              if (entry.type === "file") {
                return entry.bytes !== undefined && before.bytes !== undefined &&
                  entry.bytes.equals(before.bytes);
              }
              if (entry.type === "symlink") return entry.link === before.link;
              return true;
            }),
          "Primary checkout tracked or untracked bytes changed",
        );
        assertLive(
          repo.git(["status", "--porcelain=v1", "-uall"]).stdout === statusBefore,
          "Primary checkout Git status changed",
        );
        assertLive(
          repo.readText("README.md") === "user staged readme edit\n" &&
            repo.readText("guide.txt") === "user unstaged guide edit\n" &&
            repo.readText("scratch.txt") === "user untracked scratch\n",
          "Primary checkout dirty edits changed",
        );
        assertLive(repo.git(["remote"]).stdout.trim() === "", "Fixture acquired a remote");
        assertLive(
          repo.git(["for-each-ref", "refs/remotes"]).stdout.trim() === "",
          "Fixture acquired remote refs",
        );

        await client.close();
        client = undefined;
        await stopOwnedDaemon(daemon, 10_000);
        const daemonStopped = daemon;
        daemon = undefined;
        assertNoLiveCredentialText(
          `${daemonStopped.stdoutLines.join("\n")}\n${daemonStopped.stderrLines.join("\n")}`,
          "daemon output",
          secrets,
        );
        removeLiveWorkerCredentials(resourcePaths);
        assertLive(
          !existsSync(resourcePaths.authPath),
          "Live credential file was not removed before the persistence scan",
        );

        const store = openStore(home.home, { clock: () => new Date() });
        try {
          const loop = store.getLoop(started.loopId);
          assertLive(
            loop !== undefined && loop.desired === "completed" && loop.observed === "completed",
            "Stored loop is not completed",
          );
          const contractRecord = store.getContract(started.loopId, loop.contractRevision);
          assertLive(
            contractRecord !== undefined &&
              contractRecord.contentDigest === preview.contentDigest &&
              contractRecord.contract.baseSha === baseSha,
            "Stored contract binding differs from the confirmed preview",
          );
          const task = store.getTaskForLoop(started.loopId);
          assertLive(task !== undefined && task.status === "verified", "Stored task is not verified");
          const run = store.getRun(task.runId);
          assertLive(
            run !== undefined && run.status === "succeeded" && run.baseSha === baseSha,
            "Stored run is not succeeded",
          );
          const attempts = store.listAttempts({ loopId: started.loopId }, 500);
          const workerAttempts = attempts.filter((attempt) => attempt.role === "worker");
          const reviewerAttempts = attempts.filter((attempt) => attempt.role === "reviewer");
          assertLive(
            workerAttempts.length >= 1 && reviewerAttempts.length >= 1,
            "Stored worker or reviewer attempt is missing",
          );
          assertLive(
            attempts.length <= config.caps.maxAttempts,
            "Stored attempt count exceeds the explicit cap",
          );
          for (const attempt of attempts) {
            assertLive(
              attempt.provider === config.provider.id && attempt.model === config.model,
              "Stored attempt provider or model differs from the approved profile",
            );
            const lease = store.getLeaseForAttempt(attempt.attemptId);
            assertLive(
              lease !== undefined && lease.status !== "active",
              "Stored attempt lease remains active",
            );
            const reservation = store.getReservation(attempt.reservationId);
            assertLive(
              reservation !== undefined && reservation.status === "settled" &&
                reservation.finalReported === true,
              "Stored attempt reservation is unresolved",
            );
          }
          const workerIds = new Set(workerAttempts.map((attempt) => attempt.attemptId));
          for (const reviewer of reviewerAttempts) {
            assertLive(
              !workerIds.has(reviewer.attemptId),
              "Reviewer reused a worker attempt identity",
            );
          }

          const evidenceList = store.listEvidence({ loopId: started.loopId }, 500);
          const evidence = evidenceList[evidenceList.length - 1];
          assertLive(
            evidence !== undefined && evidence.decision === "passed" &&
              evidence.current === true && evidence.complete === true &&
              evidence.changed === true,
            "Stored evidence is not a current complete changed pass",
          );
          assertLive(
            workerIds.has(evidence.workerAttemptId),
            "Stored evidence does not bind a worker attempt",
          );
          assertLive(
            evidence.checks.length > 0 &&
              evidence.checks.every((check) => check.status === "passed" && check.complete),
            "Stored checks are not complete passes",
          );
          assertLive(
            evidence.checks.some((check) =>
              check.id === "deterministic-check" && check.scope === "full" &&
              check.status === "passed" && check.complete && check.exitCode === 0),
            "Stored trusted check evidence is missing or failed",
          );
          assertLive(
            evidence.acceptance.length > 0 &&
              evidence.acceptance.every((item) => item.passed === true &&
                item.complete === true),
            "Stored acceptance evidence is incomplete",
          );
          const review = evidence.review;
          assertLive(
            review !== null && review.independent === true && review.complete === true &&
              review.verdict === "approved",
            "Stored independent review evidence is invalid",
          );
          assertLive(
            review.criteria.length > 0 &&
              review.criteria.every((criterion) =>
                criterion.passed === true && criterion.complete === true),
            "Stored review criteria are incomplete",
          );
          assertLive(
            reviewerAttempts.some((attempt) => attempt.attemptId === review.reviewerAttemptId),
            "Stored review attempt does not match a reviewer attempt",
          );
          if (evidence.workerId !== undefined) {
            assertLive(
              review.reviewerId !== evidence.workerId,
              "Stored reviewer identity equals the worker identity",
            );
          }

          const writerAttempt = store.getAttempt(evidence.workerAttemptId);
          const reviewerAttempt = store.getAttempt(review.reviewerAttemptId);
          assertLive(
            writerAttempt !== undefined && writerAttempt.role === "worker",
            "Stored evidence does not bind an actual writer attempt",
          );
          assertLive(
            reviewerAttempt !== undefined && reviewerAttempt.role === "reviewer",
            "Stored review does not bind an actual reviewer attempt",
          );
          assertLive(
            writerAttempt.attemptId !== reviewerAttempt.attemptId &&
              writerAttempt.taskId === reviewerAttempt.taskId &&
              writerAttempt.runId === reviewerAttempt.runId,
            "Bound writer and reviewer attempts are not independent",
          );
          const boundAttempts = [
            { label: "writer", role: "worker", attempt: writerAttempt, requireTools: true },
            { label: "reviewer", role: "reviewer", attempt: reviewerAttempt, requireTools: false },
          ] as const;
          let boundAttemptsCharged = 0;
          for (const bound of boundAttempts) {
            const attempt = bound.attempt;
            assertLive(
              attempt.provider === config.provider.id && attempt.model === config.model,
              `Bound ${bound.label} attempt provider or model differs from the approved profile`,
            );
            const reservation = store.getReservation(attempt.reservationId);
            assertLive(
              reservation !== undefined &&
                reservation.loopId === started.loopId &&
                reservation.runId === attempt.runId &&
                reservation.taskId === attempt.taskId &&
                reservation.attemptId === attempt.attemptId &&
                reservation.role === bound.role &&
                reservation.status === "settled" &&
                reservation.finalReported === true &&
                reservation.pricingKind === "priced",
              `Bound ${bound.label} reservation is not priced and settled`,
            );
            assertLive(
              reservation.requested.attempts === 1 && reservation.requested.costMicros > 0,
              `Bound ${bound.label} reservation request is not positive`,
            );
            for (const dimension of [
              "attempts", "iterations", "toolCalls", "durationMs", "costMicros",
            ] as const) {
              assertLive(
                reservation.outstanding[dimension] === 0,
                `Bound ${bound.label} reservation retains outstanding ${dimension}`,
              );
            }
            const boundReceipts = store.listUsageReceipts({
              loopId: started.loopId,
              attemptId: attempt.attemptId,
            }, 500);
            assertLive(
              boundReceipts.length >= 1,
              `Bound ${bound.label} has no usage receipts`,
            );
            assertLive(
              boundReceipts.every((receipt) =>
                receipt.loopId === started.loopId &&
                receipt.attemptId === attempt.attemptId &&
                receipt.reservationId === reservation.reservationId &&
                receipt.certainty === "exact" &&
                receipt.charged === true &&
                receipt.stale === false &&
                (receipt.status === "settled" || receipt.status === "reconciled")),
              `Bound ${bound.label} usage receipts are not exact charged settlement`,
            );
            const finals = boundReceipts.filter((receipt) => receipt.final === true);
            assertLive(
              finals.length === 1 && finals[0]!.decisionApplied === true &&
                finals[0]!.charged === true && finals[0]!.certainty === "exact",
              `Bound ${bound.label} final charged usage decision is missing`,
            );
            let sumAttempts = 0;
            let sumIterations = 0;
            let sumToolCalls = 0;
            let sumDurationMs = 0;
            let sumCostMicros = 0;
            for (const receipt of boundReceipts) {
              sumAttempts += receipt.usage.attempts;
              sumIterations += receipt.usage.iterations;
              sumToolCalls += receipt.usage.toolCalls;
              sumDurationMs += receipt.usage.durationMs;
              sumCostMicros += receipt.usage.costMicros;
            }
            assertLive(
              sumAttempts === 1 && sumIterations > 0 && sumCostMicros > 0 &&
                sumDurationMs >= 0 && sumToolCalls >= 0,
              `Bound ${bound.label} usage lacks actual charged exact consumption`,
            );
            if (bound.requireTools) {
              assertLive(
                sumToolCalls > 0,
                "Bound writer usage lacks observed tool calls",
              );
            }
            boundAttemptsCharged += sumAttempts;
          }
          assertLive(
            boundAttemptsCharged === 2,
            "Bound writer and reviewer did not both charge one exact attempt",
          );

          const commits = store.listCommitOperations({ loopId: started.loopId }, 500);
          const commitOperation = commits[commits.length - 1];
          assertLive(
            commitOperation !== undefined && commitOperation.status === "committed" &&
              commitOperation.commitSha === commitSha &&
              commitOperation.branchRef === branchRef &&
              commitOperation.baseSha === baseSha &&
              commitOperation.parentSha === baseSha &&
              commitOperation.evidenceId === evidence.evidenceId,
            "Stored commit operation binding differs from the verified commit",
          );
          const treeSha = repo.git(["rev-parse", `${commitSha}^{tree}`]).stdout.trim();
          assertLive(
            typeof commitOperation.treeSha === "string" &&
              /^[0-9a-f]{40,64}$/.test(commitOperation.treeSha) &&
              commitOperation.treeSha === treeSha,
            "Stored commit tree does not match the Git tree",
          );

          const workspace = store.getLatestWorkspaceForLoop(started.loopId);
          assertLive(
            workspace !== undefined && workspace.status === "ready" &&
              workspace.branchRef === branchRef,
            "Stored workspace is unresolved",
          );
          const checkpoint = store.getActiveCheckpoint(workspace.workspaceId);
          assertLive(
            checkpoint !== undefined && checkpoint.pendingEffects.length === 0,
            "Stored checkpoint retains pending effects",
          );
          assertLive(store.getActiveLease() === undefined, "Stored active lease remains");

          const intents = listLoopIntents(store, started.loopId);
          assertLive(intents.length > 0, "Stored loop outbox is empty");
          assertLive(
            intents.every((intent) => intent.status === "reconciled"),
            "Stored loop has unresolved outbox effects",
          );
          const reservations = store.listReservations({ loopId: started.loopId }, 500);
          assertLive(
            reservations.length >= 2 &&
              reservations.every((reservation) =>
                reservation.status === "settled" && reservation.finalReported === true &&
                reservation.pricingKind === "priced"),
            "Stored reservations are unresolved or unpriced",
          );
          const allReceipts = store.listUsageReceipts({ loopId: started.loopId }, 500);
          assertLive(
            allReceipts.length >= 2 &&
              allReceipts.every((receipt) =>
                receipt.certainty === "exact" && receipt.charged === true &&
                receipt.stale === false &&
                (receipt.status === "settled" || receipt.status === "reconciled")),
            "Stored loop usage receipts are not exact charged settlement",
          );
          const expectedSpent = {
            attempts: 0,
            iterations: 0,
            toolCalls: 0,
            durationMs: 0,
            costMicros: 0,
          };
          for (const receipt of allReceipts) {
            expectedSpent.attempts += receipt.usage.attempts;
            expectedSpent.iterations += receipt.usage.iterations;
            expectedSpent.toolCalls += receipt.usage.toolCalls;
            expectedSpent.durationMs += receipt.usage.durationMs;
            expectedSpent.costMicros += receipt.usage.costMicros;
          }

          const totals = store.getLedgerTotals({ loopId: started.loopId });
          const dimensions = [
            ["attempts", config.caps.maxAttempts],
            ["iterations", config.caps.maxIterations],
            ["toolCalls", config.caps.maxToolCalls],
            ["durationMs", config.caps.maxDurationMs],
            ["costMicros", config.caps.maxCostMicros],
          ] as const;
          for (const [dimension, limit] of dimensions) {
            const spent = totals.spent[dimension];
            const outstanding = totals.outstanding[dimension];
            assertLive(
              Number.isSafeInteger(spent) && spent >= 0 && spent <= limit,
              `Stored ledger ${dimension} spent is outside the explicit cap`,
            );
            assertLive(
              Number.isSafeInteger(outstanding) && outstanding === 0,
              `Stored ledger ${dimension} has outstanding reservations`,
            );
            assertLive(
              spent === expectedSpent[dimension],
              `Stored ledger ${dimension} differs from charged receipt totals`,
            );
            assertLive(
              inspected.usage[dimension] === spent,
              `Loop inspection ${dimension} usage differs from the ledger`,
            );
          }
          assertLive(
            totals.spent.attempts >= 2 && totals.spent.iterations > 0 &&
              totals.spent.toolCalls > 0 && totals.spent.durationMs > 0 &&
              totals.spent.costMicros > 0,
            "Stored ledger lacks actual bound worker and reviewer usage",
          );
          const candidateEvidence = JSON.stringify({
            liveGate: "A1.5",
            status: "passed",
            candidateSha: identity.sha,
            account: config.account,
            provider: config.provider.id,
            model: config.model,
            caps: config.caps,
            loopId: started.loopId,
            commitSha,
            parentSha,
            branchRef,
            treeSha,
            usage: inspected.usage,
          });
          assertLive(
            !candidateEvidence.includes("\n") &&
              Buffer.byteLength(candidateEvidence, "utf8") <= 4096,
            "Live evidence output is not a bounded single line",
          );
          assertNoLiveCredentialText(candidateEvidence, "live evidence output", secrets);
          evidenceLine = candidateEvidence;
        } finally {
          store.close();
        }

        assertNoPersistedCredentialMaterial(home.home, secrets);
      } catch (error) {
        failure = error;
      } finally {
        try {
          if (client !== undefined) await client.close();
        } catch (error) {
          cleanupFailure ??= error;
        }
        if (daemon !== undefined) {
          try {
            await stopOwnedDaemon(daemon, 8_000);
          } catch (error) {
            cleanupFailure ??= error;
          }
        }
        try {
          if (resourcePaths !== undefined) removeLiveWorkerCredentials(resourcePaths);
        } catch (error) {
          cleanupFailure ??= error;
        }
        try {
          repo?.dispose();
        } catch (error) {
          cleanupFailure ??= error;
        }
        try {
          home?.dispose();
        } catch (error) {
          cleanupFailure ??= error;
        }
      }

      if (failure !== undefined) {
        const primary = errorMessage(failure, secrets);
        const cleanup = cleanupFailure === undefined
          ? ""
          : `; teardown: ${errorMessage(cleanupFailure, secrets)}`;
        throw new Error(sanitizeLiveText(`${primary}${cleanup}`, {
          secrets,
          maxBytes: 1024,
        }));
      }
      if (cleanupFailure !== undefined) {
        throw new Error(
          sanitizeLiveText(
            `Live teardown failed: ${errorMessage(cleanupFailure, secrets)}`,
            { secrets, maxBytes: 1024 },
          ),
        );
      }
      if (evidenceLine !== undefined) {
        assertNoLiveCredentialText(evidenceLine, "live evidence output", secrets);
        process.stdout.write(`${evidenceLine}\n`);
      }
    },
    LIVE_TEST_TIMEOUT_MS,
  );
});
