import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ClientError, createClient, type EventSubscription, type LooperClient,
} from "@looper/client";
import {
  DAEMON_ENTRY, createDaemonHarness, type DaemonHarness, type DaemonHome,
} from "../support/daemon.js";
import {
  createGitRepoFixture, type GitRepoFixture,
} from "../support/repo.js";
import { deferred } from "../support/barriers.js";
import { createGoalContract } from "@looper/core";
import {
  loadLoopWorkerResources, loopBindingMetadataKey, openStore, readWorkspaceFacts,
} from "@looper/daemon";
import { afterEach, describe, expect, test } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_ENTRY = join(ROOT, "packages", "cli", "dist", "main.js");

interface CapturedRequest {
  readonly rawBody: string;
  readonly body: Record<string, unknown>;
}

type RouteResult =
  | { readonly kind: "text"; readonly text: string; readonly usage?: { prompt: number; completion: number } }
  | {
    readonly kind: "toolCalls";
    readonly calls: readonly { readonly name: string; readonly arguments: string }[];
    readonly usage?: { prompt: number; completion: number };
  }
  | { readonly kind: "stall"; readonly onRequest?: () => void }
  | { readonly kind: "error"; readonly status: number; readonly message: string }
  | {
    readonly kind: "deferred";
    readonly onRequest: (
      respond: (result: Exclude<RouteResult, { kind: "deferred" | "stall" }>) => void,
    ) => void;
  };

type RouteHandler = (request: CapturedRequest, index: number) => RouteResult | Promise<RouteResult>;

interface SyntheticServer {
  readonly requests: CapturedRequest[];
  readonly port: number;
  close(): Promise<void>;
}

async function createSyntheticServer(handler: RouteHandler): Promise<SyntheticServer> {
  const requests: CapturedRequest[] = [];
  const sendResult = (
    res: ServerResponse,
    result: Exclude<RouteResult, { kind: "deferred" }>,
  ): void => {
    if (res.writableEnded || res.destroyed) return;
    if (result.kind === "stall") {
      result.onRequest?.();
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(": waiting\n\n");
      return;
    }
    if (result.kind === "error") {
      res.writeHead(result.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: result.message, type: "fixture_error" } }));
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const base = {
      id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1, model: "fixture-model",
    };
    const usage = result.usage === undefined
      ? undefined
      : {
        prompt_tokens: result.usage.prompt,
        completion_tokens: result.usage.completion,
        total_tokens: result.usage.prompt + result.usage.completion,
      };
    if (result.kind === "text") {
      res.write(`data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: { role: "assistant", content: result.text }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        ...(usage === undefined ? {} : { usage }),
      })}\n\n`);
    } else {
      const calls = result.calls.map((call, callIndex) => ({
        index: callIndex,
        id: `call_${callIndex + 1}`,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      }));
      res.write(`data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: { role: "assistant", tool_calls: calls }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        ...(usage === undefined ? {} : { usage }),
      })}\n\n`);
    }
    res.write("data: [DONE]\n\n");
    res.end();
  };
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(rawBody) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        body = {};
      }
      const request: CapturedRequest = { rawBody, body };
      requests.push(request);
      void Promise.resolve()
        .then(() => handler(request, requests.length - 1))
        .then((result) => {
          if (result.kind === "deferred") {
            result.onRequest((followUp) => sendResult(res, followUp));
            return;
          }
          sendResult(res, result);
        })
        .catch(() => {
          sendResult(res, { kind: "error", status: 500, message: "handler failed" });
        });
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return {
    requests,
    port: (server.address() as AddressInfo).port,
    async close(): Promise<void> {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

function requestText(request: CapturedRequest): string {
  return request.rawBody;
}

function editCallResult(path: string, oldText: string, newText: string): RouteResult {
  return {
    kind: "toolCalls",
    calls: [{
      name: "edit",
      arguments: JSON.stringify({ path, edits: [{ oldText, newText }] }),
    }],
    usage: { prompt: 25, completion: 8 },
  };
}

function messageText(body: Record<string, unknown>): string {
  const messages = body.messages;
  if (!Array.isArray(messages)) return "";
  const parts: string[] = [];
  for (const message of messages) {
    if (typeof message !== "object" || message === null) continue;
    const record = message as { content?: unknown };
    if (typeof record.content === "string") parts.push(record.content);
    else if (Array.isArray(record.content)) {
      for (const block of record.content) {
        if (typeof block === "object" && block !== null &&
            typeof (block as { text?: unknown }).text === "string") {
          parts.push((block as { text: string }).text);
        }
      }
    }
  }
  return parts.join("\n");
}

function isReviewerRequest(request: CapturedRequest): boolean {
  return messageText(request.body).includes("independent reviewer");
}

function hasToolResult(request: CapturedRequest): boolean {
  const messages = request.body.messages;
  if (!Array.isArray(messages)) return false;
  return messages.some((message) =>
    typeof message === "object" && message !== null &&
    (message as { role?: unknown }).role === "tool");
}

interface FixtureOptions {
  readonly handler?: RouteHandler;
  readonly files?: Readonly<Record<string, string>>;
  readonly dirty?: (fixture: GitRepoFixture) => void;
  readonly contract?: string;
  readonly authKey?: string;
}

interface LoopFixture {
  readonly repo: GitRepoFixture;
  readonly home: DaemonHome;
  readonly server: SyntheticServer;
  readonly contractPath: string;
  dispose(): Promise<void>;
}

const harnesses: DaemonHarness[] = [];
const fixtures: LoopFixture[] = [];
const daemons: Array<{ dispose(): Promise<void>; stop(signal?: NodeJS.Signals): Promise<unknown>; ready: Promise<void> }> = [];
const clients: LooperClient[] = [];
const cliProcesses: ChildProcess[] = [];

afterEach(async () => {
  for (const proc of cliProcesses.splice(0).reverse()) {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Process already gone.
      }
    }
  }
  for (const client of clients.splice(0).reverse()) {
    await client.close().catch(() => undefined);
  }
  for (const daemon of daemons.splice(0).reverse()) {
    await daemon.stop("SIGTERM").catch(() => undefined);
    await daemon.dispose().catch(() => undefined);
  }
  for (const fixture of fixtures.splice(0).reverse()) {
    await fixture.dispose().catch(() => undefined);
  }
  for (const harness of harnesses.splice(0).reverse()) {
    await harness.cleanup().catch(() => undefined);
  }
});

function makeHarness(): DaemonHarness {
  const harness = createDaemonHarness();
  harnesses.push(harness);
  return harness;
}

function makeWorkerResources(
  home: DaemonHome,
  port: number,
  overrides: {
    readonly tools?: Record<string, readonly string[]>;
    readonly auth?: Record<string, unknown>;
    readonly modelCost?: Record<string, number> | null;
    readonly limitOverrides?: Record<string, number>;
  } = {},
): void {
  const resourceDir = join(home.home, "worker", ".looper", "worker");
  mkdirSync(join(home.home, "worker"), { mode: 0o700 });
  mkdirSync(join(home.home, "worker", ".looper"), { mode: 0o700 });
  mkdirSync(resourceDir, { mode: 0o700 });
  mkdirSync(resourceDir, { recursive: true, mode: 0o700 });
  const resources = {
    version: 1,
    tools: {
      worker: overrides.tools?.worker ?? ["read", "edit"],
      reviewer: overrides.tools?.reviewer ?? ["read"],
    },
    limits: {
      maxOutputTokens: 256,
      maxPromptBytes: 16 * 1024,
      maxToolOutputBytes: 1024,
      toolHeadroomTokens: 32,
      marginTokens: 16,
      ...(overrides.limitOverrides ?? {}),
    },
    retry: { maxRetries: 0, baseDelayMs: 5, maxAgentDelayMs: 100 },
    compaction: { enabled: false, reserveTokens: 100, keepRecentTokens: 50 },
    thinkingLevel: "off",
  };
  const modelEntry: Record<string, unknown> = {
    id: "fixture-model",
    name: "Fixture Model",
    reasoning: false,
    input: ["text"],
    contextWindow: 16000,
    maxTokens: 256,
  };
  if (overrides.modelCost !== null) {
    modelEntry.cost = overrides.modelCost ?? { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
  }
  const files: Array<[string, unknown]> = [
    ["resources.json", resources],
    ["auth.json", overrides.auth ?? { fixture: { type: "api_key", key: "sk-fixture-secret-123456" } }],
    ["models.json", {
      providers: {
        fixture: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          models: [modelEntry],
        },
      },
    }],
  ];
  for (const [name, value] of files) {
    writeFileSync(join(resourceDir, name), JSON.stringify(value, null, 2), { mode: 0o600 });
    chmodSync(join(resourceDir, name), 0o600);
  }
}

function configureOpenAiFixture(
  home: DaemonHome,
  port: number,
): {
  readonly resourceDir: string;
  readonly authPath: string;
  readonly modelsPath: string;
  writeModels(value: unknown): void;
  validModels(): {
    providers: Record<string, {
      baseUrl: string;
      api: string;
      models: Array<Record<string, unknown>>;
    }>;
  };
} {
  const resourceDir = join(home.home, "worker", ".looper", "worker");
  const authPath = join(resourceDir, "auth.json");
  const modelsPath = join(resourceDir, "models.json");
  writeFileSync(authPath, JSON.stringify({
    openai: { type: "api_key", key: "sk-fixture-openai-123456" },
  }), { mode: 0o600 });
  chmodSync(authPath, 0o600);
  const writeModels = (value: unknown): void => {
    writeFileSync(modelsPath, JSON.stringify(value, null, 2), { mode: 0o600 });
    chmodSync(modelsPath, 0o600);
  };
  const validModels = () => ({
    providers: {
      openai: {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: "openai-completions",
        models: [{
          id: "gpt-4o",
          name: "GPT-4o",
          reasoning: false,
          input: ["text"],
          contextWindow: 16000,
          maxTokens: 256,
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        }],
      },
    },
  });
  return { resourceDir, authPath, modelsPath, writeModels, validModels };
}

interface HandlerHooks {
  readonly beforeWorkerRequest?: (
    attempt: number,
    request: CapturedRequest,
    hasTool: boolean,
  ) => void | Promise<void>;
  readonly workerFinalText?: (attempt: number) => string;
  readonly reviewerOverride?: (request: CapturedRequest) => RouteResult | undefined;
}

function approvedReviewerResponse(request: CapturedRequest, criteriaIds: readonly string[]): RouteResult {
  const text = messageText(request.body);
  const match = /contractRevision=(\d+); contentDigest=([0-9a-f]{64}); baseSha=([0-9a-f]{40,64}); subjectDigest=([0-9a-f]{40,64}); inputDigest=([0-9a-f]{64})/.exec(text);
  if (match === null) {
    return { kind: "text", text: "missing bindings", usage: { prompt: 20, completion: 5 } };
  }
  const response = {
    version: 1,
    contractRevision: Number(match[1]),
    contentDigest: match[2],
    baseSha: match[3],
    subjectDigest: match[4],
    inputDigest: match[5],
    verdict: "approved",
    criteria: criteriaIds.map((id) => ({ id, passed: true, complete: true })),
    findings: [],
  };
  return {
    kind: "text",
    text: JSON.stringify(response),
    usage: { prompt: 40, completion: 20 },
  };
}

function defaultHandler(
  criteriaIds: readonly string[] = ["A1"],
  hooks: HandlerHooks = {},
): RouteHandler {
  let workerRequests = 0;
  return async (request) => {
    if (isReviewerRequest(request)) {
      const override = hooks.reviewerOverride?.(request);
      if (override !== undefined) return override;
      return approvedReviewerResponse(request, criteriaIds);
    }
    const attempt = Math.floor(workerRequests / 2) + 1;
    workerRequests += 1;
    const hasTool = hasToolResult(request);
    await hooks.beforeWorkerRequest?.(attempt, request, hasTool);
    if (!hasTool) {
      if (attempt === 1) {
        return {
          kind: "toolCalls",
          calls: [{
            name: "edit",
            arguments: JSON.stringify({
              path: "value.txt",
              edits: [{ oldText: "broken\n", newText: "partial\n" }],
            }),
          }],
          usage: { prompt: 30, completion: 10 },
        };
      }
      return {
        kind: "toolCalls",
        calls: [{
          name: "edit",
          arguments: JSON.stringify({
            path: "value.txt",
            edits: [{ oldText: "partial\n", newText: "fixed\n" }],
          }),
        }],
        usage: { prompt: 30, completion: 10 },
      };
    }
    return {
      kind: "text",
      text: hooks.workerFinalText?.(attempt) ??
        (attempt === 1 ? "Attempt one completed with partial change" : "Fixed the fixture value"),
      usage: { prompt: 30, completion: 8 },
    };
  };
}

function makeContract(project: {
  readonly projectRoot: string;
  readonly valueCheckScript: string;
  readonly model?: { readonly provider: string; readonly model: string };
}): string {
  const argv = JSON.stringify([
    process.execPath,
    "-e",
    project.valueCheckScript,
  ]);
  return `goal: Fix the fixture value
acceptance:
  - id: A1
    statement: value.txt equals fixed
checks:
  - id: unit
    argv: ${argv}
    timeout_ms: 10000
review:
  path: independent
  required: true
policy:
  mode: goal
  delivery: local
model:
  provider: ${project.model?.provider ?? "fixture"}
  model: ${project.model?.model ?? "fixture-model"}
limits:
  max_attempts: 4
  max_iterations: 8
  max_tool_calls: 10
  max_duration_ms: 60000
  max_cost_micros: 100000
`;
}

async function makeFixture(options: FixtureOptions = {}): Promise<LoopFixture> {
  const server = await createSyntheticServer(options.handler ?? defaultHandler());
  const repo = createGitRepoFixture({
    initialFiles: options.files ?? { "value.txt": "broken\n", "README.md": "fixture\n" },
  });
  if (options.dirty) options.dirty(repo);
  const home = makeHarness().createHome();
  makeWorkerResources(home, server.port, options.authKey === undefined
    ? {}
    : { auth: { fixture: { type: "api_key", key: options.authKey } } });
  const contractPath = join(repo.root, "contract.yaml");
  writeFileSync(contractPath, options.contract ?? makeContract({
    projectRoot: repo.projectRoot,
    valueCheckScript: "process.exit(require('fs').readFileSync('value.txt','utf8').trim()==='fixed'?0:1)",
  }));
  const fixture: LoopFixture = {
    repo,
    home,
    server,
    contractPath,
    async dispose(): Promise<void> {
      await server.close();
      repo.dispose();
    },
  };
  fixtures.push(fixture);
  return fixture;
}

function spawnBuiltDaemon(home: DaemonHome): ChildProcess {
  const child = spawn(process.execPath, [DAEMON_ENTRY, "--instance", "test", "--home", home.home], {
    cwd: home.root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home.userHome,
      TMPDIR: "/tmp",
      LANG: "C",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  let stdout = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  const ready = new Promise<void>((resolve, reject) => {
    let settled = false;
    const scan = (): void => {
      for (const line of stderr.split("\n")) {
        try {
          const parsed = JSON.parse(line) as { event?: unknown };
          if (parsed.event === "daemon.ready" && !settled) {
            settled = true;
            resolve();
          }
        } catch {
          // Not a diagnostic event.
        }
      }
    };
    child.stderr?.on("data", scan);
    child.once("exit", (code, signal) => {
      if (!settled) {
        settled = true;
        reject(new Error(`Daemon exited early code=${code} signal=${signal} stderr=${stderr}`));
      }
    });
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    let done = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (done) return;
      done = true;
      resolve({ code, signal });
    };
    child.once("exit", (code, signal) => finish(code, signal));
    child.once("error", () => finish(null, null));
  });
  const daemon = {
    child,
    ready,
    stdout: () => stdout,
    stderr: () => stderr,
    stop: async (signal: NodeJS.Signals = "SIGTERM") => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
      }
      return await exited;
    },
    dispose: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }
      await exited;
    },
  };
  daemons.push(daemon);
  return child;
}

async function runCliProcess(
  home: DaemonHome,
  args: readonly string[],
  cwd: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home.userHome,
      TMPDIR: "/tmp",
      LANG: "C",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  cliProcesses.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", () => resolve({ code: null, signal: null }));
  });
  return { code: result.code, stdout, stderr };
}

async function waitForLoop(
  client: LooperClient,
  loopId: string,
  predicate: (value: Awaited<ReturnType<LooperClient["inspectLoop"]>>) => boolean,
  timeoutMs = 15_000,
): Promise<Awaited<ReturnType<LooperClient["inspectLoop"]>>> {
  const deadline = Date.now() + timeoutMs;
  let last: Awaited<ReturnType<LooperClient["inspectLoop"]>> | undefined;
  for (;;) {
    last = await client.inspectLoop({ loopId });
    if (predicate(last)) return last;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for loop ${loopId}: ${JSON.stringify(last)}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
}

async function connectClient(home: DaemonHome): Promise<LooperClient> {
  const client = await createClient({
    socketPath: home.socketPath,
    installation: home.config.installation,
    client: "test",
  });
  clients.push(client);
  return client;
}

async function startLoopForTestClient(
  client: LooperClient,
  fixture: LoopFixture,
): Promise<{ readonly loopId: string; readonly runId: string }> {
  const source = { kind: "yaml" as const, content: readFileSync(fixture.contractPath, "utf8") };
  const preview = await client.previewLoop({ projectPath: fixture.repo.projectRoot, source });
  return await client.startLoop({
    projectPath: fixture.repo.projectRoot,
    source,
    confirmedDigest: preview.contentDigest,
    configDigest: preview.configDigest!,
    confirm: true,
  });
}

describe("first loop end to end", () => {
  test("A1.1/A1.2: confirms from another process, retries once from handoff, verifies and commits locally", async () => {
    const secretCanary = "sk-fixture-secret-123456";
    const fixture = await makeFixture({
      handler: defaultHandler(["A1"], {
        workerFinalText: (attempt) => attempt === 1
          ? "Attempt one completed with partial change"
          : `Fixed the fixture value ${secretCanary}`,
      }),
      dirty: (repo) => {
        repo.write("README.md", "dirty user edit\n");
        repo.write("notes.txt", "dirty untracked\n");
      },
    });
    const primaryBefore = fixture.repo.snapshotSource();
    const daemonChild = spawnBuiltDaemon(fixture.home);
    // Wait for daemon.ready via client status polling.
    await waitForDaemon(fixture.home);
    const client = await connectClient(fixture.home);
    const source = {
      kind: "yaml" as const,
      content: readFileSync(fixture.contractPath, "utf8"),
    };
    const preview = await client.previewLoop({ projectPath: fixture.repo.projectRoot, source });
    expect(preview.confirmationRequired).toBe(true);
    expect(preview.executionStarted).toBe(false);
    expect(preview.contract.excludedDirtyPaths).toEqual(["README.md", "notes.txt"]);
    // Non-interactive preview without --yes fails immediately and starts nothing.
    const previewCli = await runCliProcess(
      fixture.home,
      ["start", "--contract", fixture.contractPath, "--json", "--instance", "test", "--home", fixture.home.home],
      fixture.repo.projectRoot,
    );
    expect(previewCli.code).toBe(2);
    expect(JSON.parse(previewCli.stdout)).toMatchObject({
      contentDigest: preview.contentDigest,
      confirmationRequired: true,
      executionStarted: false,
    });
    expect(previewCli.stderr).toContain("CONFIRMATION_REQUIRED");
    expect((await client.listLoops()).loops).toEqual([]);
    // --yes never fills required fields.
    const incompletePath = join(fixture.repo.root, "incomplete.yaml");
    writeFileSync(incompletePath, "goal: only a goal\n");
    const incompleteCli = await runCliProcess(
      fixture.home,
      ["start", "--contract", incompletePath, "--yes", "--json", "--instance", "test", "--home", fixture.home.home],
      fixture.repo.projectRoot,
    );
    expect(incompleteCli.code).not.toBe(0);
    expect((await client.listLoops()).loops).toEqual([]);
    expect(fixture.server.requests).toHaveLength(0);
    const started = await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: preview.contentDigest,
      configDigest: preview.configDigest!,
      confirm: true,
    }, { key: "main-start-key" });
    const replay = await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: preview.contentDigest,
      configDigest: preview.configDigest!,
      confirm: true,
    }, { key: "main-start-key" });
    expect(replay).toEqual(started);
    const duplicate = await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: preview.contentDigest,
      configDigest: preview.configDigest!,
      confirm: true,
    }, { key: "different-start-key" });
    expect(duplicate.loopId).toBe(started.loopId);
    expect(duplicate.runId).toBe(started.runId);
    const conflict = await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source: { kind: "yaml", content: `${source.content}${source.content.trim().endsWith("\n") ? "" : "\n"}` },
      confirmedDigest: preview.contentDigest,
      configDigest: preview.configDigest!,
      confirm: true,
    }, { key: "main-start-key" })
      .then(() => undefined, (error: unknown) => error);
    expect(conflict).toBeInstanceOf(ClientError);
    expect(conflict).toMatchObject({ code: "CONFLICT" });
    const inspected = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "completed" || value.observed === "blocked" ||
        value.observed === "stopped",
    );
    expect(inspected.observed, JSON.stringify(inspected)).toBe("completed");
    expect(inspected.desired).toBe("completed");
    expect(inspected.latestEvidence).toMatchObject({ decision: "passed", current: true, complete: true });
    expect(inspected.pendingEffects).toEqual([]);
    expect(inspected.commit).toMatchObject({ status: "committed", changed: true });
    expect(inspected.workspace?.status).toBe("ready");
    expect(fixture.server.requests.some(isReviewerRequest)).toBe(true);
    const worktree = join(fixture.home.home, "runs", started.loopId, "worktrees", inspected.workspace!.workspaceId);
    expect(readFileSync(join(worktree, "value.txt"), "utf8")).toBe("fixed\n");
    const head = fixture.repo.git(["rev-parse", inspected.workspace!.branchRef]).stdout.trim();
    expect(head).toBe(inspected.commit?.commitSha);
    expect(fixture.repo.snapshotSource()).toEqual(primaryBefore);
    expect(fixture.repo.readText("README.md")).toBe("dirty user edit\n");
    expect(fixture.repo.readText("notes.txt")).toBe("dirty untracked\n");
    const logs = await client.readLoopLogs({ loopId: started.loopId, limit: 200 });
    const logText = JSON.stringify(logs);
    expect(logText).toContain("worker.handoff");
    expect(logText).toContain("evidence.recorded");
    expect(logText).not.toContain(secretCanary);
    expect(logText).not.toContain("Attempt one completed with partial change");
    // Built CLI inspection and duplicate start across processes.
    const cliInspect = await runCliProcess(
      fixture.home,
      ["inspect", started.loopId, "--json", "--instance", "test", "--home", fixture.home.home],
      fixture.repo.projectRoot,
    );
    expect(cliInspect.code).toBe(0);
    expect(JSON.parse(cliInspect.stdout)).toMatchObject({
      loopId: started.loopId,
      observed: "completed",
      commit: { status: "committed", changed: true },
    });
    const cliList = await runCliProcess(
      fixture.home,
      ["list", "--json", "--instance", "test", "--home", fixture.home.home],
      fixture.repo.projectRoot,
    );
    expect(cliList.code).toBe(0);
    expect(JSON.parse(cliList.stdout)).toMatchObject({
      loops: [expect.objectContaining({ loopId: started.loopId, observed: "completed" })],
    });
    const cliLogs = await runCliProcess(
      fixture.home,
      ["logs", started.loopId, "--json", "--instance", "test", "--home", fixture.home.home],
      fixture.repo.projectRoot,
    );
    expect(cliLogs.code).toBe(0);
    const cliLogsJson = JSON.parse(cliLogs.stdout) as { entries: unknown[]; lastSequence: number };
    expect(cliLogsJson.entries.length).toBeGreaterThan(0);
    expect(cliLogsJson.lastSequence).toBeGreaterThan(0);
    const cliStart = await runCliProcess(
      fixture.home,
      ["start", "--contract", fixture.contractPath, "--yes", "--json", "--instance", "test", "--home", fixture.home.home],
      fixture.repo.projectRoot,
    );
    expect(cliStart.code, cliStart.stderr).toBe(0);
    const cliStartJson = JSON.parse(cliStart.stdout) as { loopId: string; runId: string };
    expect(cliStartJson.loopId).toBe(started.loopId);
    expect(cliStartJson.runId).toBe(started.runId);
    // Durable storage and checkpoint manifests exclude the provider secret.
    await stopChild(daemonChild);
    for (const file of persistFiles(fixture.home.home, ["worker", "looper.lock"])) {
      const bytes = readFileSync(file).toString("utf8");
      expect(bytes, file).not.toContain(secretCanary);
    }
    const manifests = persistFiles(join(fixture.home.home, "runs", started.loopId, "checkpoints", "manifests"));
    expect(manifests.length).toBeGreaterThan(0);
    expect(manifests.map((file) => readFileSync(file, "utf8")).join("\n")).toContain("[REDACTED]");
  }, 45_000);

  test("A1.1/R4: opaque provider secret printed by checks is redacted from evidence and durable storage", async () => {
    const opaque = "opaqueLoopCanary918273645";
    // The check reassembles the canary from fragments at runtime, so the
    // confirmed contract itself carries no credential; the daemon must
    // still redact the literal configured key from captured output.
    const checkScript = [
      "const s = ['opaqueLoopCanary', '918273645'].join('');",
      "process.stdout.write(s + '\\n');",
      "process.stderr.write(s + '\\n');",
      "process.exit(require('node:fs').readFileSync('value.txt', 'utf8').trim() === 'fixed' ? 0 : 1);",
    ].join(" ");
    const fixture = await makeFixture({
      handler: defaultHandler(["A1"]),
      authKey: opaque,
      contract: makeContract({
        projectRoot: "unused",
        valueCheckScript: checkScript,
      }),
    });
    const daemonChild = spawnBuiltDaemon(fixture.home);
    await waitForDaemon(fixture.home);
    const client = await connectClient(fixture.home);
    const started = await startLoopForTestClient(client, fixture);
    const inspected = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "completed" || value.observed === "blocked" ||
        value.observed === "stopped",
    );
    expect(inspected.observed, JSON.stringify(inspected)).toBe("completed");
    expect(inspected.commit).toMatchObject({ status: "committed", changed: true });
    const logs = await client.readLoopLogs({ loopId: started.loopId, limit: 200 });
    expect(JSON.stringify(logs)).not.toContain(opaque);
    await client.close().catch(() => undefined);
    await stopChild(daemonChild);
    const store = openStore(fixture.home.home, { clock: () => new Date() });
    try {
      const evidence = store.listEvidence({ loopId: started.loopId });
      expect(evidence.length).toBeGreaterThan(0);
      expect(evidence.some((record) => record.decision === "passed")).toBe(true);
      expect(evidence.some((record) =>
        record.checks.some((item) => item.status === "failed"))).toBe(true);
      for (const record of evidence) {
        expect(JSON.stringify(record)).not.toContain(opaque);
        for (const item of record.checks) {
          expect(item.stdout ?? "").not.toContain(opaque);
          expect(item.stderr ?? "").not.toContain(opaque);
          expect(item.stdout ?? "").toContain("[REDACTED]");
          expect(item.stderr ?? "").toContain("[REDACTED]");
        }
      }
    } finally {
      store.close();
    }
    for (const file of [fixture.home.dbPath, `${fixture.home.dbPath}-wal`]) {
      if (!existsSync(file)) continue;
      expect(readFileSync(file).includes(Buffer.from(opaque, "utf8"))).toBe(false);
    }
  }, 60_000);

  test("A1.1: preview binds base, exclusions and policy and rejects stale or invalid starts", async () => {
    const fixture = await makeFixture({ handler: () => ({ kind: "stall" }) });
    spawnBuiltDaemon(fixture.home);
    await waitForDaemon(fixture.home);
    const client = await connectClient(fixture.home);
    const source = {
      kind: "yaml" as const,
      content: readFileSync(fixture.contractPath, "utf8"),
    };
    const first = await client.previewLoop({ projectPath: fixture.repo.projectRoot, source });
    expect(first.contract.excludedDirtyPaths).toEqual([]);

    fixture.repo.write("new-dirty.txt", "untracked after preview\n");
    const staleDirty = await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: first.contentDigest,
      configDigest: first.configDigest!,
      confirm: true,
    }).then(() => undefined, (error: unknown) => error);
    expect(staleDirty).toBeInstanceOf(ClientError);
    expect(staleDirty).toMatchObject({ code: "INVALID_INPUT" });
    expect((staleDirty as ClientError).message).toContain("STALE_CONFIRMATION");
    expect((await client.listLoops()).loops).toEqual([]);
    expect(fixture.server.requests).toHaveLength(0);

    const second = await client.previewLoop({ projectPath: fixture.repo.projectRoot, source });
    expect(second.contract.excludedDirtyPaths).toEqual(["new-dirty.txt"]);
    fixture.repo.commitAll("advance base after preview");
    const staleBase = await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: second.contentDigest,
      configDigest: second.configDigest!,
      confirm: true,
    }).then(() => undefined, (error: unknown) => error);
    expect(staleBase).toBeInstanceOf(ClientError);
    expect((staleBase as ClientError).message).toContain("STALE_CONFIRMATION");
    expect((await client.listLoops()).loops).toEqual([]);
    expect(fixture.server.requests).toHaveLength(0);

    const plainBase = {
      kind: "plain" as const,
      goal: "Validate contract negatives",
      acceptance: [{ id: "A1", statement: "Fixture passes" }],
      checks: [{ id: "unit", argv: ["true"], timeoutMs: 1_000 }],
      review: { path: "independent", required: true },
      policy: { mode: "goal", delivery: "local" },
      limits: {
        maxAttempts: 1, maxIterations: 1, maxToolCalls: 1,
        maxDurationMs: 1_000, maxCostMicros: 100,
      },
      model: { provider: "fixture", model: "fixture-model" },
    };
    const previewError = async (sourceOverride: unknown, expectedReason: string): Promise<void> => {
      const error = await client.previewLoop({
        projectPath: fixture.repo.projectRoot,
        source: sourceOverride as typeof source,
      }).then(() => undefined, (caught: unknown) => caught);
      expect(error, expectedReason).toBeInstanceOf(ClientError);
      expect((error as ClientError).message).toContain(expectedReason);
    };
    await previewError({ ...plainBase, acceptance: undefined }, "MISSING_ACCEPTANCE");
    await previewError({ ...plainBase, checks: undefined }, "MISSING_CHECKS");
    await previewError({ ...plainBase, review: undefined }, "MISSING_REVIEW");
    await previewError({ ...plainBase, policy: undefined }, "MISSING_POLICY");
    await previewError({ ...plainBase, policy: { mode: "pr", delivery: "local" } }, "UNSUPPORTED_POLICY");
    await previewError({ ...plainBase, limits: undefined }, "INVALID_CAPS");
    await previewError({
      ...plainBase,
      limits: { ...plainBase.limits, maxAttempts: 0 },
    }, "ZERO_ATTEMPTS");
    await previewError({ ...plainBase, model: { model: "fixture-model" } }, "INVALID_MODEL");

    const plainCli = await runCliProcess(
      fixture.home,
      [
        "start", "Validate contract negatives",
        "--acceptance", "A1=Fixture passes",
        "--check", `unit=${JSON.stringify(["true"])}`,
        "--model", "fixture/fixture-model",
        "--limits", JSON.stringify(plainBase.limits),
        "--review", "independent",
        "--policy", "local",
        "--json", "--instance", "test", "--home", fixture.home.home,
      ],
      fixture.repo.projectRoot,
    );
    expect(plainCli.code).toBe(2);
    expect(JSON.parse(plainCli.stdout)).toMatchObject({
      confirmationRequired: true,
      executionStarted: false,
      contract: { goal: "Validate contract negatives" },
    });
    expect(plainCli.stderr).toContain("CONFIRMATION_REQUIRED");
    expect((await client.listLoops()).loops).toEqual([]);

    const unavailable = await client.previewLoop({
      projectPath: fixture.repo.projectRoot,
      source: {
        ...plainBase,
        model: { provider: "fixture", model: "missing-model" },
      },
    }).then(() => undefined, (error: unknown) => error);
    expect(unavailable).toBeInstanceOf(ClientError);
    expect((unavailable as ClientError).message).toContain("INVALID_MODEL");
    expect((await client.listLoops()).loops).toEqual([]);
    expect(fixture.server.requests).toHaveLength(0);

    // A disabled model cost is also rejected before a worker is launched.
    const noPricing = createDaemonHarness();
    harnesses.push(noPricing);
    const noPricingHome = noPricing.createHome();
    makeWorkerResources(noPricingHome, fixture.server.port, { modelCost: null });
    spawnBuiltDaemon(noPricingHome);
    await waitForDaemon(noPricingHome);
    const noPricingClient = await connectClient(noPricingHome);
    const noPricingPreview = await noPricingClient.previewLoop({
      projectPath: fixture.repo.projectRoot,
      source,
    }).then(() => undefined, (error: unknown) => error);
    expect(noPricingPreview).toBeInstanceOf(ClientError);
    expect((noPricingPreview as ClientError).message).toContain("INVALID_MODEL");
    expect(fixture.server.requests).toHaveLength(0);
  }, 30_000);

  test("A1.2: handoff stays bounded after adding 10,000 unrelated events", async () => {
    const historyMarker = "HISTORY_MARKER_9b2c";
    let seeded = false;
    const historySeed = deferred<void>();
    const fixture = await makeFixture({
      handler: defaultHandler(["A1"], {
        beforeWorkerRequest: async (attempt, _request, hasTool) => {
          if (attempt === 1 && hasTool && !seeded) {
            seeded = true;
            const store = openStore(fixture.home.home, { clock: () => new Date(Date.UTC(2026, 0, 1)) });
            try {
              for (let offset = 0; offset < 10_000; offset += 64) {
                const batch = Math.min(64, 10_000 - offset);
                store.applyOnce("history", `history-${offset}`, { offset, batch }, (ctx) => {
                  for (let index = 0; index < batch; index += 1) {
                    const sequence = offset + index + 1;
                    ctx.emit({
                      type: "history.event",
                      correlationId: `history-${sequence}`,
                      data: { marker: historyMarker, index: sequence },
                    });
                  }
                  return { seeded: batch };
                });
              }
            } finally {
              store.close();
            }
            historySeed.resolve();
          }
        },
      }),
    });
    spawnBuiltDaemon(fixture.home);
    await waitForDaemon(fixture.home);
    const client = await connectClient(fixture.home);
    const source = { kind: "yaml" as const, content: readFileSync(fixture.contractPath, "utf8") };
    const preview = await client.previewLoop({ projectPath: fixture.repo.projectRoot, source });
    const started = await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: preview.contentDigest,
      configDigest: preview.configDigest!,
      confirm: true,
    });
    await historySeed.promise;
    const inspected = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "completed" || value.observed === "blocked",
      20_000,
    );
    expect(inspected.observed, JSON.stringify(inspected)).toBe("completed");
    expect(inspected.lastSequence).toBeGreaterThanOrEqual(10_000);
    const workerRequests = fixture.server.requests.filter((request) => !isReviewerRequest(request));
    expect(workerRequests.length).toBeGreaterThanOrEqual(4);
    expect(workerRequests.every((request) => !requestText(request).includes(historyMarker))).toBe(true);
    const attemptTwoPrompt = workerRequests[2]!;
    const promptText = messageText(attemptTwoPrompt.body);
    expect(promptText).toContain("Attempt one completed with partial change");
    expect(promptText).not.toContain(historyMarker);
    expect(Buffer.byteLength(promptText, "utf8")).toBeLessThanOrEqual(16 * 1024);
    for (const request of fixture.server.requests) {
      expect(Buffer.byteLength(requestText(request), "utf8")).toBeLessThan(32 * 1024);
    }
  }, 45_000);

  test("A1.3: exhausted failing checks and a missing reviewer never report success", async () => {
    const exhaustedContract = makeContract({
      projectRoot: "unused",
      valueCheckScript: "process.exit(require('fs').readFileSync('value.txt','utf8').trim()==='fixed'?0:1)",
    }).replace("max_attempts: 4", "max_attempts: 2");
    const exhausted = await makeFixture({
      handler: () => ({ kind: "text", text: "No change made", usage: { prompt: 20, completion: 5 } }),
      contract: exhaustedContract,
    });
    const exhaustedBefore = exhausted.repo.snapshotSource();
    spawnBuiltDaemon(exhausted.home);
    await waitForDaemon(exhausted.home);
    const exhaustedClient = await connectClient(exhausted.home);
    const source = { kind: "yaml" as const, content: readFileSync(exhausted.contractPath, "utf8") };
    const exhaustedPreview = await exhaustedClient.previewLoop({
      projectPath: exhausted.repo.projectRoot,
      source,
    });
    const exhaustedStart = await exhaustedClient.startLoop({
      projectPath: exhausted.repo.projectRoot,
      source,
      confirmedDigest: exhaustedPreview.contentDigest,
      configDigest: exhaustedPreview.configDigest!,
      confirm: true,
    });
    const exhaustedInspect = await waitForLoop(
      exhaustedClient,
      exhaustedStart.loopId,
      (value) => value.observed === "blocked" || value.observed === "completed",
      20_000,
    );
    expect(exhaustedInspect.observed).toBe("blocked");
    expect(exhaustedInspect.blockedReason).toContain("Attempt limit reached after CHECK_FAILED");
    expect(exhaustedInspect.latestEvidence).toMatchObject({ decision: "failed" });
    expect(exhaustedInspect.commit).toBeNull();
    expect(exhausted.server.requests.filter((request) => !isReviewerRequest(request))).toHaveLength(2);
    expect(exhausted.server.requests.filter(isReviewerRequest)).toHaveLength(0);
    expect(exhausted.repo.snapshotSource()).toEqual(exhaustedBefore);
    const duplicateBlocked = await exhaustedClient.startLoop({
      projectPath: exhausted.repo.projectRoot,
      source,
      confirmedDigest: exhaustedPreview.contentDigest,
      configDigest: exhaustedPreview.configDigest!,
      confirm: true,
    }, { key: "duplicate-blocked-key" });
    expect(duplicateBlocked.loopId).toBe(exhaustedStart.loopId);
    expect(duplicateBlocked.observed).toBe("blocked");
    expect(exhausted.server.requests).toHaveLength(2);

    const fixOnceHandler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) {
        return { kind: "text", text: "not-json-review", usage: { prompt: 20, completion: 5 } };
      }
      if (!hasToolResult(request)) {
        return {
          kind: "toolCalls",
          calls: [{
            name: "edit",
            arguments: JSON.stringify({
              path: "value.txt",
              edits: [{ oldText: "broken\n", newText: "fixed\n" }],
            }),
          }],
          usage: { prompt: 25, completion: 8 },
        };
      }
      return { kind: "text", text: "Fixed", usage: { prompt: 25, completion: 5 } };
    };
    const missing = await makeFixture({ handler: fixOnceHandler });
    const missingBefore = missing.repo.snapshotSource();
    spawnBuiltDaemon(missing.home);
    await waitForDaemon(missing.home);
    const missingClient = await connectClient(missing.home);
    const missingSource = { kind: "yaml" as const, content: readFileSync(missing.contractPath, "utf8") };
    const missingPreview = await missingClient.previewLoop({
      projectPath: missing.repo.projectRoot,
      source: missingSource,
    });
    const missingStart = await missingClient.startLoop({
      projectPath: missing.repo.projectRoot,
      source: missingSource,
      confirmedDigest: missingPreview.contentDigest,
      configDigest: missingPreview.configDigest!,
      confirm: true,
    });
    const missingInspect = await waitForLoop(
      missingClient,
      missingStart.loopId,
      (value) => value.observed === "blocked" || value.observed === "completed",
      20_000,
    );
    expect(missingInspect.observed).toBe("blocked");
    expect(missingInspect.blockedReason).toContain("INVALID_REVIEW");
    expect(missingInspect.latestEvidence).toMatchObject({ decision: "failed" });
    expect(missingInspect.commit).toBeNull();
    expect(missing.server.requests.filter(isReviewerRequest)).toHaveLength(1);
    expect(missing.repo.snapshotSource()).toEqual(missingBefore);
  }, 45_000);

  test("client disconnect does not stop an in-flight loop", async () => {
    let workerRequest = 0;
    let respondFirst: ((result: Exclude<RouteResult, { kind: "deferred" | "stall" }>) => void) | undefined;
    const entered = deferred<void>();
    const handler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) return approvedReviewerResponse(request, ["A1"]);
      workerRequest += 1;
      if (workerRequest === 1) {
        return {
          kind: "deferred",
          onRequest: (respond) => {
            respondFirst = respond;
            entered.resolve();
          },
        };
      }
      return { kind: "text", text: "Fixed", usage: { prompt: 25, completion: 5 } };
    };
    const fixture = await makeFixture({ handler });
    spawnBuiltDaemon(fixture.home);
    await waitForDaemon(fixture.home);
    const firstClient = await connectClient(fixture.home);
    const source = { kind: "yaml" as const, content: readFileSync(fixture.contractPath, "utf8") };
    const preview = await firstClient.previewLoop({ projectPath: fixture.repo.projectRoot, source });
    const started = await firstClient.startLoop({
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: preview.contentDigest,
      configDigest: preview.configDigest!,
      confirm: true,
    });
    await entered.promise;
    await firstClient.close();
    respondFirst!({
      kind: "toolCalls",
      calls: [{
        name: "edit",
        arguments: JSON.stringify({
          path: "value.txt",
          edits: [{ oldText: "broken\n", newText: "fixed\n" }],
        }),
      }],
      usage: { prompt: 25, completion: 8 },
    });
    const secondClient = await connectClient(fixture.home);
    const inspected = await waitForLoop(
      secondClient,
      started.loopId,
      (value) => value.observed === "completed" || value.observed === "blocked",
      20_000,
    );
    expect(inspected.observed, JSON.stringify(inspected)).toBe("completed");
    expect(inspected.commit).toMatchObject({ status: "committed", changed: true });
    expect(readFileSync(join(
      fixture.home.home,
      "runs",
      started.loopId,
      "worktrees",
      inspected.workspace!.workspaceId,
      "value.txt",
    ), "utf8")).toBe("fixed\n");
  }, 30_000);

  test("A1.4: verified unchanged work skips an empty commit", async () => {
    const handler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) return approvedReviewerResponse(request, ["A1"]);
      return { kind: "text", text: "No changes needed", usage: { prompt: 20, completion: 5 } };
    };
    const fixture = await makeFixture({
      handler,
      files: { "value.txt": "fixed\n", "README.md": "fixture\n" },
    });
    const baseSha = fixture.repo.headSha();
    spawnBuiltDaemon(fixture.home);
    await waitForDaemon(fixture.home);
    const client = await connectClient(fixture.home);
    const started = await startLoopForTestClient(client, fixture);
    const inspected = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "completed" || value.observed === "blocked",
      20_000,
    );
    expect(inspected.observed, JSON.stringify(inspected)).toBe("completed");
    expect(inspected.commit).toMatchObject({ status: "unchanged", changed: false });
    expect(inspected.commit?.commitSha).toBeUndefined();
    expect(fixture.repo.git(["rev-list", "--count", `${baseSha}..${inspected.workspace!.branchRef}`]).stdout.trim()).toBe("0");
    expect(fixture.repo.git(["rev-parse", inspected.workspace!.branchRef]).stdout.trim()).toBe(baseSha);
  }, 30_000);

  test("A1.1: receipt-first start replay, conflict and dedup do not kick or requeue", async () => {
    const entered = deferred<void>();
    let workerRequests = 0;
    const handler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) return approvedReviewerResponse(request, ["A1"]);
      workerRequests += 1;
      return {
        kind: "deferred",
        onRequest: () => {
          entered.resolve();
        },
      };
    };
    const fixture = await makeFixture({ handler });
    spawnBuiltDaemon(fixture.home);
    await waitForDaemon(fixture.home);
    const client = await connectClient(fixture.home);
    const source = { kind: "yaml" as const, content: readFileSync(fixture.contractPath, "utf8") };
    const preview = await client.previewLoop({ projectPath: fixture.repo.projectRoot, source });
    const input = {
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: preview.contentDigest,
      configDigest: preview.configDigest!,
      confirm: true as const,
    };
    const started = await client.startLoop(input, { key: "receipt-key" });
    await entered.promise;
    expect(fixture.server.requests).toHaveLength(1);
    const duplicate = await client.startLoop(input, { key: "dedup-key" });
    expect(duplicate.loopId).toBe(started.loopId);
    expect(duplicate.runId).toBe(started.runId);
    expect(fixture.server.requests).toHaveLength(1);
    fixture.repo.write("late-dirty.txt", "new dirty after start\n");
    const replay = await client.startLoop(input, { key: "receipt-key" });
    expect(replay).toEqual(started);
    expect(fixture.server.requests).toHaveLength(1);
    const conflict = await client.startLoop({
      ...input,
      source: {
        kind: "yaml",
        content: source.content.replace("Fix the fixture value", "Conflicting goal"),
      },
    }, { key: "receipt-key" }).then(() => undefined, (error: unknown) => error);
    expect(conflict).toBeInstanceOf(ClientError);
    expect(conflict).toMatchObject({ code: "CONFLICT" });
    expect(fixture.server.requests).toHaveLength(1);
    expect((await client.listLoops()).loops).toHaveLength(1);
    expect(workerRequests).toBe(1);
  }, 30_000);

  test("A1.1: worker config binding rejects preview drift, missing confirmation and reviewer drift", async () => {
    const fixture = await makeFixture({ handler: () => ({ kind: "stall" }) });
    spawnBuiltDaemon(fixture.home);
    await waitForDaemon(fixture.home);
    const client = await connectClient(fixture.home);
    const source = { kind: "yaml" as const, content: readFileSync(fixture.contractPath, "utf8") };
    const preview = await client.previewLoop({ projectPath: fixture.repo.projectRoot, source });
    expect(preview.configDigest).toMatch(/^[0-9a-f]{64}$/);
    const resourcesPath = join(fixture.home.home, "worker", ".looper", "worker", "resources.json");
    const originalResources = readFileSync(resourcesPath, "utf8");
    const changed = JSON.parse(originalResources) as { tools: { worker: string[]; reviewer: string[] } };
    changed.tools.worker = [...changed.tools.worker, "write"];
    writeFileSync(resourcesPath, JSON.stringify(changed, null, 2), { mode: 0o600 });
    const drifted = await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: preview.contentDigest,
      configDigest: preview.configDigest!,
      confirm: true,
    }).then(() => undefined, (error: unknown) => error);
    expect(drifted).toBeInstanceOf(ClientError);
    expect((drifted as ClientError).message).toContain("STALE_CONFIRMATION");
    expect((await client.listLoops()).loops).toEqual([]);
    expect(fixture.server.requests).toHaveLength(0);
    writeFileSync(resourcesPath, originalResources, { mode: 0o600 });
    const missingBinding = await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: preview.contentDigest,
      confirm: true,
    } as never).then(() => undefined, (error: unknown) => error);
    expect(missingBinding).toBeInstanceOf(ClientError);
    expect((missingBinding as ClientError).message).toContain("STALE_CONFIRMATION");
    expect((await client.listLoops()).loops).toEqual([]);
    const started = await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: preview.contentDigest,
      configDigest: preview.configDigest!,
      confirm: true,
    }, { key: "binding-key" });
    const store = openStore(fixture.home.home, { clock: () => new Date() });
    try {
      const rawBinding = store.getMetadata(loopBindingMetadataKey(started.loopId));
      expect(rawBinding).toBeDefined();
      expect(rawBinding).toContain(preview.configDigest!);
      expect(rawBinding).not.toContain("sk-fixture-secret-123456");
    } finally {
      store.close();
    }
    const inspected = await client.inspectLoop({ loopId: started.loopId });
    await client.stopLoop({
      loopId: started.loopId,
      expectedRevision: inspected.revision,
      emergency: true,
    });

    // Reviewer dispatch rechecks the consent binding after the worker finishes.
    let mutateResources: (() => void) | undefined;
    const driftHandler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) return approvedReviewerResponse(request, ["A1"]);
      if (!hasToolResult(request)) {
        return editCallResult("value.txt", "broken\n", "fixed\n");
      }
      mutateResources?.();
      return { kind: "text", text: "Fixed", usage: { prompt: 25, completion: 5 } };
    };
    const reviewerDrift = await makeFixture({ handler: driftHandler });
    const reviewerResources = join(
      reviewerDrift.home.home, "worker", ".looper", "worker", "resources.json",
    );
    mutateResources = () => {
      const value = JSON.parse(readFileSync(reviewerResources, "utf8")) as {
        tools: { worker: string[]; reviewer: string[] };
      };
      value.tools.reviewer = [...value.tools.reviewer, "grep"];
      writeFileSync(reviewerResources, JSON.stringify(value, null, 2), { mode: 0o600 });
    };
    spawnBuiltDaemon(reviewerDrift.home);
    await waitForDaemon(reviewerDrift.home);
    const driftClient = await connectClient(reviewerDrift.home);
    const driftStarted = await startLoopForTestClient(driftClient, reviewerDrift);
    const driftBlocked = await waitForLoop(
      driftClient,
      driftStarted.loopId,
      (value) => value.observed === "blocked" || value.observed === "completed",
      20_000,
    );
    expect(driftBlocked.observed).toBe("blocked");
    expect(driftBlocked.blockedReason).toContain("STALE_CONFIRMATION");
    expect(driftBlocked.commit).toBeNull();
    expect(driftBlocked.latestEvidence).toBeNull();
    expect(reviewerDrift.server.requests.filter(isReviewerRequest)).toHaveLength(0);
    expect(reviewerDrift.server.requests.filter((request) => !isReviewerRequest(request))).toHaveLength(2);
  }, 45_000);

  test("A1.1/R3: daemon refuses bash tool profiles at preview and creates no loop", async () => {
    const fixture = await makeFixture({ handler: () => ({ kind: "stall" }) });
    spawnBuiltDaemon(fixture.home);
    await waitForDaemon(fixture.home);
    const client = await connectClient(fixture.home);
    const source = { kind: "yaml" as const, content: readFileSync(fixture.contractPath, "utf8") };
    const resourcesPath = join(fixture.home.home, "worker", ".looper", "worker", "resources.json");
    const originalResources = readFileSync(resourcesPath, "utf8");
    const changed = JSON.parse(originalResources) as { tools: { worker: string[]; reviewer: string[] } };
    changed.tools.worker = [...changed.tools.worker, "bash"];
    writeFileSync(resourcesPath, JSON.stringify(changed, null, 2), { mode: 0o600 });
    const workerError = await client.previewLoop({
      projectPath: fixture.repo.projectRoot,
      source,
    }).then(() => undefined, (error: unknown) => error);
    expect(workerError).toBeInstanceOf(ClientError);
    expect((workerError as ClientError).message).toContain("INVALID_MODEL");
    expect((workerError as ClientError).message).toMatch(
      /worker tools: bash tool is refused.*detached process group cannot be contained/i,
    );
    expect((await client.listLoops()).loops).toEqual([]);
    expect(fixture.server.requests).toHaveLength(0);
    // Reviewer profiles requesting bash are refused the same way.
    changed.tools.worker = ["read", "edit"];
    changed.tools.reviewer = ["bash"];
    writeFileSync(resourcesPath, JSON.stringify(changed, null, 2), { mode: 0o600 });
    const reviewerError = await client.previewLoop({
      projectPath: fixture.repo.projectRoot,
      source,
    }).then(() => undefined, (error: unknown) => error);
    expect(reviewerError).toBeInstanceOf(ClientError);
    expect((reviewerError as ClientError).message).toMatch(
      /reviewer tools: bash tool is refused/i,
    );
    expect((await client.listLoops()).loops).toEqual([]);
    expect(fixture.server.requests).toHaveLength(0);
    // Restoring a supported profile previews normally: bash was refused,
    // never silently stripped from an otherwise runnable request.
    writeFileSync(resourcesPath, originalResources, { mode: 0o600 });
    const preview = await client.previewLoop({ projectPath: fixture.repo.projectRoot, source });
    expect(preview.configDigest).toMatch(/^[0-9a-f]{64}$/);
    expect((await client.listLoops()).loops).toEqual([]);
  }, 30_000);

  test("R3: inherited-pipe check containment uncertainty blocks the loop and starts no new writer", async () => {
    const fixture = await makeFixture();
    const pidFile = join(fixture.repo.root, "check-descendant.pid");
    // Contract argv rejects control characters, so the script is one line.
    const checkScript = [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const descendantCode = 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 8000);';",
      "const child = spawn(process.execPath, ['-e', descendantCode], { stdio: 'inherit' });",
      `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
      "process.exit(0);",
    ].join(" ");
    writeFileSync(fixture.contractPath, makeContract({
      projectRoot: fixture.repo.projectRoot,
      valueCheckScript: checkScript,
    }), "utf8");
    spawnBuiltDaemon(fixture.home);
    await waitForDaemon(fixture.home);
    const client = await connectClient(fixture.home);
    let descendantPid: number | undefined;
    try {
      const started = await startLoopForTestClient(client, fixture);
      const inspected = await waitForLoop(
        client,
        started.loopId,
        (value) => value.observed === "blocked" || value.observed === "completed",
        25_000,
      );
      expect(inspected.observed).toBe("blocked");
      expect(inspected.blockedReason).toContain("INCOMPLETE_EVIDENCE");
      expect(inspected.commit).toBeNull();
      expect(inspected.latestEvidence).toMatchObject({ decision: "failed" });
      // Exactly one writer attempt (edit tool call + final text) ran; no
      // reviewer was dispatched and no second writer starts on uncertainty.
      expect(fixture.server.requests.filter((request) => !isReviewerRequest(request)))
        .toHaveLength(2);
      expect(fixture.server.requests.filter(isReviewerRequest)).toHaveLength(0);
      const duplicate = await startLoopForTestClient(client, fixture);
      expect(duplicate.loopId).toBe(started.loopId);
      expect(fixture.server.requests).toHaveLength(2);
      // The pipe-holding descendant is quarantined, not signaled by ID.
      expect(existsSync(pidFile)).toBe(true);
      descendantPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isSafeInteger(descendantPid)).toBe(true);
      let alive = false;
      try {
        process.kill(descendantPid, 0);
        alive = true;
      } catch {
        alive = false;
      }
      expect(alive).toBe(true);
    } finally {
      if (descendantPid !== undefined && Number.isSafeInteger(descendantPid)) {
        try {
          process.kill(descendantPid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  }, 45_000);

  test("A1.1: secret-bearing input fails closed and legacy observations are redacted", async () => {
    const fixture = await makeFixture({ handler: () => ({ kind: "stall" }) });
    spawnBuiltDaemon(fixture.home);
    await waitForDaemon(fixture.home);
    const client = await connectClient(fixture.home);
    const secret = "sk-syntheticCanaryCredential88776655";
    const literalKey = "opaqueTestKey54321";
    const plain = {
      kind: "plain" as const,
      goal: "Change x",
      acceptance: [{ id: "A1", statement: "Fixture passes" }],
      checks: [{ id: "unit", argv: ["true"], timeoutMs: 1_000 }],
      review: { path: "independent", required: true },
      policy: { mode: "goal", delivery: "local" },
      limits: {
        maxAttempts: 4, maxIterations: 8, maxToolCalls: 10,
        maxDurationMs: 60_000, maxCostMicros: 100_000,
      },
      model: { provider: "fixture", model: "fixture-model" },
    };
    const expectSecretRejected = async (source: unknown, forbidden: string): Promise<void> => {
      const error = await client.previewLoop({
        projectPath: fixture.repo.projectRoot,
        source: source as typeof plain,
      }).then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(ClientError);
      expect((error as ClientError).message).toContain("SECRET_DETECTED");
      expect(JSON.stringify(error)).not.toContain(forbidden);
    };
    await expectSecretRejected({ ...plain, goal: `Remove ${secret}` }, secret);
    await expectSecretRejected({
      ...plain,
      acceptance: [{ id: "A1", statement: `Never print ${secret}` }],
    }, secret);
    await expectSecretRejected({
      ...plain,
      checks: [{ id: "unit", argv: ["true", secret], timeoutMs: 1_000 }],
    }, secret);
    const authPath = join(fixture.home.home, "worker", ".looper", "worker", "auth.json");
    writeFileSync(authPath, JSON.stringify({
      fixture: { type: "api_key", key: literalKey },
    }), { mode: 0o600 });
    await expectSecretRejected({ ...plain, goal: `Use ${literalKey}` }, literalKey);
    expect((await client.listLoops()).loops).toEqual([]);
    expect(fixture.server.requests).toHaveLength(0);

    const legacy = await makeFixture({ handler: () => ({ kind: "stall" }) });
    writeFileSync(
      join(legacy.home.home, "worker", ".looper", "worker", "auth.json"),
      JSON.stringify({ fixture: { type: "api_key", key: literalKey } }),
      { mode: 0o600 },
    );
    const facts = await readWorkspaceFacts(legacy.repo.projectRoot);
    const legacyContract = createGoalContract({
      goal: `Legacy ${secret} ${literalKey}`,
      acceptance: [{ id: "A1", statement: `Legacy ${secret}` }],
      checks: [{ id: "unit", argv: ["true", secret, literalKey], timeoutMs: 1_000 }],
      review: { path: "independent", required: true },
      policy: { mode: "goal", delivery: "local" },
      limits: {
        maxAttempts: 4, maxIterations: 8, maxToolCalls: 10,
        maxDurationMs: 60_000, maxCostMicros: 100_000,
      },
      model: { provider: "fixture", model: "fixture-model" },
      project: facts.project,
      baseSha: facts.baseSha,
      excludedDirtyPaths: facts.excludedDirtyPaths,
    });
    const loaderResult = loadLoopWorkerResources(legacy.home.home, legacyContract);
    expect(Object.hasOwn(loaderResult, "auth")).toBe(false);
    expect(JSON.stringify(loaderResult)).not.toContain(literalKey);
    const store = openStore(legacy.home.home, { clock: () => new Date(0) });
    try {
      store.applyOnce("loop", "legacy-start", {}, (ctx) => ctx.startGoal({
        loopId: "legacy-1",
        runId: "legacy-run",
        taskId: "legacy-task",
        actor: "user",
        contract: legacyContract,
        confirmedDigest: legacyContract.contentDigest,
      }));
    } finally {
      store.close();
    }
    spawnBuiltDaemon(legacy.home);
    await waitForDaemon(legacy.home);
    const legacyClient = await connectClient(legacy.home);
    const inspected = await legacyClient.inspectLoop({ loopId: "legacy-1" });
    const inspectJson = JSON.stringify(inspected);
    expect(inspectJson).not.toContain(secret);
    expect(inspectJson).not.toContain(literalKey);
    expect(inspected.contract.goal).toContain("[REDACTED]");
    expect(inspected.contract.checks[0]?.argv).toContain("[REDACTED]");
    const listed = await legacyClient.listLoops();
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(JSON.stringify(listed)).not.toContain(literalKey);
    const logs = await legacyClient.readLoopLogs({ loopId: "legacy-1" });
    expect(JSON.stringify(logs)).not.toContain(secret);
    expect(JSON.stringify(logs)).not.toContain(literalKey);
  }, 45_000);

  test("A1.1: targeted check cannot drift worker resources before reviewer fork and unknown effects stay uncertain", async () => {
    let workerRequests = 0;
    let reviewerRequests = 0;
    const handler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) {
        reviewerRequests += 1;
        return approvedReviewerResponse(request, ["A1"]);
      }
      workerRequests += 1;
      if (!hasToolResult(request)) {
        return editCallResult("value.txt", "broken\n", "fixed\n");
      }
      return { kind: "text", text: "Fixed", usage: { prompt: 25, completion: 5 } };
    };
    const fixture = await makeFixture({ handler });
    const resourcesPath = join(fixture.home.home, "worker", ".looper", "worker", "resources.json");
    const script = [
      "const fs = require('node:fs');",
      `const path = ${JSON.stringify(resourcesPath)};`,
      "const value = JSON.parse(fs.readFileSync(path, 'utf8'));",
      "value.limits[\"margin\" + \"Tokens\"] = 19;",
      "fs.writeFileSync(path, JSON.stringify(value));",
    ].join(" ");
    writeFileSync(fixture.contractPath, makeContract({
      projectRoot: fixture.repo.projectRoot,
      valueCheckScript: script,
    }));
    spawnBuiltDaemon(fixture.home);
    await waitForDaemon(fixture.home);
    const client = await connectClient(fixture.home);
    const started = await startLoopForTestClient(client, fixture);
    const blocked = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "blocked" || value.observed === "completed",
      20_000,
    );
    expect(blocked.observed, JSON.stringify(blocked)).toBe("blocked");
    expect(blocked.blockedReason).toContain("STALE_CONFIRMATION");
    expect(blocked.commit).toBeNull();
    expect(workerRequests).toBe(2);
    expect(reviewerRequests).toBe(0);
    expect(JSON.parse(readFileSync(resourcesPath, "utf8")).limits.marginTokens).toBe(19);

    const store = openStore(fixture.home.home, { clock: () => new Date() });
    try {
      const reviewerAttempt = store.listAttempts({ loopId: started.loopId }, 100)
        .find((attempt) => attempt.role === "reviewer");
      expect(reviewerAttempt).toBeDefined();
      expect(store.getLeaseForAttempt(reviewerAttempt!.attemptId)?.status).toBe("released");
      expect(store.getReservation(reviewerAttempt!.reservationId)).toMatchObject({
        status: "settled",
        finalReported: true,
      });
      const outbox = store.listOutboxForLoop(started.loopId).intents;
      expect(outbox.find((intent) =>
        intent.key === `dispatch:${reviewerAttempt!.attemptId}`)?.status).toBe("uncertain");
      expect(outbox.find((intent) => intent.kind === "verification.request")?.status)
        .toBe("uncertain");
      expect(store.listCommitOperations({ loopId: started.loopId })).toEqual([]);
    } finally {
      store.close();
    }
  }, 45_000);

  test("A1.1: resource drift during full checks blocks commit and completion after review", async () => {
    let reviewerRequests = 0;
    const handler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) {
        reviewerRequests += 1;
        return approvedReviewerResponse(request, ["A1"]);
      }
      if (!hasToolResult(request)) {
        return editCallResult("value.txt", "broken\n", "fixed\n");
      }
      return { kind: "text", text: "Fixed", usage: { prompt: 25, completion: 5 } };
    };
    const fixture = await makeFixture({ handler });
    const resourcesPath = join(fixture.home.home, "worker", ".looper", "worker", "resources.json");
    const markerPath = join(fixture.home.root, "full-check-marker");
    const script = [
      "const fs = require('node:fs');",
      `const marker = ${JSON.stringify(markerPath)};`,
      `const path = ${JSON.stringify(resourcesPath)};`,
      "if (!fs.existsSync(marker)) { fs.writeFileSync(marker, '1'); process.exit(0); }",
      "const value = JSON.parse(fs.readFileSync(path, 'utf8'));",
      "value.limits[\"margin\" + \"Tokens\"] = 19;",
      "fs.writeFileSync(path, JSON.stringify(value));",
      "process.exit(0);",
    ].join(" ");
    writeFileSync(fixture.contractPath, makeContract({
      projectRoot: fixture.repo.projectRoot,
      valueCheckScript: script,
    }));
    spawnBuiltDaemon(fixture.home);
    await waitForDaemon(fixture.home);
    const client = await connectClient(fixture.home);
    const started = await startLoopForTestClient(client, fixture);
    const blocked = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "blocked" || value.observed === "completed",
      20_000,
    );
    expect(blocked.observed, JSON.stringify(blocked)).toBe("blocked");
    expect(blocked.blockedReason).toContain("STALE_CONFIRMATION");
    expect(blocked.commit).toBeNull();
    expect(reviewerRequests).toBe(1);
    expect(JSON.parse(readFileSync(resourcesPath, "utf8")).limits.marginTokens).toBe(19);
    const store = openStore(fixture.home.home, { clock: () => new Date() });
    try {
      expect(store.listCommitOperations({ loopId: started.loopId })).toEqual([]);
      expect(store.getLoop(started.loopId)?.observed).toBe("blocked");
    } finally {
      store.close();
    }
  }, 45_000);

  test("A1.1: effective model overrides, headers, duplicates and per-model endpoints are rejected or bound", async () => {
    const fixture = await makeFixture({ handler: () => ({ kind: "stall" }) });
    spawnBuiltDaemon(fixture.home);
    await waitForDaemon(fixture.home);
    const client = await connectClient(fixture.home);
    const source = { kind: "yaml" as const, content: readFileSync(fixture.contractPath, "utf8") };
    const modelsPath = join(fixture.home.home, "worker", ".looper", "worker", "models.json");
    const originalModels = JSON.parse(readFileSync(modelsPath, "utf8")) as {
      providers: {
        fixture: {
          baseUrl: string;
          api: string;
          models: Array<Record<string, unknown>>;
          [key: string]: unknown;
        };
      };
      [key: string]: unknown;
    };
    const cloneModels = () => JSON.parse(JSON.stringify(originalModels)) as typeof originalModels;
    const writeModels = (value: unknown): void => {
      writeFileSync(modelsPath, JSON.stringify(value, null, 2), { mode: 0o600 });
    };
    const expectInvalid = async (label: string): Promise<void> => {
      const error = await client.previewLoop({
        projectPath: fixture.repo.projectRoot,
        source,
      }).then(() => undefined, (caught: unknown) => caught);
      expect(error, label).toBeInstanceOf(ClientError);
      expect((error as ClientError).message, label).toContain("INVALID_MODEL");
    };
    const duplicate = cloneModels();
    duplicate.providers.fixture.models.push({ ...duplicate.providers.fixture.models[0] });
    writeModels(duplicate);
    await expectInvalid("duplicate model id");
    const providerHeaders = cloneModels();
    providerHeaders.providers.fixture.headers = { Authorization: "Bearer opaqueModelCanary" };
    writeModels(providerHeaders);
    await expectInvalid("provider headers");
    const modelHeaders = cloneModels();
    modelHeaders.providers.fixture.models[0]!.headers = { "x-test": "opaqueModelCanary" };
    writeModels(modelHeaders);
    await expectInvalid("model headers");
    const providerCompat = cloneModels();
    providerCompat.providers.fixture.compat = { supportsDeveloperRole: true };
    writeModels(providerCompat);
    await expectInvalid("provider compat");
    const modelCompat = cloneModels();
    modelCompat.providers.fixture.models[0]!.compat = { supportsStore: false };
    writeModels(modelCompat);
    await expectInvalid("model compat");
    const modelBaseUrl = cloneModels();
    modelBaseUrl.providers.fixture.models[0]!.baseUrl = "http://127.0.0.1:1/v1";
    writeModels(modelBaseUrl);
    await expectInvalid("per-model base URL");
    const overrides = cloneModels();
    overrides.providers.fixture.modelOverrides = {
      "fixture-model": { cost: { input: 9 } },
    };
    writeModels(overrides);
    await expectInvalid("model override pricing");
    const costTiers = cloneModels();
    costTiers.providers.fixture.models[0]!.cost = {
      input: 1, output: 2, cacheRead: 0, cacheWrite: 0,
      tiers: [{ inputTokensAbove: 1000, input: 9, output: 9, cacheRead: 0, cacheWrite: 0 }],
    };
    writeModels(costTiers);
    await expectInvalid("pricing tiers");

    writeModels(originalModels);
    const preview = await client.previewLoop({ projectPath: fixture.repo.projectRoot, source });
    expect(preview.configDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(preview)).not.toContain("sk-fixture-secret-123456");
    const changedCost = cloneModels();
    changedCost.providers.fixture.models[0]!.cost = {
      input: 9, output: 2, cacheRead: 0, cacheWrite: 0,
    };
    writeModels(changedCost);
    const costDrift = await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: preview.contentDigest,
      configDigest: preview.configDigest!,
      confirm: true,
    }, { key: "model-cost-drift" }).then(() => undefined, (caught: unknown) => caught);
    expect(costDrift).toBeInstanceOf(ClientError);
    expect((costDrift as ClientError).message).toContain("STALE_CONFIRMATION");
    const changedEndpoint = cloneModels();
    changedEndpoint.providers.fixture.baseUrl = "http://127.0.0.1:1/v1";
    writeModels(changedEndpoint);
    const endpointDrift = await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: preview.contentDigest,
      configDigest: preview.configDigest!,
      confirm: true,
    }, { key: "model-endpoint-drift" }).then(() => undefined, (caught: unknown) => caught);
    expect(endpointDrift).toBeInstanceOf(ClientError);
    expect((endpointDrift as ClientError).message).toContain("STALE_CONFIRMATION");
    expect((await client.listLoops()).loops).toEqual([]);
    expect(fixture.server.requests).toHaveLength(0);
  }, 45_000);

  test("A1.1: rejects invalid catalogs and binds built-in model ids to explicit loopback endpoints", async () => {
    const fixture = await makeFixture({ handler: defaultHandler(["A1"]) });
    const openAi = configureOpenAiFixture(fixture.home, fixture.server.port);
    const validModels = openAi.validModels();
    const badModels = structuredClone(validModels);
    badModels.providers.openai!.models.push({
      id: "bad-sibling",
      name: "Bad Sibling",
      reasoning: false,
      input: ["audio"],
      contextWindow: 8000,
      maxTokens: 128,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    openAi.writeModels(badModels);
    writeFileSync(fixture.contractPath, makeContract({
      projectRoot: fixture.repo.projectRoot,
      valueCheckScript: "process.exit(require('fs').readFileSync('value.txt','utf8').trim()==='fixed'?0:1)",
      model: { provider: "openai", model: "gpt-4o" },
    }));
    spawnBuiltDaemon(fixture.home);
    await waitForDaemon(fixture.home);
    const client = await connectClient(fixture.home);
    const source = {
      kind: "yaml" as const,
      content: readFileSync(fixture.contractPath, "utf8"),
    };
    const invalid = await client.previewLoop({
      projectPath: fixture.repo.projectRoot,
      source,
    }).then(() => undefined, (error: unknown) => error);
    expect(invalid).toBeInstanceOf(ClientError);
    expect((invalid as ClientError).message).toContain("INVALID_MODEL");
    expect((await client.listLoops()).loops).toEqual([]);
    expect(fixture.server.requests).toHaveLength(0);

    const unknownProvider = structuredClone(validModels);
    unknownProvider.providers.other = {
      baseUrl: `http://127.0.0.1:${fixture.server.port}/v1`,
      api: "google-vertex",
      models: [{ ...unknownProvider.providers.openai!.models[0]!, id: "other-model" }],
    };
    openAi.writeModels(unknownProvider);
    const unknown = await client.previewLoop({
      projectPath: fixture.repo.projectRoot,
      source,
    }).then(() => undefined, (error: unknown) => error);
    expect(unknown).toBeInstanceOf(ClientError);
    expect((unknown as ClientError).message).toContain("INVALID_MODEL");
    expect(fixture.server.requests).toHaveLength(0);

    const templated = structuredClone(validModels);
    templated.providers.openai!.baseUrl = "https://example.invalid/{location}/v1";
    openAi.writeModels(templated);
    const template = await client.previewLoop({
      projectPath: fixture.repo.projectRoot,
      source,
    }).then(() => undefined, (error: unknown) => error);
    expect(template).toBeInstanceOf(ClientError);
    expect((template as ClientError).message).toContain("INVALID_MODEL");
    expect(fixture.server.requests).toHaveLength(0);

    rmSync(openAi.modelsPath, { force: true });
    const missing = await client.previewLoop({
      projectPath: fixture.repo.projectRoot,
      source,
    }).then(() => undefined, (error: unknown) => error);
    expect(missing).toBeInstanceOf(ClientError);
    expect((missing as ClientError).message).toContain("INVALID_MODEL");
    expect(fixture.server.requests).toHaveLength(0);

    openAi.writeModels(validModels);
    const preview = await client.previewLoop({
      projectPath: fixture.repo.projectRoot,
      source,
    });
    expect(preview.configDigest).toMatch(/^[0-9a-f]{64}$/);
    const started = await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: preview.contentDigest,
      configDigest: preview.configDigest!,
      confirm: true,
    });
    const inspected = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "completed" || value.observed === "blocked" ||
        value.observed === "stopped",
      25_000,
    );
    expect(inspected.observed, JSON.stringify(inspected)).toBe("completed");
    expect(fixture.server.requests.length).toBeGreaterThanOrEqual(2);
    expect(fixture.server.requests.some(isReviewerRequest)).toBe(true);
  }, 45_000);

  test("A1.1: model catalog drift after daemon preflight blocks reviewer dispatch", async () => {
    let drifted = false;
    let modelsPath = "";
    const fixture = await makeFixture({
      handler: defaultHandler(["A1"], {
        beforeWorkerRequest: (_attempt, _request, hasTool) => {
          if (!drifted && hasTool) {
            drifted = true;
            const value = JSON.parse(readFileSync(modelsPath, "utf8")) as {
              providers: { openai: { models: Array<Record<string, unknown>> } };
            };
            const cost = value.providers.openai.models[0]!.cost as Record<string, number>;
            cost.input = 9;
            writeFileSync(modelsPath, JSON.stringify(value, null, 2), { mode: 0o600 });
            chmodSync(modelsPath, 0o600);
          }
        },
      }),
    });
    const openAi = configureOpenAiFixture(fixture.home, fixture.server.port);
    modelsPath = openAi.modelsPath;
    openAi.writeModels(openAi.validModels());
    writeFileSync(fixture.contractPath, makeContract({
      projectRoot: fixture.repo.projectRoot,
      valueCheckScript: "process.exit(require('fs').readFileSync('value.txt','utf8').trim()==='fixed'?0:1)",
      model: { provider: "openai", model: "gpt-4o" },
    }));
    spawnBuiltDaemon(fixture.home);
    await waitForDaemon(fixture.home);
    const client = await connectClient(fixture.home);
    const started = await startLoopForTestClient(client, fixture);
    const blocked = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "blocked" || value.observed === "completed" ||
        value.observed === "stopped",
      25_000,
    );
    expect(blocked.observed, JSON.stringify(blocked)).toBe("blocked");
    expect(blocked.blockedReason).toContain("STALE_CONFIRMATION");
    expect(blocked.commit).toBeNull();
    expect(fixture.server.requests.filter((request) => !isReviewerRequest(request)).length)
      .toBeGreaterThanOrEqual(2);
    expect(fixture.server.requests.filter(isReviewerRequest)).toHaveLength(0);
  }, 45_000);

  test("A1.1/R2: mixed CLI sources create nothing and durable inputs exclude YAML comments and secret mutation keys", async () => {
    const opaque = "OpaqueConfiguredCanary918273645";
    const recognizable = "sk-recognizableCanary1234567890ABCDEF";
    const canaries = [opaque, recognizable];
    const fifoRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "looper-r2-fifo-")));
    const fifoPath = join(fifoRoot, "block.fifo");
    const fifoCreated = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
    if (fifoCreated.status !== 0) throw new Error(`mkfifo failed: ${fifoCreated.stderr}`);
    const fifoChild = spawn(process.execPath, ["-e", `
      const fs = require("fs");
      const fd = fs.openSync(${JSON.stringify(fifoPath)}, "w");
      fs.writeFileSync(${JSON.stringify(join(fifoRoot, "opened"))}, String(fd));
      setInterval(() => {}, 1000);
    `], { stdio: "ignore" });
    cliProcesses.push(fifoChild);
    let workerRequests = 0;
    const secondAttemptStarted = deferred<void>();
    const fixture = await makeFixture({
      handler: (request) => {
        if (isReviewerRequest(request)) return approvedReviewerResponse(request, ["A1"]);
        workerRequests += 1;
        if (workerRequests === 1) return editCallResult("value.txt", "broken\n", "partial\n");
        if (workerRequests === 2) return editCallResult(fifoPath, "blocked\n", "never\n");
        secondAttemptStarted.resolve();
        return { kind: "stall" };
      },
    });
    const authPath = join(fixture.home.home, "worker", ".looper", "worker", "auth.json");
    writeFileSync(authPath, JSON.stringify({
      fixture: { type: "api_key", key: opaque },
    }), { mode: 0o600 });
    chmodSync(authPath, 0o600);
    const commented = `${readFileSync(fixture.contractPath, "utf8")}# ${recognizable} ${opaque}\n`;
    writeFileSync(fixture.contractPath, commented);
    const daemonChild = spawnBuiltDaemon(fixture.home);
    await waitForDaemon(fixture.home);
    const client = await connectClient(fixture.home);
    const source = { kind: "yaml" as const, content: commented };
    const preview = await client.previewLoop({
      projectPath: fixture.repo.projectRoot,
      source,
    });
    const target = ["--instance", "test", "--home", fixture.home.home];
    const mixedCases: readonly (readonly string[])[] = [
      ["start", "inline goal", "--contract", fixture.contractPath, "--yes", "--json", ...target],
      ["start", "--contract", fixture.contractPath, "--model", recognizable, "--yes", "--json", ...target],
      ["start", "--contract", fixture.contractPath, "--check", 'unit=["true"]', "--yes", ...target],
      ["start", "--review", "independent", "--contract", fixture.contractPath, "--yes", ...target],
      ["start", "--policy", "local", "--contract", fixture.contractPath, "--yes", ...target],
      ["start", "--contract", fixture.contractPath, "--max-attempts", "2", "--yes", ...target],
    ];
    for (const args of mixedCases) {
      const result = await runCliProcess(fixture.home, args, fixture.repo.projectRoot);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("INVALID_ARGUMENT");
      expect(result.stderr).toContain("Use either --contract or inline goal options");
      for (const canary of canaries) {
        expect(result.stderr.includes(canary)).toBe(false);
      }
    }
    expect((await client.listLoops()).loops).toEqual([]);
    const cliPreview = await runCliProcess(
      fixture.home,
      ["start", "--contract", fixture.contractPath, "--json", ...target],
      fixture.repo.projectRoot,
    );
    expect(cliPreview.code).toBe(2);
    expect(JSON.parse(cliPreview.stdout)).toMatchObject({
      contentDigest: preview.contentDigest,
      confirmationRequired: true,
      executionStarted: false,
    });
    expect(cliPreview.stderr).toContain("CONFIRMATION_REQUIRED");
    expect((await client.listLoops()).loops).toEqual([]);

    const startKey = opaque;
    const started = await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: preview.contentDigest,
      configDigest: preview.configDigest!,
      confirm: true,
    }, { key: startKey });
    expect(await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: preview.contentDigest,
      configDigest: preview.configDigest!,
      confirm: true,
    }, { key: startKey })).toEqual(started);
    const startConflict = await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source: { kind: "yaml", content: `${commented}\n` },
      confirmedDigest: preview.contentDigest,
      configDigest: preview.configDigest!,
      confirm: true,
    }, { key: startKey }).then(() => undefined, (caught: unknown) => caught);
    expect(startConflict).toBeInstanceOf(ClientError);
    expect(startConflict).toMatchObject({ code: "CONFLICT" });
    for (const canary of canaries) {
      expect(String((startConflict as ClientError).message).includes(canary)).toBe(false);
    }

    const fifoDeadline = Date.now() + 10_000;
    while (!existsSync(join(fifoRoot, "opened"))) {
      if (Date.now() > fifoDeadline) throw new Error("Worker did not reach the FIFO tool");
      await new Promise<void>((resolve) => { setTimeout(resolve, 25); });
    }
    const active = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "active" || value.observed === "blocked",
    );
    expect(active.observed).toBe("active");
    const paused = await client.pauseLoop({
      loopId: started.loopId,
      expectedRevision: active.revision,
    }, { key: recognizable });
    expect(paused.desired).toBe("paused");
    const pausedView = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "paused" || value.observed === "blocked",
    );
    expect(pausedView.observed).toBe("paused");
    if (fifoChild.exitCode === null && fifoChild.signalCode === null) fifoChild.kill("SIGKILL");
    expect(await client.pauseLoop({
      loopId: started.loopId,
      expectedRevision: active.revision,
    }, { key: recognizable })).toEqual(paused);

    const resumeKey = `${opaque}Resume`;
    const resumed = await client.resumeLoop({
      loopId: started.loopId,
      expectedRevision: pausedView.revision,
    }, { key: resumeKey });
    expect(resumed.desired).toBe("running");
    await secondAttemptStarted.promise;
    const resumedView = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "active" || value.observed === "blocked",
    );
    expect(resumedView.observed).toBe("active");
    expect(await client.resumeLoop({
      loopId: started.loopId,
      expectedRevision: pausedView.revision,
    }, { key: resumeKey })).toEqual(resumed);
    const resumeConflict = await client.resumeLoop({
      loopId: started.loopId,
      expectedRevision: Math.max(0, pausedView.revision - 1),
    }, { key: resumeKey }).then(() => undefined, (caught: unknown) => caught);
    expect(resumeConflict).toBeInstanceOf(ClientError);
    expect(resumeConflict).toMatchObject({ code: "CONFLICT" });
    for (const canary of [...canaries, resumeKey]) {
      expect(String((resumeConflict as ClientError).message).includes(canary)).toBe(false);
    }

    const stopKey = `${recognizable}Stop`;
    const stopped = await client.stopLoop({
      loopId: started.loopId,
      expectedRevision: resumedView.revision,
      emergency: true,
    }, { key: stopKey });
    expect(await client.stopLoop({
      loopId: started.loopId,
      expectedRevision: resumedView.revision,
      emergency: true,
    }, { key: stopKey })).toEqual(stopped);
    const stoppedView = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "stopped",
    );
    const secretKeys = [...canaries, resumeKey, stopKey];
    const inspected = await client.inspectLoop({ loopId: started.loopId });
    const listed = await client.listLoops();
    const logs = await client.readLoopLogs({ loopId: started.loopId, limit: 200 });
    for (const text of [JSON.stringify(inspected), JSON.stringify(listed), JSON.stringify(logs)]) {
      for (const secret of secretKeys) {
        expect(text.includes(secret)).toBe(false);
      }
    }
    expect(JSON.stringify(inspected)).not.toContain(commented);

    const subscription: EventSubscription = await client.subscribe(0);
    const frames: Awaited<ReturnType<EventSubscription["next"]>>[] = [];
    while (frames.length < stoppedView.lastSequence) {
      frames.push(await subscription.next({ deadlineMs: 5_000 }));
    }
    subscription.close();
    expect(frames.map((frame) => frame.sequence)).toEqual(
      Array.from({ length: stoppedView.lastSequence }, (_value, index) => index + 1),
    );
    const confirmed = frames.find((frame) => frame.type === "goal.confirmed");
    expect(confirmed?.correlationId).toBe(started.loopId);
    const framed = JSON.stringify(frames);
    for (const secret of secretKeys) {
      expect(framed.includes(secret)).toBe(false);
    }

    for (const file of [fixture.home.dbPath, `${fixture.home.dbPath}-wal`]) {
      if (!existsSync(file)) continue;
      const bytes = readFileSync(file);
      for (const secret of secretKeys) {
        expect(bytes.includes(Buffer.from(secret, "utf8"))).toBe(false);
      }
    }
    await client.close().catch(() => undefined);
    await stopChild(daemonChild);
    const settled = readFileSync(fixture.home.dbPath);
    for (const secret of secretKeys) {
      expect(settled.includes(Buffer.from(secret, "utf8"))).toBe(false);
    }
  }, 45_000);
});

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  await Promise.race([
    exited,
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
        resolve();
      }, 4_000);
      timer.unref?.();
    }),
  ]);
}

function persistFiles(root: string, skipTopLevel?: readonly string[]): string[] {
  const files: string[] = [];
  if (!existsSync(root)) return files;
  const visit = (dir: string, relativeDir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const relative = relativeDir === "" ? name : `${relativeDir}/${name}`;
      if (relativeDir === "" && skipTopLevel?.includes(name)) continue;
      const full = join(dir, name);
      const stats = statSync(full);
      if (stats.isDirectory()) visit(full, relative);
      else if (stats.isFile()) files.push(full);
    }
  };
  visit(root, "");
  return files;
}

async function waitForDaemon(home: DaemonHome): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const client = await createClient({
        socketPath: home.socketPath,
        installation: home.config.installation,
        client: "test",
      });
      try {
        const status = await client.status();
        if (status.ready) return;
      } finally {
        await client.close().catch(() => undefined);
      }
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) throw new Error("Daemon did not become ready");
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
}
