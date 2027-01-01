import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ClientError, createClient, type LooperClient,
} from "@looper/client";
import { openStore } from "@looper/daemon";
import {
  controlLoopCommand, createLoopRunner, inspectLoopCommand, listLoopCommand,
  readWorkspaceFacts,
} from "@looper/daemon";
import { createGoalContract } from "@looper/core";
import { deferred } from "../support/barriers.js";
import {
  DAEMON_ENTRY, createDaemonHarness, type DaemonHarness, type DaemonHome,
} from "../support/daemon.js";
import { createGitRepoFixture, type GitRepoFixture } from "../support/repo.js";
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

function approvedReviewerResponse(request: CapturedRequest): RouteResult {
  const text = messageText(request.body);
  const match = /contractRevision=(\d+); contentDigest=([0-9a-f]{64}); baseSha=([0-9a-f]{40,64}); subjectDigest=([0-9a-f]{40,64}); inputDigest=([0-9a-f]{64})/.exec(text);
  if (match === null) return { kind: "text", text: "missing bindings", usage: { prompt: 10, completion: 5 } };
  return {
    kind: "text",
    text: JSON.stringify({
      version: 1,
      contractRevision: Number(match[1]),
      contentDigest: match[2],
      baseSha: match[3],
      subjectDigest: match[4],
      inputDigest: match[5],
      verdict: "approved",
      criteria: [{ id: "A1", passed: true, complete: true }],
      findings: [],
    }),
    usage: { prompt: 20, completion: 10 },
  };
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
const daemons: Array<{ stop(signal?: NodeJS.Signals): Promise<unknown>; dispose(): Promise<void> }> = [];
const clients: LooperClient[] = [];
const childProcesses: ChildProcess[] = [];

afterEach(async () => {
  for (const child of childProcesses.splice(0).reverse()) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  for (const client of clients.splice(0).reverse()) {
    await client.close().catch(() => undefined);
  }
  for (const daemon of daemons.splice(0).reverse()) {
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

function makeWorkerResources(home: DaemonHome, port: number, authKey = "sk-chaos-secret-123456"): void {
  const resourceDir = join(home.home, "worker", ".looper", "worker");
  mkdirSync(join(home.home, "worker", ".looper"), { recursive: true, mode: 0o700 });
  mkdirSync(resourceDir, { recursive: true, mode: 0o700 });
  const files: Array<[string, unknown]> = [
    ["resources.json", {
      version: 1,
      tools: { worker: ["read", "edit"], reviewer: ["read"] },
      limits: {
        maxOutputTokens: 256, maxPromptBytes: 16 * 1024, maxToolOutputBytes: 1024,
        toolHeadroomTokens: 32, marginTokens: 16,
      },
      retry: { maxRetries: 0, baseDelayMs: 5, maxAgentDelayMs: 100 },
      compaction: { enabled: false, reserveTokens: 100, keepRecentTokens: 50 },
      thinkingLevel: "off",
    }],
    ["auth.json", { fixture: { type: "api_key", key: authKey } }],
    ["models.json", {
      providers: {
        fixture: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          models: [{
            id: "fixture-model",
            name: "Fixture Model",
            reasoning: false,
            input: ["text"],
            contextWindow: 16000,
            maxTokens: 256,
            cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          }],
        },
      },
    }],
  ];
  for (const [name, value] of files) {
    writeFileSync(join(resourceDir, name), JSON.stringify(value, null, 2), { mode: 0o600 });
    chmodSync(join(resourceDir, name), 0o600);
  }
}

function makeContract(options: {
  readonly checkScript?: string;
  readonly maxAttempts?: number;
  readonly maxIterations?: number;
  readonly maxDurationMs?: number;
  readonly maxCostMicros?: number;
} = {}): string {
  const script = options.checkScript ??
    "process.exit(require('fs').readFileSync('value.txt','utf8').trim()==='fixed'?0:1)";
  return `goal: Fix the fixture value
acceptance:
  - id: A1
    statement: value.txt equals fixed
checks:
  - id: unit
    argv: ${JSON.stringify([process.execPath, "-e", script])}
    timeout_ms: 10000
review:
  path: independent
  required: true
policy:
  mode: goal
  delivery: local
model:
  provider: fixture
  model: fixture-model
limits:
  max_attempts: ${options.maxAttempts ?? 4}
  max_iterations: ${options.maxIterations ?? 8}
  max_tool_calls: 10
  max_duration_ms: ${options.maxDurationMs ?? 60000}
  max_cost_micros: ${options.maxCostMicros ?? 100000}
`;
}

async function makeFixture(options: {
  readonly handler: RouteHandler;
  readonly contract?: string;
  readonly dirty?: (repo: GitRepoFixture) => void;
  readonly authKey?: string;
  readonly files?: Readonly<Record<string, string>>;
}): Promise<LoopFixture> {
  const server = await createSyntheticServer(options.handler);
  const repo = createGitRepoFixture({
    initialFiles: options.files ?? { "value.txt": "broken\n", "README.md": "fixture\n" },
  });
  options.dirty?.(repo);
  const home = makeHarness().createHome();
  makeWorkerResources(home, server.port, options.authKey);
  const contractPath = join(repo.root, "contract.yaml");
  writeFileSync(contractPath, options.contract ?? makeContract());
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

interface SpawnedDaemon {
  readonly child: ChildProcess;
  readonly ready: Promise<void>;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stop(signal?: NodeJS.Signals): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function startDaemonProcess(home: DaemonHome): SpawnedDaemon {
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
          // Non-JSON line.
        }
      }
    };
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      scan();
    });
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
  const daemon: SpawnedDaemon = {
    child,
    ready,
    exited,
    async stop(signal: NodeJS.Signals = "SIGTERM") {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill(signal);
        } catch {
          // Already gone.
        }
      }
      return await exited;
    },
  };
  const tracked = {
    stop: (signal?: NodeJS.Signals) => daemon.stop(signal),
    dispose: async () => {
      await daemon.stop("SIGKILL");
    },
  };
  daemons.push(tracked);
  return daemon;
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
        if ((await client.status()).ready) return;
      } finally {
        await client.close().catch(() => undefined);
      }
    } catch {
      // Not ready.
    }
    if (Date.now() > deadline) throw new Error("Daemon did not become ready");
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

async function runCli(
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
  childProcesses.push(child);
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
  const result = await new Promise<{ code: number | null }>((resolve) => {
    child.once("exit", (code) => resolve({ code }));
    child.once("error", () => resolve({ code: null }));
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

async function waitForFile(file: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${file}`);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

async function startLoopForTest(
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

function makeFifo(prefix: string): { readonly path: string; readonly root: string; dispose(): void } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const path = join(root, "block.fifo");
  const created = spawnSync("mkfifo", [path], { encoding: "utf8" });
  if (created.status !== 0) throw new Error(`mkfifo failed: ${created.stderr}`);
  const child = spawn(process.execPath, ["-e", `
    const fs = require("fs");
    const fd = fs.openSync(${JSON.stringify(path)}, "w");
    fs.writeFileSync(${JSON.stringify(join(root, "opened"))}, String(fd));
    setInterval(() => {}, 1000);
  `], { stdio: "ignore" });
  childProcesses.push(child);
  return {
    path,
    root,
    dispose(): void {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }
    },
  };
}

function editCall(path: string, oldText: string, newText: string): RouteResult {
  return {
    kind: "toolCalls",
    calls: [{
      name: "edit",
      arguments: JSON.stringify({ path, edits: [{ oldText, newText }] }),
    }],
    usage: { prompt: 25, completion: 8 },
  };
}

describe("controls, races and recovery", () => {
  test("F09: cooperative pause during a blocked tool checkpoints partial work and resumes safely after restart", async () => {
    const fifo = makeFifo("looper-fifo-");
    let workerRequests = 0;
    const handler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) return approvedReviewerResponse(request);
      workerRequests += 1;
      if (workerRequests === 1) return editCall("value.txt", "broken\n", "partial\n");
      if (workerRequests === 2) return editCall(fifo.path, "blocked\n", "never\n");
      if (!hasToolResult(request)) return editCall("value.txt", "partial\n", "fixed\n");
      return { kind: "text", text: "Fixed after resume", usage: { prompt: 25, completion: 5 } };
    };
    const fixture = await makeFixture({ handler });
    const daemon = startDaemonProcess(fixture.home);
    await daemon.ready;
    const client = await connectClient(fixture.home);
    const started = await startLoopForTest(client, fixture);
    await waitForFile(join(fifo.root, "opened"));
    const beforePause = await client.inspectLoop({ loopId: started.loopId });
    const paused = await client.pauseLoop({
      loopId: started.loopId,
      expectedRevision: beforePause.revision,
    }, { key: "pause-replay-key" });
    expect(paused).toMatchObject({ desired: "paused", observed: "pausing" });
    const pausedInspect = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "paused" || value.observed === "blocked",
    );
    const replay = await client.pauseLoop({
      loopId: started.loopId,
      expectedRevision: beforePause.revision,
    }, { key: "pause-replay-key" });
    expect(replay).toEqual(paused);
    expect(pausedInspect.observed, JSON.stringify(pausedInspect)).toBe("paused");
    expect(pausedInspect.desired).toBe("paused");
    expect(pausedInspect.commit).toBeNull();
    expect(pausedInspect.pendingEffects).toEqual([]);
    const worktree = join(
      fixture.home.home,
      "runs",
      started.loopId,
      "worktrees",
      pausedInspect.workspace!.workspaceId,
    );
    expect(readFileSync(join(worktree, "value.txt"), "utf8")).toBe("partial\n");
    fifo.dispose();
    await client.close();
    await daemon.stop("SIGTERM");

    const restarted = startDaemonProcess(fixture.home);
    await restarted.ready;
    const afterRestart = await connectClient(fixture.home);
    const persisted = await afterRestart.inspectLoop({ loopId: started.loopId });
    expect(persisted).toMatchObject({ desired: "paused", observed: "paused" });
    const resourcesPath = join(
      fixture.home.home, "worker", ".looper", "worker", "resources.json",
    );
    const originalResources = readFileSync(resourcesPath, "utf8");
    const driftedResources = JSON.parse(originalResources) as {
      tools: { worker: string[]; reviewer: string[] };
    };
    driftedResources.tools.worker = [...driftedResources.tools.worker, "write"];
    writeFileSync(resourcesPath, JSON.stringify(driftedResources, null, 2), { mode: 0o600 });
    const driftResume = await afterRestart.resumeLoop({
      loopId: started.loopId,
      expectedRevision: persisted.revision,
    }).then(() => undefined, (error: unknown) => error);
    expect(driftResume).toBeInstanceOf(ClientError);
    expect((driftResume as ClientError).message).toContain("STALE_CONFIRMATION");
    expect(await afterRestart.inspectLoop({ loopId: started.loopId })).toMatchObject({
      desired: "paused", observed: "paused",
    });
    writeFileSync(resourcesPath, originalResources, { mode: 0o600 });
    const resumedCli = await runCli(
      fixture.home,
      ["resume", started.loopId, "--json", "--instance", "test", "--home", fixture.home.home],
      fixture.repo.projectRoot,
    );
    expect(resumedCli.code, resumedCli.stderr).toBe(0);
    expect(JSON.parse(resumedCli.stdout)).toMatchObject({
      loopId: started.loopId, desired: "running", observed: "active",
    });
    const completed = await waitForLoop(
      afterRestart,
      started.loopId,
      (value) => value.observed === "completed" || value.observed === "blocked",
      20_000,
    );
    expect(completed.observed, JSON.stringify(completed)).toBe("completed");
    expect(completed.commit).toMatchObject({ status: "committed", changed: true });
    expect(readFileSync(join(worktree, "value.txt"), "utf8")).toBe("fixed\n");
    expect(fixture.repo.readText("value.txt")).toBe("broken\n");
  }, 45_000);

  test("F09: emergency stop revokes the lease before interruption and outranks pause", async () => {
    const requestStarted = deferred<void>();
    let workerRequests = 0;
    const handler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) return approvedReviewerResponse(request);
      workerRequests += 1;
      if (workerRequests === 1) return editCall("value.txt", "broken\n", "partial\n");
      return { kind: "stall", onRequest: () => requestStarted.resolve() };
    };
    const fixture = await makeFixture({ handler });
    const daemon = startDaemonProcess(fixture.home);
    await daemon.ready;
    const client = await connectClient(fixture.home);
    const cliStart = await runCli(
      fixture.home,
      ["start", "--contract", fixture.contractPath, "--yes", "--json", "--instance", "test", "--home", fixture.home.home],
      fixture.repo.projectRoot,
    );
    expect(cliStart.code, cliStart.stderr).toBe(0);
    const started = JSON.parse(cliStart.stdout) as { loopId: string; runId: string };
    await requestStarted.promise;
    const beforePause = await client.inspectLoop({ loopId: started.loopId });
    const pause = await client.pauseLoop({
      loopId: started.loopId,
      expectedRevision: beforePause.revision,
    });
    expect(pause).toMatchObject({ desired: "paused", observed: "pausing" });
    const stopCli = await runCli(
      fixture.home,
      ["stop", started.loopId, "--emergency", "--json", "--instance", "test", "--home", fixture.home.home],
      fixture.repo.projectRoot,
    );
    expect(stopCli.code, stopCli.stderr).toBe(0);
    const stopResult = JSON.parse(stopCli.stdout) as {
      desired: string; observed: string; emergency: boolean;
    };
    expect(stopResult).toMatchObject({ desired: "stopped", emergency: true });
    expect(stopResult.observed).toBe("stopping");
    // Revocation commits before the worker interruption is dispatched.
    const store = openStore(fixture.home.home, { clock: () => new Date() });
    try {
      const attempts = store.listAttempts({ loopId: started.loopId }, 100);
      const workerAttempt = attempts.find((attempt) => attempt.role === "worker");
      expect(workerAttempt).toBeDefined();
      expect(store.getLeaseForAttempt(workerAttempt!.attemptId)?.status).toBe("revoked");
    } finally {
      store.close();
    }
    const stopped = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "stopped" || value.observed === "blocked",
      15_000,
    );
    expect(stopped.observed, JSON.stringify(stopped)).toBe("stopped");
    expect(stopped.desired).toBe("stopped");
    expect(stopped.stop).toMatchObject({ emergency: true });
    expect(stopped.commit).toBeNull();
    expect(stopped.latestEvidence).toBeNull();
    expect(stopped.pendingEffects).toContain("dispatch:" + workerAttemptId(stopped.loopId, fixture));
    const afterStop = await client.stopLoop({
      loopId: started.loopId,
      expectedRevision: stopped.revision,
      emergency: true,
    }).then(() => undefined, (error: unknown) => error);
    expect(afterStop).toBeInstanceOf(ClientError);
    expect((afterStop as ClientError).message).toContain("ALREADY_STOPPED");
    const stale = await client.pauseLoop({
      loopId: started.loopId,
      expectedRevision: Math.max(0, stopped.revision - 1),
    }).then(() => undefined, (error: unknown) => error);
    expect(stale).toBeInstanceOf(ClientError);
    expect(stale).toMatchObject({ code: "CONFLICT" });
    expect((stale as ClientError).message).toContain("REVISION_CONFLICT");
    expect(workerRequests).toBe(2);
  }, 45_000);

  test("F09: stopping during independent review never commits or reports success", async () => {
    let reviewerRequested = deferred<void>();
    let reviewerCount = 0;
    const handler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) {
        reviewerCount += 1;
        return {
          kind: "deferred",
          onRequest: () => {
            reviewerRequested.resolve();
          },
        };
      }
      if (!hasToolResult(request)) return editCall("value.txt", "broken\n", "fixed\n");
      return { kind: "text", text: "Fixed", usage: { prompt: 25, completion: 5 } };
    };
    const fixture = await makeFixture({ handler });
    const daemon = startDaemonProcess(fixture.home);
    await daemon.ready;
    const client = await connectClient(fixture.home);
    const started = await startLoopForTest(client, fixture);
    await reviewerRequested.promise;
    expect(reviewerCount).toBe(1);
    const current = await client.inspectLoop({ loopId: started.loopId });
    const stopped = await client.stopLoop({
      loopId: started.loopId,
      expectedRevision: current.revision,
      emergency: true,
    });
    expect(stopped).toMatchObject({ desired: "stopped", emergency: true });
    const final = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "stopped" || value.observed === "blocked",
      15_000,
    );
    expect(final.observed, JSON.stringify(final)).toBe("stopped");
    expect(final.commit).toBeNull();
    expect(final.latestEvidence).toMatchObject({ decision: "failed" });
    const store = openStore(fixture.home.home, { clock: () => new Date() });
    try {
      expect(store.listCommitOperations({ loopId: started.loopId })).toEqual([]);
      const workerAttempt = store.listAttempts({ loopId: started.loopId }, 100)
        .find((attempt) => attempt.role === "worker");
      expect(final.workspace).not.toBeNull();
      const worktree = store.getWorkspace(final.workspace!.workspaceId);
      expect(worktree?.status).toBe("ready");
      expect(workerAttempt).toBeDefined();
    } finally {
      store.close();
    }
    const after = await client.inspectLoop({ loopId: started.loopId });
    const pendingResume = await client.resumeLoop({
      loopId: started.loopId,
      expectedRevision: after.revision,
    }).then(() => undefined, (error: unknown) => error);
    expect(pendingResume).toBeInstanceOf(ClientError);
    expect((pendingResume as ClientError).message).toContain("RESUME_AFTER_STOP");
    expect(reviewerCount).toBe(1);
  }, 45_000);

  test("F09: pause during the post-review check race blocks commit and leaves work visible", async () => {
    const barrierDir = realpathSync.native(mkdtempSync(join(tmpdir(), "looper-check-")));
    const marker = join(barrierDir, "first");
    const entered = join(barrierDir, "entered");
    const release = join(barrierDir, "release");
    const checkScript = [
      "const fs = require('fs');",
      `const marker = ${JSON.stringify(marker)};`,
      `const entered = ${JSON.stringify(entered)};`,
      `const release = ${JSON.stringify(release)};`,
      "if (!fs.existsSync(marker)) { fs.writeFileSync(marker, '1'); process.exit(0); }",
      "fs.writeFileSync(entered, '1');",
      "const deadline = Date.now() + 15000;",
      "while (!fs.existsSync(release)) {",
      "if (Date.now() > deadline) process.exit(2);",
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);",
      "}",
      "process.exit(fs.readFileSync('value.txt', 'utf8').trim() === 'fixed' ? 0 : 1);",
    ].join(" ");
    const handler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) return approvedReviewerResponse(request);
      if (!hasToolResult(request)) return editCall("value.txt", "broken\n", "fixed\n");
      return { kind: "text", text: "Fixed", usage: { prompt: 25, completion: 5 } };
    };
    const fixture = await makeFixture({
      handler,
      contract: makeContract({ checkScript }),
    });
    const daemon = startDaemonProcess(fixture.home);
    await daemon.ready;
    const client = await connectClient(fixture.home);
    const started = await startLoopForTest(client, fixture);
    await waitForFile(entered);
    const current = await client.inspectLoop({ loopId: started.loopId });
    const pause = await client.pauseLoop({
      loopId: started.loopId,
      expectedRevision: current.revision,
    });
    expect(pause.desired).toBe("paused");
    writeFileSync(release, "1");
    const final = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "paused" || value.observed === "blocked",
      15_000,
    );
    expect(final.observed, JSON.stringify(final)).toBe("paused");
    expect(final.commit).toBeNull();
    const store = openStore(fixture.home.home, { clock: () => new Date() });
    try {
      expect(store.listCommitOperations({ loopId: started.loopId })).toEqual([]);
      const workspace = store.listWorkspaces({ loopId: started.loopId }, 10)[0]!;
      const worktree = workspace.worktreePath;
      expect(readFileSync(join(worktree, "value.txt"), "utf8")).toBe("fixed\n");
      const checkpoint = store.getActiveCheckpoint(workspace.workspaceId);
      expect(checkpoint?.kind).toBe("checkpoint");
    } finally {
      store.close();
    }
    expect(final.latestEvidence).toMatchObject({ decision: "failed" });
  }, 45_000);

  test("startup recovery fences interrupted work, blocks unsafe resume and keeps partial work", async () => {
    const entered = deferred<void>();
    let workerRequests = 0;
    const handler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) return approvedReviewerResponse(request);
      workerRequests += 1;
      if (workerRequests === 1) return editCall("value.txt", "broken\n", "partial\n");
      return { kind: "stall", onRequest: () => entered.resolve() };
    };
    const fixture = await makeFixture({ handler });
    const daemon = startDaemonProcess(fixture.home);
    await daemon.ready;
    const client = await connectClient(fixture.home);
    const started = await startLoopForTest(client, fixture);
    await entered.promise;
    const beforeKill = await client.inspectLoop({ loopId: started.loopId });
    await client.close();
    await daemon.stop("SIGKILL");
    expect(await daemon.exited).toEqual({ code: null, signal: "SIGKILL" });

    const restarted = startDaemonProcess(fixture.home);
    await restarted.ready;
    const after = await connectClient(fixture.home);
    const recovered = await after.inspectLoop({ loopId: started.loopId });
    expect(recovered).toMatchObject({ desired: "running", observed: "blocked" });
    expect(recovered.blockedReason).toContain("Interrupted work requires reconciliation");
    expect(recovered.workspace?.status).toBe("blocked");
    expect(recovered.pendingEffects.length).toBeGreaterThan(0);
    const worktree = join(
      fixture.home.home,
      "runs",
      started.loopId,
      "worktrees",
      recovered.workspace!.workspaceId,
    );
    expect(readFileSync(join(worktree, "value.txt"), "utf8")).toBe("partial\n");
    const store = openStore(fixture.home.home, { clock: () => new Date() });
    try {
      const workerAttempt = store.listAttempts({ loopId: started.loopId }, 100)
        .find((attempt) => attempt.role === "worker");
      expect(workerAttempt).toBeDefined();
      expect(store.getLeaseForAttempt(workerAttempt!.attemptId)?.status).toBe("revoked");
      const dispatch = store.listOutbox(100).find((intent) =>
        intent.key === `dispatch:${workerAttempt!.attemptId}`);
      expect(dispatch?.status).toBe("uncertain");
    } finally {
      store.close();
    }
    const resume = await after.resumeLoop({
      loopId: started.loopId,
      expectedRevision: recovered.revision,
    }).then(() => undefined, (error: unknown) => error);
    expect(resume).toBeInstanceOf(ClientError);
    expect((resume as ClientError).message).toContain("BLOCKED");
    const pause = await after.pauseLoop({
      loopId: started.loopId,
      expectedRevision: recovered.revision,
    }).then(() => undefined, (error: unknown) => error);
    expect(pause).toBeInstanceOf(ClientError);
    expect((pause as ClientError).message).toContain("BLOCKED");
    const requestsAfterRecovery = fixture.server.requests.length;
    expect(requestsAfterRecovery).toBe(2);
    const stopped = await after.stopLoop({
      loopId: started.loopId,
      expectedRevision: recovered.revision,
    });
    expect(stopped).toMatchObject({ desired: "stopped", observed: "stopping" });
    const stoppedInspect = await waitForLoop(
      after,
      started.loopId,
      (value) => value.observed === "stopped" || value.observed === "blocked",
    );
    expect(stoppedInspect.observed).toBe("stopped");
    expect(stoppedInspect.desired).toBe("stopped");
    expect(stoppedInspect.pendingEffects.length).toBeGreaterThan(0);
    expect(fixture.server.requests.length).toBe(requestsAfterRecovery);
    expect(beforeKill.observed).toBe("active");
  }, 45_000);

  test("checkpoint tampering blocks safe continuation instead of dispatching another writer", async () => {
    const fifo = makeFifo("looper-fifo-tamper-");
    let workerRequests = 0;
    const handler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) return approvedReviewerResponse(request);
      workerRequests += 1;
      if (workerRequests === 1) return editCall("value.txt", "broken\n", "partial\n");
      if (workerRequests === 2) return editCall(fifo.path, "blocked\n", "never\n");
      return { kind: "text", text: "must not be requested", usage: { prompt: 10, completion: 5 } };
    };
    const fixture = await makeFixture({ handler });
    const daemon = startDaemonProcess(fixture.home);
    await daemon.ready;
    const client = await connectClient(fixture.home);
    const started = await startLoopForTest(client, fixture);
    await waitForFile(join(fifo.root, "opened"));
    const beforePause = await client.inspectLoop({ loopId: started.loopId });
    await client.pauseLoop({ loopId: started.loopId, expectedRevision: beforePause.revision });
    const paused = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "paused" || value.observed === "blocked",
    );
    expect(paused.observed).toBe("paused");
    fifo.dispose();
    await client.close();
    await daemon.stop("SIGTERM");

    const store = openStore(fixture.home.home, { clock: () => new Date() });
    try {
      const workspace = store.listWorkspaces({ loopId: started.loopId }, 10)[0]!;
      const checkpoint = store.getActiveCheckpoint(workspace.workspaceId)!;
      const manifestPath = join(
        fixture.home.home,
        "runs",
        started.loopId,
        "checkpoints",
        "manifests",
        `${checkpoint.checkpointId}.json`,
      );
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        files: Array<{ ref?: string }>;
      };
      const ref = manifest.files.find((entry) => entry.ref !== undefined)!.ref!;
      const digest = ref.slice("sha256:".length);
      const blobPath = join(
        fixture.home.home,
        "runs",
        started.loopId,
        "checkpoints",
        "blobs",
        digest,
      );
      expect(existsSync(blobPath)).toBe(true);
      writeFileSync(blobPath, "tampered");
    } finally {
      store.close();
    }
    const restarted = startDaemonProcess(fixture.home);
    await restarted.ready;
    const after = await connectClient(fixture.home);
    const persisted = await after.inspectLoop({ loopId: started.loopId });
    expect(persisted).toMatchObject({ desired: "paused", observed: "paused" });
    const resume = await after.resumeLoop({
      loopId: started.loopId,
      expectedRevision: persisted.revision,
    });
    expect(resume.observed).toBe("active");
    const blocked = await waitForLoop(
      after,
      started.loopId,
      (value) => value.observed === "blocked" || value.observed === "completed",
      15_000,
    );
    expect(blocked.observed).toBe("blocked");
    expect(blocked.blockedReason).toContain("Checkpoint unavailable");
    expect(blocked.workspace?.status).toBe("blocked");
    expect(fixture.server.requests.length).toBe(2);
  }, 45_000);

  test("F05: a stuck worker times out, retains uncertainty, blocks and never retries automatically", async () => {
    const entered = deferred<void>();
    const handler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) return approvedReviewerResponse(request);
      return { kind: "stall", onRequest: () => entered.resolve() };
    };
    const fixture = await makeFixture({
      handler,
      contract: makeContract({ maxDurationMs: 1_500 }),
    });
    const daemon = startDaemonProcess(fixture.home);
    await daemon.ready;
    const client = await connectClient(fixture.home);
    const started = await startLoopForTest(client, fixture);
    await entered.promise;
    const blocked = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "blocked" || value.observed === "completed",
      20_000,
    );
    expect(blocked.observed).toBe("blocked");
    expect(blocked.commit).toBeNull();
    expect(blocked.workspace?.status).toBe("blocked");
    expect(blocked.pendingEffects.length).toBeGreaterThan(0);
    expect(blocked.latestEvidence).toBeNull();
    expect(fixture.server.requests).toHaveLength(1);
    const emergency = await client.stopLoop({
      loopId: started.loopId,
      expectedRevision: blocked.revision,
      emergency: true,
    });
    expect(emergency).toMatchObject({ desired: "stopped", emergency: true });
    const stopped = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "stopped" || value.observed === "blocked",
      15_000,
    );
    expect(stopped.observed).toBe("stopped");
    expect(stopped.stop).toMatchObject({ emergency: true });
    expect(fixture.server.requests).toHaveLength(1);
  }, 45_000);

  test("F06/F09: paused resume blocks on worktree-only checkpoint drift and preserves bytes", async () => {
    const fifo = makeFifo("looper-fifo-drift-");
    let workerRequests = 0;
    const handler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) return approvedReviewerResponse(request);
      workerRequests += 1;
      if (workerRequests === 1) return editCall("value.txt", "broken\n", "partial\n");
      if (workerRequests === 2) return editCall(fifo.path, "blocked\n", "never\n");
      return { kind: "text", text: "must not be requested", usage: { prompt: 10, completion: 5 } };
    };
    const fixture = await makeFixture({ handler });
    const daemon = startDaemonProcess(fixture.home);
    await daemon.ready;
    const client = await connectClient(fixture.home);
    const started = await startLoopForTest(client, fixture);
    await waitForFile(join(fifo.root, "opened"));
    const beforePause = await client.inspectLoop({ loopId: started.loopId });
    await client.pauseLoop({ loopId: started.loopId, expectedRevision: beforePause.revision });
    const paused = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "paused" || value.observed === "blocked",
    );
    expect(paused.observed).toBe("paused");
    const worktree = join(
      fixture.home.home,
      "runs",
      started.loopId,
      "worktrees",
      paused.workspace!.workspaceId,
    );
    fifo.dispose();
    await client.close();
    await daemon.stop("SIGTERM");
    writeFileSync(join(worktree, "value.txt"), "drifted\n");
    writeFileSync(join(worktree, "untracked-drift.txt"), "untracked\n");

    const restarted = startDaemonProcess(fixture.home);
    await restarted.ready;
    const after = await connectClient(fixture.home);
    const persisted = await after.inspectLoop({ loopId: started.loopId });
    expect(persisted).toMatchObject({ desired: "paused", observed: "paused" });
    const resume = await after.resumeLoop({
      loopId: started.loopId,
      expectedRevision: persisted.revision,
    });
    expect(resume.observed).toBe("active");
    const blocked = await waitForLoop(
      after,
      started.loopId,
      (value) => value.observed === "blocked" || value.observed === "completed",
      15_000,
    );
    expect(blocked.observed).toBe("blocked");
    expect(blocked.blockedReason).toContain("Checkpoint mismatch");
    expect(blocked.workspace?.status).toBe("blocked");
    expect(blocked.commit).toBeNull();
    expect(fixture.server.requests).toHaveLength(2);
    expect(readFileSync(join(worktree, "value.txt"), "utf8")).toBe("drifted\n");
    expect(readFileSync(join(worktree, "untracked-drift.txt"), "utf8")).toBe("untracked\n");
  }, 45_000);

  test("F09/page: recovery reaches loop 501 and loop-scoped inspection sees pending effects", async () => {
    const fixture = await makeFixture({ handler: () => ({ kind: "stall" }) });
    const facts = await readWorkspaceFacts(fixture.repo.projectRoot);
    const contract = createGoalContract({
      goal: "Paged recovery fixture",
      acceptance: [{ id: "A1", statement: "Fixture passes" }],
      checks: [{ id: "unit", argv: ["true"], timeoutMs: 1_000 }],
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
    const store = openStore(fixture.home.home, { clock: () => new Date(0) });
    try {
      for (let index = 0; index < 500; index += 1) {
        store.applyOnce("loop", `start-b${index}`, { index }, (ctx) => ctx.startGoal({
          loopId: `b${index}`,
          runId: `run-b${index}`,
          taskId: `task-b${index}`,
          actor: "user",
          contract,
          confirmedDigest: contract.contentDigest,
        }));
      }
      store.applyOnce("loop", "start-z501", {}, (ctx) => ctx.startGoal({
        loopId: "z501",
        runId: "run-z501",
        taskId: "task-z501",
        actor: "user",
        contract,
        confirmedDigest: contract.contentDigest,
      }));
      const before = inspectLoopCommand(store, { loopId: "z501" }, fixture.home.home);
      expect(before.observed).toBe("active");
      expect(before.pendingEffects).toContain("z501.r1.admission.activate");
      expect(before.pendingEffectsTruncated).toBe(false);
      const listed = listLoopCommand(store, { limit: 10 }, fixture.home.home);
      expect(listed.loops[0]?.loopId).toBe("z501");
      expect(listed.truncated).toBe(true);
      const runner = createLoopRunner({ home: fixture.home.home, store });
      await runner.recover();
      expect(store.getLoop("z501")?.observed).toBe("blocked");
      expect(store.listLoops(500).every((loop) => loop.observed === "blocked")).toBe(true);
      const after = inspectLoopCommand(store, { loopId: "z501" }, fixture.home.home);
      expect(after.pendingEffects).toEqual([]);

      store.applyOnce("loop", "start-overflow", {}, (ctx) => ctx.startGoal({
        loopId: "z502",
        runId: "run-z502",
        taskId: "task-z502",
        actor: "user",
        contract,
        confirmedDigest: contract.contentDigest,
      }));
      for (let batch = 0; batch < 2; batch += 1) {
        store.applyOnce("effects", `overflow-${batch}`, { batch }, (ctx) => {
          for (let index = 0; index < 35; index += 1) {
            const number = batch * 35 + index;
            ctx.enqueue({
              key: `z502.extra.${number}`,
              kind: "test.effect",
              payload: { loopId: "z502", number },
            });
          }
          return true;
        });
      }
      const overflow = inspectLoopCommand(store, { loopId: "z502" }, fixture.home.home);
      expect(overflow.pendingEffects).toHaveLength(64);
      expect(overflow.pendingEffectsTruncated).toBe(true);
      await runner.close();
    } finally {
      store.close();
    }
  }, 45_000);

  test("F09: rejected admission reserves before any new worktree side effect", async () => {
    const fixture = await makeFixture({ handler: () => ({ kind: "stall" }) });
    const facts = await readWorkspaceFacts(fixture.repo.projectRoot);
    const makeTestContract = (goal: string) => createGoalContract({
      goal,
      acceptance: [{ id: "A1", statement: "Fixture passes" }],
      checks: [{ id: "unit", argv: ["true"], timeoutMs: 1_000 }],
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
    const contractA = makeTestContract("Reservation order A");
    const contractB = makeTestContract("Reservation order B");
    const store = openStore(fixture.home.home, { clock: () => new Date(0) });
    try {
      store.applyOnce("loop", "start-a", {}, (ctx) => ctx.startGoal({
        loopId: "loop-a",
        runId: "run-a",
        taskId: "task-a",
        actor: "user",
        contract: contractA,
        confirmedDigest: contractA.contentDigest,
        caps: {
          global: { maxIterations: 1, maxToolCalls: 1, maxDurationMs: 1000, maxCostMicros: 100 },
        },
      }));
      const reserved = store.applyOnce("admission", "reserve-a", {}, (ctx) =>
        ctx.reserveAttempt({
          loopId: "loop-a",
          expectedRevision: 1,
          expectedEpoch: 0,
          role: "worker",
          attemptId: "attempt-a",
          leaseId: "lease-a",
          reservationId: "res-a",
          requested: { iterations: 1, toolCalls: 1, durationMs: 1000, costMicros: 100 },
          pricing: { kind: "priced" },
        })).result;
      expect(reserved.accepted).toBe(true);
      const settled = store.applyOnce("usage", "settle-a", {}, (ctx) => ctx.settleUsage({
        loopId: "loop-a",
        attemptId: "attempt-a",
        providerAttemptId: "provider-a",
        epoch: 1,
        usage: { iterations: 1, toolCalls: 1, durationMs: 100, costMicros: 10 },
        certainty: "exact",
        final: true,
        decision: "release",
      })).result;
      expect(settled.accepted).toBe(true);
      store.applyOnce("loop", "start-b", {}, (ctx) => ctx.startGoal({
        loopId: "loop-b",
        runId: "run-b",
        taskId: "task-b",
        actor: "user",
        contract: contractB,
        confirmedDigest: contractB.contentDigest,
      }));
      const runner = createLoopRunner({ home: fixture.home.home, store });
      runner.kick("loop-b");
      await runner.waitForIdle("loop-b");
      const loopB = store.getLoop("loop-b");
      expect(loopB?.observed).toBe("blocked");
      expect(store.listWorkspaces({ loopId: "loop-b" })).toEqual([]);
      expect(existsSync(join(fixture.home.home, "runs", "loop-b"))).toBe(false);
      await runner.close();
    } finally {
      store.close();
    }
  }, 30_000);

  test("F09/page: stop keeps all 65 unresolved effects uncertain and reports truncation across recovery", async () => {
    const fixture = await makeFixture({ handler: () => ({ kind: "stall" }) });
    const facts = await readWorkspaceFacts(fixture.repo.projectRoot);
    const contract = createGoalContract({
      goal: "Paged stop fixture",
      acceptance: [{ id: "A1", statement: "Fixture passes" }],
      checks: [{ id: "unit", argv: ["true"], timeoutMs: 1_000 }],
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
    const store = openStore(fixture.home.home, { clock: () => new Date(0) });
    try {
      const startDirect = (loopId: string): void => {
        store.applyOnce("loop", `start-${loopId}`, {}, (ctx) => ctx.startGoal({
          loopId,
          runId: `run-${loopId}`,
          taskId: `task-${loopId}`,
          actor: "user",
          contract,
          confirmedDigest: contract.contentDigest,
        }));
      };
      const enqueueUnknown = (loopId: string, prefix: string, count: number): void => {
        for (let batch = 0; batch * 32 < count; batch += 1) {
          const size = Math.min(32, count - batch * 32);
          store.applyOnce("effects", `${prefix}-batch-${batch}`, { loopId, batch, size }, (ctx) => {
            for (let index = 0; index < size; index += 1) {
              const number = batch * 32 + index;
              ctx.enqueue({
                kind: "attempt.dispatch",
                key: `${prefix}-${number}`,
                payload: { loopId },
              });
            }
            return true;
          });
        }
      };

      startDirect("effectloop");
      enqueueUnknown("effectloop", "unknown", 65);
      const stopResult = controlLoopCommand(store, {
        method: "stop",
        loopId: "effectloop",
        expectedRevision: 1,
        emergency: false,
      }, "stop-effectloop");
      expect(stopResult).toMatchObject({ desired: "stopped", observed: "stopping" });
      const runner = createLoopRunner({ home: fixture.home.home, store });
      runner.notifyControl("effectloop");
      await runner.waitForIdle("effectloop");
      expect(store.getLoop("effectloop")?.observed).toBe("stopped");
      expect(store.listOutboxForLoop("effectloop").intents.filter((intent) =>
        intent.kind === "attempt.dispatch" && intent.status === "uncertain")).toHaveLength(65);
      const stoppedView = inspectLoopCommand(store, { loopId: "effectloop" }, fixture.home.home);
      expect(stoppedView.pendingEffects).toHaveLength(64);
      expect(stoppedView.pendingEffectsTruncated).toBe(true);
      await runner.close();

      // A crash while stopping reconciles the same way through recovery.
      startDirect("recoverloop");
      enqueueUnknown("recoverloop", "recover-unknown", 65);
      controlLoopCommand(store, {
        method: "stop",
        loopId: "recoverloop",
        expectedRevision: 1,
        emergency: false,
      }, "stop-recoverloop");
      const recovered = createLoopRunner({ home: fixture.home.home, store });
      await recovered.recover();
      expect(store.getLoop("recoverloop")?.observed).toBe("stopped");
      expect(store.listOutboxForLoop("recoverloop").intents.filter((intent) =>
        intent.kind === "attempt.dispatch" && intent.status === "uncertain")).toHaveLength(65);
      const recoveredView = inspectLoopCommand(store, { loopId: "recoverloop" }, fixture.home.home);
      expect(recoveredView.pendingEffects).toHaveLength(64);
      expect(recoveredView.pendingEffectsTruncated).toBe(true);
      expect(store.listOutboxForLoop("effectloop").intents.filter((intent) =>
        intent.kind === "attempt.dispatch" && intent.status === "uncertain")).toHaveLength(65);

      // Paused recovery must not reconcile non-control unknown effects either.
      startDirect("pausedloop");
      controlLoopCommand(store, {
        method: "pause",
        loopId: "pausedloop",
        expectedRevision: 1,
      }, "pause-pausedloop");
      store.applyOnce("loop", "drain-pausedloop", {}, (ctx) => ctx.transitionLoop({
        loopId: "pausedloop",
        event: { type: "run.drained", expectedRevision: 2 },
      }));
      for (let batch = 0; batch < 2; batch += 1) {
        store.applyOnce("effects", `paused-effects-${batch}`, { batch }, (ctx) => {
          const size = batch === 0 ? 32 : 33;
          for (let index = 0; index < size; index += 1) {
            const number = batch * 32 + index;
            ctx.enqueue({
              kind: "test.effect",
              key: `paused-fx-${number}`,
              payload: { loopId: "pausedloop" },
            });
          }
          return true;
        });
      }
      await recovered.recover();
      expect(store.getLoop("pausedloop")?.observed).toBe("blocked");
      expect(store.listOutboxForLoop("pausedloop").intents.filter((intent) =>
        intent.kind === "test.effect" && intent.status === "uncertain")).toHaveLength(65);
      const pausedView = inspectLoopCommand(store, { loopId: "pausedloop" }, fixture.home.home);
      expect(pausedView.pendingEffects).toHaveLength(64);
      expect(pausedView.pendingEffectsTruncated).toBe(true);
      await recovered.close();
    } finally {
      store.close();
    }
  }, 45_000);

  test("F09: resume receipts replay/conflict before config preflight while new resumes remain binding-gated", async () => {
    const fifo = makeFifo("looper-fifo-resume-receipt-");
    const resumedRequest = deferred<void>();
    let workerRequests = 0;
    const handler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) return approvedReviewerResponse(request);
      workerRequests += 1;
      if (workerRequests === 1) return editCall("value.txt", "broken\n", "partial\n");
      if (workerRequests === 2) return editCall(fifo.path, "blocked\n", "never\n");
      if (workerRequests === 3) {
        return {
          kind: "deferred",
          onRequest: () => {
            resumedRequest.resolve();
          },
        };
      }
      return { kind: "text", text: "must not be requested", usage: { prompt: 10, completion: 5 } };
    };
    const fixture = await makeFixture({ handler });
    const daemon = startDaemonProcess(fixture.home);
    await daemon.ready;
    const client = await connectClient(fixture.home);
    const started = await startLoopForTest(client, fixture);
    await waitForFile(join(fifo.root, "opened"));
    const beforePause = await client.inspectLoop({ loopId: started.loopId });
    await client.pauseLoop({
      loopId: started.loopId,
      expectedRevision: beforePause.revision,
    });
    const paused = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "paused" || value.observed === "blocked",
    );
    expect(paused.observed).toBe("paused");
    fifo.dispose();

    const resumed = await client.resumeLoop({
      loopId: started.loopId,
      expectedRevision: paused.revision,
    }, { key: "resume-receipt-key" });
    expect(resumed).toMatchObject({ desired: "running", observed: "active" });
    await resumedRequest.promise;
    const resourcesPath = join(
      fixture.home.home, "worker", ".looper", "worker", "resources.json",
    );
    const originalResources = readFileSync(resourcesPath, "utf8");
    const drifted = JSON.parse(originalResources) as {
      limits: { marginTokens: number };
    };
    drifted.limits.marginTokens = 19;
    writeFileSync(resourcesPath, JSON.stringify(drifted, null, 2), { mode: 0o600 });

    const replay = await client.resumeLoop({
      loopId: started.loopId,
      expectedRevision: paused.revision,
    }, { key: "resume-receipt-key" });
    expect(replay).toEqual(resumed);
    const conflict = await client.resumeLoop({
      loopId: started.loopId,
      expectedRevision: Math.max(0, paused.revision - 1),
    }, { key: "resume-receipt-key" }).then(() => undefined, (caught: unknown) => caught);
    expect(conflict).toBeInstanceOf(ClientError);
    expect(conflict).toMatchObject({ code: "CONFLICT" });
    expect((conflict as ClientError).message).toContain("Mutation key");
    const current = await client.inspectLoop({ loopId: started.loopId });
    expect(current).toMatchObject({ desired: "running", observed: "active" });
    const fresh = await client.resumeLoop({
      loopId: started.loopId,
      expectedRevision: current.revision,
    }, { key: "fresh-resume-after-drift" }).then(() => undefined, (caught: unknown) => caught);
    expect(fresh).toBeInstanceOf(ClientError);
    expect((fresh as ClientError).message).toContain("STALE_CONFIRMATION");
    expect(await client.inspectLoop({ loopId: started.loopId })).toMatchObject({
      desired: "running",
      observed: "active",
    });
    expect(workerRequests).toBe(3);
    writeFileSync(resourcesPath, originalResources, { mode: 0o600 });
    await client.close();
    await daemon.stop("SIGTERM");
  }, 45_000);

  test("F09: a new resume for a loop without a stored config binding is rejected before mutation", async () => {
    const fixture = await makeFixture({ handler: () => ({ kind: "stall" }) });
    const facts = await readWorkspaceFacts(fixture.repo.projectRoot);
    const contract = createGoalContract({
      goal: "Missing binding resume fixture",
      acceptance: [{ id: "A1", statement: "Fixture passes" }],
      checks: [{ id: "unit", argv: ["true"], timeoutMs: 1_000 }],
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
    const store = openStore(fixture.home.home, { clock: () => new Date(0) });
    let pausedRevision: number;
    try {
      store.applyOnce("loop", "start-legacy-paused", {}, (ctx) => ctx.startGoal({
        loopId: "legacy-paused",
        runId: "legacy-paused-run",
        taskId: "legacy-paused-task",
        actor: "user",
        contract,
        confirmedDigest: contract.contentDigest,
      }));
      controlLoopCommand(store, {
        method: "pause",
        loopId: "legacy-paused",
        expectedRevision: 1,
      }, "legacy-pause");
      const drained = store.applyOnce("loop", "drain-legacy-paused", {}, (ctx) =>
        ctx.transitionLoop({
          loopId: "legacy-paused",
          event: { type: "run.drained", expectedRevision: 2 },
        }));
      expect(drained.result.accepted).toBe(true);
      if (!drained.result.accepted) throw new Error("drain failed");
      pausedRevision = drained.result.loop.revision;
    } finally {
      store.close();
    }
    const daemon = startDaemonProcess(fixture.home);
    await daemon.ready;
    const client = await connectClient(fixture.home);
    const persisted = await client.inspectLoop({ loopId: "legacy-paused" });
    expect(persisted).toMatchObject({ desired: "paused", observed: "paused" });
    expect(persisted.revision).toBe(pausedRevision);
    const resume = await client.resumeLoop({
      loopId: "legacy-paused",
      expectedRevision: persisted.revision,
    }, { key: "legacy-missing-binding-resume" }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(resume).toBeInstanceOf(ClientError);
    expect((resume as ClientError).message).toContain("STALE_CONFIRMATION");
    expect(await client.inspectLoop({ loopId: "legacy-paused" })).toMatchObject({
      desired: "paused",
      observed: "paused",
      revision: persisted.revision,
    });
    await client.close();
    await daemon.stop("SIGTERM");
  }, 30_000);

  test("F09/R2: secret-bearing control keys never persist and legacy control receipts replay exactly", async () => {
    const fixture = await makeFixture({ handler: () => ({ kind: "stall" }) });
    const facts = await readWorkspaceFacts(fixture.repo.projectRoot);
    const contract = createGoalContract({
      goal: "R2 secret receipt controls",
      acceptance: [{ id: "A1", statement: "Fixture passes" }],
      checks: [{ id: "unit", argv: ["true"], timeoutMs: 1_000 }],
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
    const opaqueKey = "OpaqueChaosStartKey123456";
    const recognizableKey = "sk-chaosPauseCanary1234567890";
    const resumeKey = "OpaqueChaosResumeKey123456";
    const stopKey = "sk-chaosStopCanary1234567890";
    const secretKeys = [opaqueKey, recognizableKey, resumeKey, stopKey];
    const store = openStore(fixture.home.home, { clock: () => new Date(0) });
    try {
      store.applyOnce("loop", "seed-r2-loop", {}, (ctx) => ctx.startGoal({
        loopId: "r2-loop",
        runId: "r2-run",
        taskId: "r2-task",
        actor: "user",
        contract,
        confirmedDigest: contract.contentDigest,
        key: opaqueKey,
      }));
      const paused = controlLoopCommand(store, {
        method: "pause",
        loopId: "r2-loop",
        expectedRevision: 1,
      }, recognizableKey);
      expect(paused).toMatchObject({ desired: "paused", revision: 2 });
      const drained = store.applyOnce("loop", "drain-r2-loop", {}, (ctx) =>
        ctx.transitionLoop({
          loopId: "r2-loop",
          event: { type: "run.drained", expectedRevision: 2 },
        }));
      if (!drained.result.accepted) throw new Error("drain failed");
      const pausedRevision = drained.result.loop.revision;
      expect(controlLoopCommand(store, {
        method: "pause",
        loopId: "r2-loop",
        expectedRevision: 1,
      }, recognizableKey)).toEqual(paused);
      let conflictError: unknown;
      try {
        controlLoopCommand(store, {
          method: "pause",
          loopId: "r2-loop",
          expectedRevision: 2,
        }, recognizableKey);
      } catch (caught) {
        conflictError = caught;
      }
      expect(conflictError).toMatchObject({ code: "CONFLICT" });
      for (const secret of secretKeys) {
        expect(String((conflictError as Error).message).includes(secret)).toBe(false);
      }
      const resumed = controlLoopCommand(store, {
        method: "resume",
        loopId: "r2-loop",
        expectedRevision: pausedRevision,
      }, resumeKey);
      expect(resumed).toMatchObject({ desired: "running" });
      expect(controlLoopCommand(store, {
        method: "resume",
        loopId: "r2-loop",
        expectedRevision: pausedRevision,
      }, resumeKey)).toEqual(resumed);
      const currentRevision = store.getLoop("r2-loop")!.revision;
      const stopped = controlLoopCommand(store, {
        method: "stop",
        loopId: "r2-loop",
        expectedRevision: currentRevision,
        emergency: true,
      }, stopKey);
      expect(stopped).toMatchObject({ desired: "stopped", emergency: true });
      expect(controlLoopCommand(store, {
        method: "stop",
        loopId: "r2-loop",
        expectedRevision: currentRevision,
        emergency: true,
      }, stopKey)).toEqual(stopped);
      for (const file of [fixture.home.dbPath, `${fixture.home.dbPath}-wal`]) {
        if (!existsSync(file)) continue;
        const bytes = readFileSync(file);
        for (const secret of secretKeys) {
          expect(bytes.includes(Buffer.from(secret, "utf8"))).toBe(false);
        }
      }
    } finally {
      store.close();
    }

    // A receipt written by the previous version (raw key, raw payload)
    // replays its original result without running the transition again.
    const legacyKey = "LegacyChaosOpaqueKey123456";
    const canonical = JSON.stringify({
      method: "loop.pause",
      params: { expectedRevision: 1, loopId: "r2-loop" },
    });
    const payloadHash = createHash("sha256").update(canonical, "utf8").digest("hex");
    const legacyResult = {
      loopId: "r2-loop",
      revision: 2,
      desired: "pausing",
      observed: "pausing",
    };
    const fixtureDb = new DatabaseSync(fixture.home.dbPath);
    try {
      fixtureDb.prepare(`
        INSERT INTO receipts (
          scope, key, payload_hash, payload_json, result_json, revision, last_sequence, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        "loop.mutation",
        legacyKey,
        payloadHash,
        canonical,
        JSON.stringify(legacyResult),
        2,
        0,
        "2026-01-01T00:00:00.000Z",
      );
    } finally {
      fixtureDb.close();
    }
    const reopened = openStore(fixture.home.home, { clock: () => new Date(0) });
    try {
      const beforeRevision = reopened.getLoop("r2-loop")!.revision;
      expect(controlLoopCommand(reopened, {
        method: "pause",
        loopId: "r2-loop",
        expectedRevision: 1,
      }, legacyKey)).toEqual(legacyResult);
      expect(reopened.getLoop("r2-loop")!.revision).toBe(beforeRevision);
      expect(() => controlLoopCommand(reopened, {
        method: "pause",
        loopId: "r2-loop",
        expectedRevision: 2,
      }, legacyKey)).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    } finally {
      reopened.close();
    }
    const verify = new DatabaseSync(fixture.home.dbPath);
    try {
      const rows = verify.prepare(
        "SELECT key, payload_json FROM receipts WHERE scope = ?",
      ).all("loop.mutation") as Array<Record<string, unknown>>;
      const legacyRow = rows.find((row) => String(row.key) === legacyKey);
      expect(legacyRow).toBeDefined();
      const currentRows = rows.filter((row) => String(row.key) !== legacyKey);
      expect(currentRows.length).toBeGreaterThan(0);
      for (const row of currentRows) {
        for (const secret of secretKeys) {
          expect(JSON.stringify(row).includes(secret)).toBe(false);
        }
      }
    } finally {
      verify.close();
    }
  }, 30_000);

  test("R4: ignored-only check input cannot complete a loop and opaque check output never persists", async () => {
    const opaque = "opaqueChaosCanary918273645";
    let emitted = false;
    const handler: RouteHandler = (request) => {
      if (isReviewerRequest(request)) return approvedReviewerResponse(request);
      if (!hasToolResult(request)) {
        if (!emitted) {
          emitted = true;
          return {
            kind: "toolCalls",
            calls: [
              {
                name: "write",
                arguments: JSON.stringify({ path: "ignored-input.txt", content: "fixed\n" }),
              },
              {
                name: "edit",
                arguments: JSON.stringify({
                  path: "value.txt",
                  edits: [{ oldText: "broken\n", newText: "fixed\n" }],
                }),
              },
            ],
            usage: { prompt: 25, completion: 8 },
          };
        }
        return { kind: "text", text: "Already fixed", usage: { prompt: 25, completion: 5 } };
      }
      return { kind: "text", text: "Fixed", usage: { prompt: 25, completion: 5 } };
    };
    const fixture = await makeFixture({
      handler,
      authKey: opaque,
      files: {
        "value.txt": "broken\n",
        "README.md": "fixture\n",
        ".gitignore": "ignored-input.txt\n",
      },
    });
    // The write tool is an allowed M1 worker tool; enable it for this
    // fixture before any preview binds the worker configuration.
    const resourcesPath = join(
      fixture.home.home, "worker", ".looper", "worker", "resources.json",
    );
    const resources = JSON.parse(readFileSync(resourcesPath, "utf8")) as {
      tools: { worker: string[]; reviewer: string[] };
    };
    resources.tools.worker = ["read", "edit", "write"];
    writeFileSync(resourcesPath, JSON.stringify(resources, null, 2), { mode: 0o600 });
    chmodSync(resourcesPath, 0o600);
    const secretFile = join(fixture.repo.root, "check-secret.txt");
    writeFileSync(secretFile, `${opaque}\n`);
    const checkScript = [
      "const fs = require('fs');",
      `const leakedValue = fs.readFileSync(${JSON.stringify(secretFile)}, 'utf8');`,
      "process.stdout.write(leakedValue);",
      "process.stderr.write(leakedValue);",
      "let ok = false;",
      "try { ok = fs.readFileSync('value.txt', 'utf8').trim() === 'fixed' && fs.readFileSync('ignored-input.txt', 'utf8').trim() === 'fixed'; } catch { ok = false; }",
      "process.exit(ok ? 0 : 1);",
    ].join(" ");
    const contractPath = join(fixture.repo.root, "contract-r4.yaml");
    writeFileSync(contractPath, makeContract({ checkScript }));
    const primaryBefore = fixture.repo.snapshotSource();
    const daemon = startDaemonProcess(fixture.home);
    await daemon.ready;
    const client = await connectClient(fixture.home);
    const source = { kind: "yaml" as const, content: readFileSync(contractPath, "utf8") };
    const preview = await client.previewLoop({
      projectPath: fixture.repo.projectRoot,
      source,
    });
    const started = await client.startLoop({
      projectPath: fixture.repo.projectRoot,
      source,
      confirmedDigest: preview.contentDigest,
      configDigest: preview.configDigest!,
      confirm: true,
    });
    const final = await waitForLoop(
      client,
      started.loopId,
      (value) => value.observed === "blocked" || value.observed === "completed",
      45_000,
    );
    expect(final.observed, JSON.stringify(final)).toBe("blocked");
    expect(final.commit).toBeNull();
    expect(fixture.server.requests.some(isReviewerRequest)).toBe(false);
    await client.close().catch(() => undefined);
    await daemon.stop("SIGTERM");
    const store = openStore(fixture.home.home, { clock: () => new Date() });
    let workspacePath = "";
    let branchRef = "";
    let baseSha = "";
    try {
      const evidence = store.listEvidence({ loopId: started.loopId });
      expect(evidence.length).toBeGreaterThan(0);
      for (const record of evidence) {
        expect(record.decision).toBe("failed");
        expect(JSON.stringify(record)).not.toContain(opaque);
        for (const item of record.checks) {
          expect(item.stdout ?? "").not.toContain(opaque);
          expect(item.stderr ?? "").not.toContain(opaque);
          expect(item.stdout ?? "").toContain("[REDACTED]");
          expect(item.stderr ?? "").toContain("[REDACTED]");
        }
      }
      const workspace = store.listWorkspaces({ loopId: started.loopId }, 10)[0]!;
      workspacePath = workspace.worktreePath;
      branchRef = workspace.branchRef;
      baseSha = workspace.baseSha;
    } finally {
      store.close();
    }
    for (const file of [fixture.home.dbPath, `${fixture.home.dbPath}-wal`]) {
      if (!existsSync(file)) continue;
      expect(readFileSync(file).includes(Buffer.from(opaque, "utf8"))).toBe(false);
    }
    // Candidate and ignored worker data stay visible in the worktree; no
    // daemon commit was created and HEAD never moved from the base.
    expect(readFileSync(join(workspacePath, "value.txt"), "utf8")).toBe("fixed\n");
    expect(readFileSync(join(workspacePath, "ignored-input.txt"), "utf8")).toBe("fixed\n");
    expect(fixture.repo.git(["rev-parse", branchRef]).stdout.trim()).toBe(baseSha);
    expect(fixture.repo.snapshotSource()).toEqual(primaryBefore);
  }, 60_000);
});

function workerAttemptId(loopId: string, fixture: LoopFixture): string {
  const store = openStore(fixture.home.home, { clock: () => new Date() });
  try {
    const attempts = store.listAttempts({ loopId }, 100);
    return attempts.find((attempt) => attempt.role === "worker")!.attemptId;
  } finally {
    store.close();
  }
}
