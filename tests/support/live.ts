import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync,
} from "node:fs";
import { devNull } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { redactBoundedText } from "@looper/daemon";

export const LIVE_ENV = Object.freeze({
  consent: "LOOPER_LIVE",
  account: "LOOPER_LIVE_ACCOUNT",
  provider: "LOOPER_LIVE_PROVIDER",
  model: "LOOPER_LIVE_MODEL",
  apiKey: "LOOPER_LIVE_API_KEY",
  candidateSha: "LOOPER_LIVE_CANDIDATE_SHA",
  maxAttempts: "LOOPER_LIVE_MAX_ATTEMPTS",
  maxIterations: "LOOPER_LIVE_MAX_ITERATIONS",
  maxToolCalls: "LOOPER_LIVE_MAX_TOOL_CALLS",
  maxDurationMs: "LOOPER_LIVE_MAX_DURATION_MS",
  maxCostMicros: "LOOPER_LIVE_MAX_COST_MICROS",
  contextWindow: "LOOPER_LIVE_CONTEXT_WINDOW",
  maxOutputTokens: "LOOPER_LIVE_MAX_OUTPUT_TOKENS",
  priceInput: "LOOPER_LIVE_PRICE_INPUT_MICROS_PER_MILLION_TOKENS",
  priceOutput: "LOOPER_LIVE_PRICE_OUTPUT_MICROS_PER_MILLION_TOKENS",
  priceCacheRead: "LOOPER_LIVE_PRICE_CACHE_READ_MICROS_PER_MILLION_TOKENS",
  priceCacheWrite: "LOOPER_LIVE_PRICE_CACHE_WRITE_MICROS_PER_MILLION_TOKENS",
} as const);

export const LIVE_PROVIDER_PROFILES = Object.freeze({
  openai: Object.freeze({
    id: "openai",
    baseUrl: "https://api.openai.com/v1",
    api: "openai-completions",
  }),
  anthropic: Object.freeze({
    id: "anthropic",
    baseUrl: "https://api.anthropic.com",
    api: "anthropic-messages",
  }),
} as const);

export type LiveProviderId = keyof typeof LIVE_PROVIDER_PROFILES;
export interface LiveProviderProfile {
  readonly id: LiveProviderId;
  readonly baseUrl: string;
  readonly api: "openai-completions" | "anthropic-messages";
}

export const LIVE_GATE_BOUNDS = Object.freeze({
  maxAttempts: Object.freeze({ min: 2, max: 4 }),
  maxIterations: Object.freeze({ min: 4, max: 16 }),
  maxToolCalls: Object.freeze({ min: 4, max: 32 }),
  maxDurationMs: Object.freeze({ min: 15_000, max: 300_000 }),
  maxCostMicros: Object.freeze({ min: 100_000, max: 5_000_000 }),
  contextWindow: Object.freeze({ min: 8_000, max: 1_000_000 }),
  maxOutputTokens: Object.freeze({ min: 64, max: 4_096 }),
  priceInput: Object.freeze({ min: 1, max: 100_000_000 }),
  priceOutput: Object.freeze({ min: 1, max: 100_000_000 }),
  priceCache: Object.freeze({ min: 0, max: 100_000_000 }),
} as const);

export type LiveGateErrorCode =
  | "LIVE_CONSENT_REQUIRED"
  | "LIVE_CONFIG_INVALID"
  | "CANDIDATE_UNVERIFIED";

export class LiveGateError extends Error {
  constructor(readonly code: LiveGateErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "LiveGateError";
  }
}

export type LiveGateEnvironment = Readonly<Record<string, string | undefined>>;

export interface LiveCaps {
  readonly maxAttempts: number;
  readonly maxIterations: number;
  readonly maxToolCalls: number;
  readonly maxDurationMs: number;
  readonly maxCostMicros: number;
}

export interface LiveModelLimits {
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
}

export interface LivePricing {
  readonly inputMicrosPerMillionTokens: number;
  readonly outputMicrosPerMillionTokens: number;
  readonly cacheReadMicrosPerMillionTokens: number;
  readonly cacheWriteMicrosPerMillionTokens: number;
}

export interface LiveGateConfig {
  readonly account: string;
  readonly provider: LiveProviderProfile;
  readonly model: string;
  readonly apiKey: string;
  readonly candidateSha: string;
  readonly caps: LiveCaps;
  readonly modelLimits: LiveModelLimits;
  readonly pricing: LivePricing;
}

export interface LiveWorkerResourceFiles {
  readonly resources: {
    readonly version: 1;
    readonly tools: {
      readonly worker: readonly ["read", "edit"];
      readonly reviewer: readonly ["read"];
    };
    readonly limits: {
      readonly maxOutputTokens: number;
      readonly maxPromptBytes: number;
      readonly maxToolOutputBytes: number;
      readonly toolHeadroomTokens: number;
      readonly marginTokens: number;
    };
    readonly retry: {
      readonly maxRetries: 0;
      readonly baseDelayMs: number;
      readonly maxAgentDelayMs: number;
    };
    readonly compaction: {
      readonly enabled: false;
      readonly reserveTokens: number;
      readonly keepRecentTokens: number;
    };
    readonly thinkingLevel: "off";
  };
  readonly auth: Record<string, { readonly type: "api_key"; readonly key: string }>;
  readonly models: {
    readonly providers: Record<string, {
      readonly baseUrl: string;
      readonly api: string;
      readonly models: readonly [{
        readonly id: string;
        readonly name: string;
        readonly reasoning: false;
        readonly input: readonly ["text"];
        readonly contextWindow: number;
        readonly maxTokens: number;
        readonly cost: {
          readonly input: number;
          readonly output: number;
          readonly cacheRead: number;
          readonly cacheWrite: number;
        };
      }];
    }>;
  };
}

export interface LiveWorkerResourcePaths {
  readonly workerHome: string;
  readonly resourceDir: string;
  readonly resourcesPath: string;
  readonly authPath: string;
  readonly modelsPath: string;
}

export interface CandidateIdentity {
  readonly root: string;
  readonly sha: string;
  readonly version: string;
  readonly entries: {
    readonly daemon: string;
    readonly cli: string;
    readonly worker: string;
    readonly manifest: string;
  };
}

const CONTROL = /[\x00-\x1f\x7f]/;
const ACCOUNT_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,63}$/;
const PRODUCTION_ACCOUNT = /(^|[._:-])(?:prod|production)(?:[._:-]|$)/i;
const MODEL_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const CANONICAL_INTEGER = /^(0|[1-9][0-9]*)$/;
const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SAFE_ENV_KEY = /^LOOPER_LIVE_[A-Z0-9_]{1,96}$/;

const ALLOWED_ENV_KEYS = new Set<string>(Object.values(LIVE_ENV));

function fail(code: LiveGateErrorCode, detail: string): never {
  throw new LiveGateError(code, detail);
}

function invalid(detail: string): never {
  fail("LIVE_CONFIG_INVALID", detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(env: LiveGateEnvironment, key: string): string {
  const value = env[key];
  if (typeof value !== "string" || value.length === 0) {
    invalid(`${key} is required`);
  }
  return value;
}

function boundedInteger(
  env: LiveGateEnvironment,
  key: string,
  bounds: { readonly min: number; readonly max: number },
): number {
  const value = requiredString(env, key);
  if (!CANONICAL_INTEGER.test(value)) {
    invalid(`${key} must be a canonical non-negative base-10 integer`);
  }
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < bounds.min ||
    parsed > bounds.max
  ) {
    invalid(`${key} must be in [${bounds.min}, ${bounds.max}]`);
  }
  return parsed;
}

/**
 * Parses explicit opt-in consent and every non-secret input before reading the
 * dedicated credential. Never echoes environment values in diagnostics.
 */
export function parseLiveGate(env: LiveGateEnvironment): LiveGateConfig {
  if (typeof env !== "object" || env === null) {
    invalid("Live environment is unavailable");
  }
  const consent = env[LIVE_ENV.consent];
  if (consent === undefined) {
    fail(
      "LIVE_CONSENT_REQUIRED",
      `${LIVE_ENV.consent} is missing; explicit live consent is required`,
    );
  }
  if (consent !== "1") {
    fail("LIVE_CONSENT_REQUIRED", `${LIVE_ENV.consent} must be exactly "1"`);
  }
  for (const key of Object.keys(env)) {
    if (!ALLOWED_ENV_KEYS.has(key) && key.startsWith("LOOPER_LIVE_")) {
      const safeKey = SAFE_ENV_KEY.test(key) ? key : "LOOPER_LIVE_<invalid>";
      invalid(`Unsupported live environment variable ${safeKey}`);
    }
  }

  const account = requiredString(env, LIVE_ENV.account);
  if (!ACCOUNT_TOKEN.test(account) || PRODUCTION_ACCOUNT.test(account)) {
    invalid(`${LIVE_ENV.account} must name an explicit non-production test account`);
  }
  const providerValue = requiredString(env, LIVE_ENV.provider);
  if (!Object.hasOwn(LIVE_PROVIDER_PROFILES, providerValue)) {
    invalid(`${LIVE_ENV.provider} must be one of the fixed approved provider profiles`);
  }
  const provider = LIVE_PROVIDER_PROFILES[providerValue as LiveProviderId];
  const model = requiredString(env, LIVE_ENV.model);
  if (!MODEL_TOKEN.test(model)) {
    invalid(`${LIVE_ENV.model} must be a bounded model token`);
  }
  const candidateSha = requiredString(env, LIVE_ENV.candidateSha);
  if (!COMMIT_SHA.test(candidateSha)) {
    invalid(`${LIVE_ENV.candidateSha} must be a full lowercase commit SHA`);
  }
  const caps: LiveCaps = Object.freeze({
    maxAttempts: boundedInteger(env, LIVE_ENV.maxAttempts, LIVE_GATE_BOUNDS.maxAttempts),
    maxIterations: boundedInteger(env, LIVE_ENV.maxIterations, LIVE_GATE_BOUNDS.maxIterations),
    maxToolCalls: boundedInteger(env, LIVE_ENV.maxToolCalls, LIVE_GATE_BOUNDS.maxToolCalls),
    maxDurationMs: boundedInteger(env, LIVE_ENV.maxDurationMs, LIVE_GATE_BOUNDS.maxDurationMs),
    maxCostMicros: boundedInteger(env, LIVE_ENV.maxCostMicros, LIVE_GATE_BOUNDS.maxCostMicros),
  });
  const modelLimits: LiveModelLimits = Object.freeze({
    contextWindow: boundedInteger(env, LIVE_ENV.contextWindow, LIVE_GATE_BOUNDS.contextWindow),
    maxOutputTokens: boundedInteger(
      env,
      LIVE_ENV.maxOutputTokens,
      LIVE_GATE_BOUNDS.maxOutputTokens,
    ),
  });
  const pricing: LivePricing = Object.freeze({
    inputMicrosPerMillionTokens: boundedInteger(
      env,
      LIVE_ENV.priceInput,
      LIVE_GATE_BOUNDS.priceInput,
    ),
    outputMicrosPerMillionTokens: boundedInteger(
      env,
      LIVE_ENV.priceOutput,
      LIVE_GATE_BOUNDS.priceOutput,
    ),
    cacheReadMicrosPerMillionTokens: boundedInteger(
      env,
      LIVE_ENV.priceCacheRead,
      LIVE_GATE_BOUNDS.priceCache,
    ),
    cacheWriteMicrosPerMillionTokens: boundedInteger(
      env,
      LIVE_ENV.priceCacheWrite,
      LIVE_GATE_BOUNDS.priceCache,
    ),
  });

  const apiKey = env[LIVE_ENV.apiKey];
  if (
    typeof apiKey !== "string" ||
    apiKey.length < 8 ||
    apiKey.length > 8192 ||
    CONTROL.test(apiKey) ||
    apiKey.startsWith("!") ||
    apiKey.trim() !== apiKey
  ) {
    invalid(`${LIVE_ENV.apiKey} is missing or invalid`);
  }
  const secretVariants = liveSecretVariants([apiKey, liveKeyDigest(apiKey)]);
  const publicMetadata = [
    account,
    provider.id,
    provider.baseUrl,
    provider.api,
    model,
    candidateSha,
    ...Object.values(caps).map(String),
    ...Object.values(modelLimits).map(String),
    ...Object.values(pricing).map(String),
  ];
  if (publicMetadata.some((value) =>
    secretVariants.some((secret) => value.includes(secret)))) {
    invalid(`${LIVE_ENV.apiKey} collides with a public live metadata field`);
  }

  return Object.freeze({
    account,
    provider: Object.freeze({
      id: provider.id,
      baseUrl: provider.baseUrl,
      api: provider.api,
    }),
    model,
    apiKey,
    candidateSha,
    caps,
    modelLimits,
    pricing,
  });
}

function usdPerMillionFromMicros(microsPerMillionTokens: number): number {
  return microsPerMillionTokens / 1_000_000;
}

/**
 * Builds the exact isolated Pi worker resource files. The provider endpoint
 * and API are fixed by the approved profile; no headers, interpolation,
 * compatibility overrides or environment discovery are emitted.
 */
export function buildLiveWorkerResourceFiles(config: LiveGateConfig): LiveWorkerResourceFiles {
  const cost = {
    input: usdPerMillionFromMicros(config.pricing.inputMicrosPerMillionTokens),
    output: usdPerMillionFromMicros(config.pricing.outputMicrosPerMillionTokens),
    cacheRead: usdPerMillionFromMicros(config.pricing.cacheReadMicrosPerMillionTokens),
    cacheWrite: usdPerMillionFromMicros(config.pricing.cacheWriteMicrosPerMillionTokens),
  };
  return {
    resources: {
      version: 1,
      tools: { worker: ["read", "edit"], reviewer: ["read"] },
      limits: {
        maxOutputTokens: config.modelLimits.maxOutputTokens,
        maxPromptBytes: 16 * 1024,
        maxToolOutputBytes: 4096,
        toolHeadroomTokens: 64,
        marginTokens: 32,
      },
      retry: { maxRetries: 0, baseDelayMs: 5, maxAgentDelayMs: 100 },
      compaction: { enabled: false, reserveTokens: 128, keepRecentTokens: 64 },
      thinkingLevel: "off",
    },
    auth: {
      [config.provider.id]: { type: "api_key", key: config.apiKey },
    },
    models: {
      providers: {
        [config.provider.id]: {
          baseUrl: config.provider.baseUrl,
          api: config.provider.api,
          models: [{
            id: config.model,
            name: config.model,
            reasoning: false,
            input: ["text"],
            contextWindow: config.modelLimits.contextWindow,
            maxTokens: config.modelLimits.maxOutputTokens,
            cost,
          }],
        },
      },
    },
  };
}

/** Resolves the explicit dedicated worker resource paths under one Looper home. */
export function liveWorkerResourcePaths(home: string): LiveWorkerResourcePaths {
  const workerHome = join(home, "worker");
  const resourceDir = join(workerHome, ".looper", "worker");
  return {
    workerHome,
    resourceDir,
    resourcesPath: join(resourceDir, "resources.json"),
    authPath: join(resourceDir, "auth.json"),
    modelsPath: join(resourceDir, "models.json"),
  };
}

function ensurePrivateDirectory(path: string, label: string): void {
  let stats;
  try {
    stats = lstatSync(path, { throwIfNoEntry: false });
  } catch {
    throw new Error(`Invalid live ${label}`);
  }
  if (stats === undefined) {
    mkdirSync(path, { mode: 0o700 });
    stats = lstatSync(path);
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`Invalid live ${label}`);
  }
  const real = realpathSync.native(path);
  if (real !== path) throw new Error(`Invalid live ${label}`);
  chmodSync(path, 0o700);
}

function writePrivateJson(path: string, value: unknown, label: string): void {
  const contents = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(path, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
  const stats = lstatSync(path);
  if (!stats.isFile() || stats.isSymbolicLink() || (stats.mode & 0o077) !== 0) {
    throw new Error(`Invalid live ${label}`);
  }
}

/** Writes private 0600 worker resources under a fresh disposable Looper home. */
export function writeLiveWorkerResources(
  home: string,
  config: LiveGateConfig,
): LiveWorkerResourcePaths {
  if (
    typeof home !== "string" || home.length === 0 || !isAbsolute(home) ||
    CONTROL.test(home)
  ) {
    throw new Error("Invalid live home");
  }
  const homeStats = lstatSync(home, { throwIfNoEntry: false });
  if (
    homeStats === undefined || !homeStats.isDirectory() || homeStats.isSymbolicLink() ||
    realpathSync.native(home) !== home
  ) {
    throw new Error("Invalid live home");
  }
  const paths = liveWorkerResourcePaths(home);
  ensurePrivateDirectory(paths.workerHome, "worker home");
  ensurePrivateDirectory(join(paths.workerHome, ".looper"), "worker resource directory");
  ensurePrivateDirectory(paths.resourceDir, "worker resource directory");
  const files = buildLiveWorkerResourceFiles(config);
  writePrivateJson(paths.resourcesPath, files.resources, "worker resources file");
  writePrivateJson(paths.modelsPath, files.models, "worker models file");
  writePrivateJson(paths.authPath, files.auth, "worker credentials file");
  return paths;
}

/** Removes the dedicated credential file as soon as the daemon has stopped. */
export function removeLiveWorkerCredentials(paths: LiveWorkerResourcePaths): void {
  try {
    unlinkSync(paths.authPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function liveKeyDigest(apiKey: string): string {
  if (typeof apiKey !== "string" || apiKey.length === 0) {
    throw new TypeError("Invalid live credential");
  }
  return createHash("sha256").update(apiKey, "utf8").digest("hex");
}

/** Raw and JSON-escaped forms that must never appear in public output. */
export function liveSecretVariants(secrets: readonly string[]): readonly string[] {
  const variants = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length === 0) continue;
    variants.add(secret);
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped.length > 0) variants.add(escaped);
  }
  return Object.freeze([...variants].sort((a, b) => b.length - a.length));
}

/** Fails closed if any credential form appears in text intended for output. */
export function assertNoLiveCredentialText(
  text: string,
  label: string,
  secrets: readonly string[],
): void {
  if (typeof text !== "string") throw new TypeError("Invalid live output text");
  if (typeof label !== "string" || label.length === 0) {
    throw new TypeError("Invalid live output label");
  }
  for (const secret of liveSecretVariants(secrets)) {
    if (text.includes(secret)) {
      throw new Error(`Live credential material appeared in ${label}`);
    }
  }
}

export function sanitizeLiveText(
  value: unknown,
  options: { readonly secrets?: readonly string[]; readonly maxBytes?: number } = {},
): string {
  const raw = typeof value === "string"
    ? value
    : value instanceof Error
      ? value.message
      : "Live gate error";
  const maxBytes = options.maxBytes ?? 1024;
  const secrets = options.secrets ?? [];
  return redactBoundedText(raw, { maxBytes, secrets })
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ")
    .trim();
}

const SAFE_GIT_ENV: NodeJS.ProcessEnv = Object.freeze({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: "/nonexistent",
  XDG_CONFIG_HOME: "/nonexistent",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_SYSTEM: devNull,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_ATTR_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_ALLOW_PROTOCOL: "",
  GIT_NO_LAZY_FETCH: "1",
  GIT_PAGER: "",
  GIT_EDITOR: "",
  GIT_ASKPASS: "",
  SSH_ASKPASS: "",
  GIT_SSH_COMMAND: "false",
  LC_ALL: "C",
  LANG: "C",
});

function unverified(detail: string): never {
  fail("CANDIDATE_UNVERIFIED", detail);
}

function gitIdentity(
  root: string,
  args: readonly string[],
): { readonly status: number | null; readonly stdout: string } {
  const result = spawnSync("git", args, {
    cwd: root,
    env: SAFE_GIT_ENV,
    encoding: "utf8",
    shell: false,
    timeout: 10_000,
    maxBuffer: 256 * 1024,
  });
  if (result.error !== undefined) unverified("Candidate Git verification could not run");
  if (typeof result.stdout !== "string") unverified("Candidate Git verification failed");
  return { status: result.status, stdout: result.stdout };
}

function readCandidateJson(file: string, label: string): unknown {
  let stats;
  try {
    stats = lstatSync(file);
  } catch {
    unverified(`Candidate ${label} is missing`);
  }
  if (
    !stats.isFile() || stats.isSymbolicLink() || (stats.mode & 0o022) !== 0 ||
    stats.size > 256 * 1024
  ) {
    unverified(`Candidate ${label} is unsafe`);
  }
  let real: string;
  try {
    real = realpathSync.native(file);
  } catch {
    unverified(`Candidate ${label} is unreadable`);
  }
  if (real !== file) unverified(`Candidate ${label} is redirected`);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    unverified(`Candidate ${label} is unreadable`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    unverified(`Candidate ${label} is invalid`);
  }
}

function checkCandidateEntry(file: string, label: string): void {
  let stats;
  try {
    stats = lstatSync(file);
  } catch {
    unverified(`Candidate ${label} build entry is missing`);
  }
  if (
    !stats.isFile() || stats.isSymbolicLink() || (stats.mode & 0o022) !== 0 ||
    stats.size === 0
  ) {
    unverified(`Candidate ${label} build entry is unsafe`);
  }
  let real: string;
  try {
    real = realpathSync.native(file);
  } catch {
    unverified(`Candidate ${label} build entry is unavailable`);
  }
  if (real !== file) unverified(`Candidate ${label} build entry is redirected`);
}

/**
 * Verifies that the checkout is a clean detached candidate at the named SHA
 * and that its built daemon, CLI, worker and manifest match the package version.
 */
export function assertCleanDetachedCandidate(
  rootInput: string,
  expectedSha: string,
): CandidateIdentity {
  if (
    typeof rootInput !== "string" || rootInput.length === 0 || !isAbsolute(rootInput) ||
    CONTROL.test(rootInput)
  ) {
    unverified("Candidate root path is invalid");
  }
  if (typeof expectedSha !== "string" || !COMMIT_SHA.test(expectedSha)) {
    unverified("Candidate SHA is invalid");
  }
  let stats;
  try {
    stats = lstatSync(rootInput);
  } catch {
    unverified("Candidate root is unavailable");
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    unverified("Candidate root is not a directory");
  }
  let root: string;
  try {
    root = realpathSync.native(rootInput);
  } catch {
    unverified("Candidate root is unavailable");
  }
  if (root === "/" || root.length > 4096) unverified("Candidate root is unsafe");

  const inside = gitIdentity(root, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.status !== 0 || inside.stdout.trim() !== "true") {
    unverified("Candidate root is not a Git worktree");
  }
  const top = gitIdentity(root, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0 || top.stdout.trim() !== root) {
    unverified("Candidate root does not match the Git worktree root");
  }
  const detached = gitIdentity(root, ["symbolic-ref", "-q", "HEAD"]);
  if (detached.status === 0) {
    unverified("Candidate checkout must be detached");
  }
  if (detached.status !== 1) {
    unverified("Candidate detached state could not be verified");
  }
  const head = gitIdentity(root, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (head.status !== 0 || head.stdout.trim() !== expectedSha) {
    unverified("Candidate HEAD does not match LOOPER_LIVE_CANDIDATE_SHA");
  }
  const status = gitIdentity(root, ["status", "--porcelain=v1", "--untracked-files=normal"]);
  if (status.status !== 0 || status.stdout.trim() !== "") {
    unverified("Candidate checkout must be clean");
  }

  const rootPackage = readCandidateJson(join(root, "package.json"), "root package manifest");
  if (!isRecord(rootPackage) || typeof rootPackage.version !== "string" ||
      !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(rootPackage.version)) {
    unverified("Candidate root package version is invalid");
  }
  const version = rootPackage.version;
  for (const [directory, name] of [
    ["cli", "@looper/cli"],
    ["daemon", "@looper/daemon"],
    ["worker", "@looper/worker"],
  ] as const) {
    const pkg = readCandidateJson(
      join(root, "packages", directory, "package.json"),
      `${directory} package manifest`,
    );
    if (
      !isRecord(pkg) || pkg.name !== name || pkg.version !== version
    ) {
      unverified(`Candidate ${directory} package identity is invalid`);
    }
  }

  const entries = {
    daemon: join(root, "packages", "daemon", "dist", "main.js"),
    cli: join(root, "packages", "cli", "dist", "main.js"),
    worker: join(root, "packages", "worker", "dist", "main.js"),
    manifest: join(root, "packages", "cli", "dist", "build-manifest.json"),
  };
  checkCandidateEntry(entries.daemon, "daemon");
  checkCandidateEntry(entries.cli, "cli");
  checkCandidateEntry(entries.worker, "worker");
  const manifest = readCandidateJson(entries.manifest, "build manifest");
  if (
    !isRecord(manifest) || manifest.manifestVersion !== 1 || manifest.version !== version ||
    !isRecord(manifest.entries)
  ) {
    unverified("Candidate build manifest is invalid");
  }
  for (const [key, expectedName, expectedPath] of [
    ["cli", "@looper/cli", entries.cli],
    ["daemon", "@looper/daemon", entries.daemon],
    ["worker", "@looper/worker", entries.worker],
  ] as const) {
    const entry = manifest.entries[key];
    if (
      !isRecord(entry) || entry.name !== expectedName || entry.version !== version ||
      typeof entry.path !== "string" || entry.path.length === 0 ||
      isAbsolute(entry.path) || entry.path.includes("\\") || CONTROL.test(entry.path)
    ) {
      unverified(`Candidate ${key} manifest entry is invalid`);
    }
    const resolvedEntry = resolve(dirname(entries.manifest), entry.path);
    if (resolvedEntry !== expectedPath) {
      unverified(`Candidate ${key} manifest entry path is invalid`);
    }
  }
  return { root, sha: expectedSha, version, entries };
}
