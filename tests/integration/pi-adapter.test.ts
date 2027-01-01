import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Socket, type AddressInfo } from "node:net";
import {
  createPiAdapter, loadWorkerResources, workerExecutionBindingFor,
  type LoadedWorkerResources, type WorkerReadOnlyToolName, type WorkerResourceConfig,
  type WorkerThinkingLevel, type WorkerToolName,
} from "@looper/worker";
import {
  validateWorkerAssignment,
  type WorkerAssignment, type WorkerExecutionBinding, type WorkerHandoffInput,
  type WorkerObservation, type WorkerUsageReport,
} from "@looper/protocol";
import { forkWorker, type ForkedWorker } from "@looper/daemon";
import { afterEach, describe, expect, test } from "vitest";

const AUTH_SECRET = "sk-fixturecanary1234567890abcdef";
const CONTENT_CANARY = "ghp_1234567890abcdefghijklmnop";
const REASONING_CANARY = "PRIVATE_REASONING_CANARY_7f3a";
const HISTORY_MARKER = "UNRELATED_HISTORY_MARKER_9b2c";

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Record<string, unknown>;
  readonly rawBody: string;
}

type RouteResult =
  | { readonly kind: "text"; readonly text: string; readonly usage?: { prompt: number; completion: number }; readonly reasoning?: string }
  | { readonly kind: "toolCalls"; readonly calls: readonly { readonly name: string; readonly arguments: string }[]; readonly usage?: { prompt: number; completion: number } }
  | { readonly kind: "error"; readonly status: number; readonly message: string; readonly headers?: Record<string, string> }
  | { readonly kind: "stall"; readonly onRequest?: () => void };

type RouteHandler = (
  request: CapturedRequest,
  index: number,
) => RouteResult | Promise<RouteResult>;

interface OpenAiFixtureServer {
  readonly server: Server;
  readonly requests: CapturedRequest[];
  close(): Promise<void>;
}

async function createOpenAiServer(handler: RouteHandler): Promise<OpenAiFixtureServer> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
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
      const captured: CapturedRequest = {
        method: req.method ?? "POST",
        url: req.url ?? "",
        headers: req.headers,
        body,
        rawBody,
      };
      const index = requests.length;
      requests.push(captured);
      void Promise.resolve(handler(captured, index)).then((result) => {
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
          res.writeHead(result.status, {
            "content-type": "application/json",
            ...(result.headers ?? {}),
          });
          res.end(JSON.stringify({ error: { message: result.message, type: "fixture_error" } }));
          return;
        }
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        const model = "fixture-model";
        const base = { id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1, model };
        const usage = result.usage === undefined
          ? undefined
          : {
            prompt_tokens: result.usage.prompt,
            completion_tokens: result.usage.completion,
            total_tokens: result.usage.prompt + result.usage.completion,
          };
        if (result.kind === "text") {
          const first: Record<string, unknown> = {
            ...base,
            choices: [{
              index: 0,
              delta: {
                role: "assistant",
                content: result.text,
                ...(result.reasoning === undefined
                  ? {}
                  : { reasoning_content: result.reasoning }),
              },
              finish_reason: null,
            }],
          };
          const last: Record<string, unknown> = {
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            ...(usage === undefined ? {} : { usage }),
          };
          res.write(`data: ${JSON.stringify(first)}\n\n`);
          res.write(`data: ${JSON.stringify(last)}\n\n`);
        } else {
          const calls = result.calls.map((call, callIndex) => ({
            index: callIndex,
            id: `call_${callIndex + 1}`,
            type: "function",
            function: { name: call.name, arguments: call.arguments },
          }));
          const first: Record<string, unknown> = {
            ...base,
            choices: [{
              index: 0,
              delta: { role: "assistant", tool_calls: calls },
              finish_reason: null,
            }],
          };
          const last: Record<string, unknown> = {
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            ...(usage === undefined ? {} : { usage }),
          };
          res.write(`data: ${JSON.stringify(first)}\n\n`);
          res.write(`data: ${JSON.stringify(last)}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
      }).catch(() => {
        if (!res.writableEnded) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "fixture handler failed" } }));
        }
      });
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return {
    server,
    requests,
    async close(): Promise<void> {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

interface ResourceOverrides {
  readonly tools?: {
    readonly worker?: readonly WorkerToolName[];
    readonly reviewer?: readonly WorkerReadOnlyToolName[];
  };
  readonly limits?: Partial<WorkerResourceConfig["limits"]>;
  readonly retry?: Partial<WorkerResourceConfig["retry"]>;
  readonly compaction?: Partial<WorkerResourceConfig["compaction"]>;
  readonly thinkingLevel?: WorkerThinkingLevel;
}

interface FixtureOptions {
  readonly handler: RouteHandler;
  readonly resources?: ResourceOverrides;
  readonly modelCost?: { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
  readonly modelReasoning?: boolean;
  readonly modelContextWindow?: number;
  readonly modelMaxTokens?: number;
  readonly modelId?: string;
  readonly providerId?: string;
  readonly auth?: Record<string, unknown>;
}

interface AdapterFixture {
  readonly root: string;
  readonly home: string;
  readonly worktree: string;
  readonly resourceDir: string;
  readonly server: OpenAiFixtureServer;
  readonly resources: LoadedWorkerResources;
  readonly providerId: string;
  readonly modelId: string;
  readonly binding: WorkerExecutionBinding;
  readonly requests: readonly CapturedRequest[];
  dispose(): Promise<void>;
}

const fixtures: AdapterFixture[] = [];
const handles: ForkedWorker[] = [];

afterEach(async () => {
  for (const handle of handles.splice(0).reverse()) {
    try {
      handle.abort("emergency_stop");
    } catch {
      // Teardown continues.
    }
  }
  for (const fixture of fixtures.splice(0).reverse()) {
    await fixture.dispose();
  }
});

function mergeResourceConfig(
  overrides: FixtureOptions["resources"] = {},
): WorkerResourceConfig {
  const base: WorkerResourceConfig = {
    version: 1,
    tools: { worker: ["read", "ls"], reviewer: ["read", "grep", "find", "ls"] },
    limits: {
      maxOutputTokens: 128,
      maxPromptBytes: 16 * 1024,
      maxToolOutputBytes: 1024,
      toolHeadroomTokens: 32,
      marginTokens: 16,
    },
    retry: { maxRetries: 0, baseDelayMs: 5, maxAgentDelayMs: 100 },
    compaction: { enabled: false, reserveTokens: 100, keepRecentTokens: 50 },
    thinkingLevel: "off",
  };
  return {
    version: 1,
    tools: { ...base.tools, ...(overrides.tools ?? {}) },
    limits: { ...base.limits, ...(overrides.limits ?? {}) },
    retry: { ...base.retry, ...(overrides.retry ?? {}) },
    compaction: { ...base.compaction, ...(overrides.compaction ?? {}) },
    thinkingLevel: overrides.thinkingLevel ?? base.thinkingLevel,
  };
}

async function createFixture(options: FixtureOptions): Promise<AdapterFixture> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "looper-pi-adapter-")));
  const home = join(root, "home");
  const worktree = join(root, "worktree");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(worktree, { mode: 0o700 });
  const resourceDir = join(home, ".looper", "worker");
  mkdirSync(resourceDir, { recursive: true, mode: 0o700 });
  const server = await createOpenAiServer(options.handler);
  const port = (server.server.address() as AddressInfo).port;
  const providerId = options.providerId ?? "fixture";
  const modelId = options.modelId ?? "fixture-model";
  const config = mergeResourceConfig(options.resources);
  const resourcesPath = join(resourceDir, "resources.json");
  const authPath = join(resourceDir, "auth.json");
  const modelsPath = join(resourceDir, "models.json");
  writeFileSync(resourcesPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  writeFileSync(authPath, JSON.stringify(options.auth ?? {
    [providerId]: { type: "api_key", key: AUTH_SECRET },
  }), { mode: 0o600 });
  const modelEntry: Record<string, unknown> = {
    id: modelId,
    name: "Fixture Model",
    reasoning: options.modelReasoning ?? true,
    input: ["text"],
    contextWindow: options.modelContextWindow ?? 8000,
    maxTokens: options.modelMaxTokens ?? 512,
  };
  if (options.modelCost !== null) {
    modelEntry.cost = options.modelCost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  }
  const models = {
    providers: {
      [providerId]: {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: "openai-completions",
        models: [modelEntry],
      },
    },
  };
  writeFileSync(modelsPath, JSON.stringify(models, null, 2), { mode: 0o600 });
  const resources = loadWorkerResources({
    HOME: home,
    PATH: "/usr/bin:/bin",
    TMPDIR: "/tmp",
    LANG: "C",
    LC_ALL: "C",
    LOOPER_WORKER_ID: "worker-1",
  });
  const binding = workerExecutionBindingFor(resources, providerId, modelId);
  if (binding === undefined) throw new Error("Fixture binding is unavailable");
  let disposed = false;
  const fixture: AdapterFixture = {
    root,
    home,
    worktree,
    resourceDir,
    server,
    resources,
    providerId,
    modelId,
    binding,
    requests: server.requests,
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      await server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  fixtures.push(fixture);
  return fixture;
}

function makeAssignment(
  fixture: AdapterFixture,
  overrides: Partial<WorkerAssignment> = {},
): WorkerAssignment {
  const model = overrides.model ?? { provider: fixture.providerId, model: fixture.modelId };
  const derived = workerExecutionBindingFor(fixture.resources, model.provider, model.model) ?? {
    ...fixture.binding,
    model: {
      ...fixture.binding.model,
      provider: model.provider,
      id: model.model,
    },
  };
  return validateWorkerAssignment({
    assignmentId: "assignment-1",
    loopId: "loop-1",
    runId: "run-1",
    taskId: "task-1",
    attemptId: "attempt-1",
    leaseId: "lease-1",
    reservationId: "reservation-1",
    epoch: 1,
    role: "worker",
    cwd: fixture.worktree,
    model,
    binding: derived,
    limits: {
      maxIterations: 10,
      maxToolCalls: 20,
      maxDurationMs: 5_000,
      maxCostMicros: 100_000,
    },
    context: {
      goal: "Fix the failing fixture",
      instructions: ["Stay inside the assigned worktree"],
      acceptance: [{ id: "A1", statement: "Fixture passes" }],
      handoff: { summary: "Previous progress" },
    },
    ...overrides,
  });
}

interface CapturedIO {
  readonly controller: AbortController;
  readonly io: {
    readonly workerId: string;
    readonly assignment: WorkerAssignment;
    readonly signal: AbortSignal;
    sendObservation(observation: WorkerObservation): void;
    sendUsage(report: WorkerUsageReport): void;
    sendHandoff(handoff: WorkerHandoffInput, pendingEffects?: readonly string[]): void;
  };
  readonly observations: WorkerObservation[];
  readonly usage: WorkerUsageReport[];
  readonly handoffs: WorkerHandoffInput[];
}

function createIO(assignment: WorkerAssignment): CapturedIO {
  const controller = new AbortController();
  const observations: WorkerObservation[] = [];
  const usage: WorkerUsageReport[] = [];
  const handoffs: WorkerHandoffInput[] = [];
  return {
    controller,
    observations,
    usage,
    handoffs,
    io: {
      workerId: "worker-1",
      assignment,
      signal: controller.signal,
      sendObservation(observation) {
        observations.push(observation);
      },
      sendUsage(report) {
        usage.push(report);
      },
      sendHandoff(handoff) {
        handoffs.push(handoff);
      },
    },
  };
}

function listFiles(dir: string): string[] {
  const result: string[] = [];
  const visit = (current: string): void => {
    for (const entry of readdirSync(current).sort()) {
      const full = join(current, entry);
      const stats = lstatSync(full);
      if (stats.isDirectory()) {
        visit(full);
      } else if (stats.isFile()) {
        result.push(full);
      }
    }
  };
  visit(dir);
  return result;
}

function requestText(captured: CapturedRequest): string {
  return captured.rawBody;
}

function expectedToolNames(captured: CapturedRequest): string[] {
  const tools = captured.body.tools;
  if (!Array.isArray(tools)) return [];
  return tools
    .map((tool) => (typeof tool === "object" && tool !== null && "function" in tool
      ? (tool as { function?: { name?: unknown } }).function?.name
      : undefined))
    .filter((name): name is string => typeof name === "string");
}

function isSummaryRequest(request: CapturedRequest): boolean {
  const messages = request.body.messages;
  if (!Array.isArray(messages)) return false;
  return messages.some((message) => {
    if (typeof message !== "object" || message === null) return false;
    const record = message as { role?: unknown; content?: unknown };
    if (record.role !== "system") return false;
    const text = typeof record.content === "string"
      ? record.content
      : JSON.stringify(record.content);
    return text.includes("context summarization assistant");
  });
}

async function expectRejects(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error("Expected promise to reject");
}

describe("fresh Pi SDK worker adapter", () => {
  test("runs a bounded fresh session, redacts observations/handoff, and ignores ambient discovery", async () => {
    const fixture = await createFixture({
      handler: () => ({
        kind: "text",
        text: `Completed ${CONTENT_CANARY}`,
        reasoning: REASONING_CANARY,
        usage: { prompt: 20, completion: 5 },
      }),
    });
    // Decoys in project/user configuration and context files must never load.
    writeFileSync(join(fixture.worktree, "AGENTS.md"), "DECOY_AGENTS_INSTRUCTION\n");
    mkdirSync(join(fixture.worktree, ".pi", "extensions"), { recursive: true });
    writeFileSync(join(fixture.worktree, ".pi", "extensions", "decoy.ts"), "export default function () {}\n");
    writeFileSync(join(fixture.worktree, ".pi", "settings.json"), JSON.stringify({ defaultModel: "decoy" }));
    writeFileSync(join(fixture.worktree, ".pi", "SYSTEM.md"), "DECOY_SYSTEM_PROMPT\n");
    mkdirSync(join(fixture.home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(fixture.home, ".pi", "agent", "settings.json"), JSON.stringify({ defaultTools: ["bash"] }));
    const assignment = makeAssignment(fixture, {
      context: {
        goal: "修复失败的测试并保留现有行为",
        instructions: ["Stay inside the assigned worktree"],
        acceptance: [{ id: "A1", statement: "Fixture passes" }],
        handoff: { summary: "Earlier progress stays bounded", remaining: ["Finish"] },
      },
    });
    const captured = createIO(assignment);
    const adapter = createPiAdapter({ resources: fixture.resources });
    await adapter.run(assignment, captured.io);
    expect(fixture.requests).toHaveLength(1);
    const request = fixture.requests[0]!;
    expect(request.url).toBe("/v1/chat/completions");
    expect(request.headers.authorization).toBe(`Bearer ${AUTH_SECRET}`);
    const bodyText = requestText(request);
    expect(bodyText).not.toContain("DECOY_AGENTS_INSTRUCTION");
    expect(bodyText).not.toContain("DECOY_SYSTEM_PROMPT");
    expect(bodyText).toContain("修复失败的测试并保留现有行为");
    expect(bodyText).toContain("A1");
    expect(bodyText).toContain("Stay inside the assigned worktree");
    expect(bodyText).toContain("Earlier progress stays bounded");
    expect(request.body.max_completion_tokens).toBe(128);
    expect(expectedToolNames(request)).toEqual(expect.arrayContaining(["read", "ls"]));
    expect(expectedToolNames(request)).not.toContain("bash");
    expect(expectedToolNames(request)).not.toContain("write");
    expect(JSON.stringify(request.body)).not.toContain(REASONING_CANARY);
    expect(captured.observations.some((item) => item.summary === "agent_settled")).toBe(true);
    expect(captured.observations.every((item) =>
      item.type === "progress" || item.type === "tool" || item.type === "message" || item.type === "error"))
      .toBe(true);
    const obsText = JSON.stringify(captured.observations);
    expect(obsText).not.toContain(CONTENT_CANARY);
    expect(obsText).not.toContain(AUTH_SECRET);
    expect(obsText).not.toContain(REASONING_CANARY);
    expect(obsText).toContain("[REDACTED]");
    expect(captured.handoffs).toHaveLength(1);
    const handoffText = JSON.stringify(captured.handoffs);
    expect(handoffText).not.toContain(CONTENT_CANARY);
    expect(handoffText).not.toContain(REASONING_CANARY);
    expect(handoffText).toContain("[REDACTED]");
    expect(captured.usage).toHaveLength(1);
    expect(captured.usage[0]).toMatchObject({
      certainty: "exact",
      final: true,
      usage: { iterations: 1, toolCalls: 0, costMicros: 0 },
    });
    expect(captured.usage[0]!.providerAttemptId).toMatch(/^req-[0-9a-f]{16}-1$/);
    const homeFiles = listFiles(fixture.home).map((file) => file.slice(fixture.home.length + 1)).sort();
    expect(homeFiles).toEqual([
      ".looper/worker/auth.json",
      ".looper/worker/models.json",
      ".looper/worker/resources.json",
      ".pi/agent/settings.json",
    ]);
    expect(listFiles(fixture.worktree).some((file) => file.endsWith(".jsonl"))).toBe(false);
    const persisted = listFiles(fixture.worktree)
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    expect(persisted).not.toContain(CONTENT_CANARY);
    expect(persisted).not.toContain(REASONING_CANARY);
    expect(persisted).not.toContain(AUTH_SECRET);
  });

  test("reuses the adapter with fresh sessions and stays at the same ceiling after 10,000 history entries", async () => {
    const fixture = await createFixture({
      handler: () => ({
        kind: "text",
        text: "Fixture complete",
        usage: { prompt: 30, completion: 4 },
      }),
    });
    const adapter = createPiAdapter({ resources: fixture.resources });
    const firstAssignment = makeAssignment(fixture, { attemptId: "attempt-1" });
    const firstIO = createIO(firstAssignment);
    await adapter.run(firstAssignment, firstIO.io);
    expect(fixture.requests).toHaveLength(1);
    const firstBody = fixture.requests[0]!.rawBody;
    const firstBytes = Buffer.byteLength(firstBody, "utf8");

    // Ten thousand unrelated historical records in a place the worker must not scan.
    const historyDir = join(fixture.home, "history");
    mkdirSync(historyDir, { recursive: true });
    const historyLines = Array.from({ length: 10_000 }, (_, index) =>
      JSON.stringify({ index, marker: HISTORY_MARKER, text: `old event ${index}` }));
    writeFileSync(join(historyDir, "events.jsonl"), `${historyLines.join("\n")}\n`);
    const decoySessions = join(fixture.home, ".pi", "agent", "sessions");
    mkdirSync(decoySessions, { recursive: true });
    writeFileSync(join(decoySessions, "old.jsonl"), `${historyLines.slice(0, 100).join("\n")}\n`);

    const secondAssignment = makeAssignment(fixture, {
      attemptId: "attempt-2",
      context: firstAssignment.context,
    });
    const secondIO = createIO(secondAssignment);
    await adapter.run(secondAssignment, secondIO.io);
    expect(fixture.requests).toHaveLength(2);
    const secondRequest = fixture.requests[1]!;
    expect(secondRequest.rawBody).not.toContain(HISTORY_MARKER);
    expect(secondRequest.rawBody).not.toContain("old event");
    expect(secondRequest.rawBody).not.toContain("Fixture complete");
    const messages = secondRequest.body.messages;
    expect(Array.isArray(messages)).toBe(true);
    expect((messages as unknown[]).length).toBe(2);
    const secondBytes = Buffer.byteLength(secondRequest.rawBody, "utf8");
    expect(secondBytes).toBe(firstBytes);
    const configuredCeiling = fixture.resources.config.limits.maxPromptBytes;
    expect(secondBytes).toBeLessThan(configuredCeiling);
    expect(secondIO.usage).toHaveLength(1);
    expect(secondIO.usage[0]!.providerAttemptId).toBe("req-" + createHashHex("attempt-2") + "-1");
    expect(secondIO.usage[0]!.usage?.iterations).toBe(1);
    expect(firstIO.usage[0]!.providerAttemptId).not.toBe(secondIO.usage[0]!.providerAttemptId);
  });

  test("runs the built worker child through the fenced P4 fork path", async () => {
    const fixture = await createFixture({
      handler: () => ({
        kind: "text",
        text: "Forked worker complete",
        usage: { prompt: 20, completion: 4 },
      }),
    });
    const assignment = makeAssignment(fixture);
    const handle = forkWorker({
      workerId: "worker-1",
      assignment,
      environment: {
        home: fixture.home,
        tmpdir: "/tmp",
        path: "/usr/bin:/bin",
        lang: "C",
      },
      handshakeTimeoutMs: 2_000,
      heartbeatIntervalMs: 50,
      heartbeatTimeoutMs: 1_000,
      deadlineMs: 5_000,
      abortGraceMs: 500,
      terminationTimeoutMs: 1_000,
    });
    handles.push(handle);
    const settlement = await handle.settled;
    expect(settlement).toMatchObject({
      reason: "worker_settled",
      claim: "completed",
      adapter: "pi-sdk",
      exitConfirmed: true,
      containment: "confirmed",
      safeForNextWriter: true,
      exit: { code: 0, signal: null },
    });
    expect(settlement.observations.some((item) => item.summary === "agent_settled")).toBe(true);
    expect(settlement.usage).toHaveLength(1);
    expect(settlement.usage[0]).toMatchObject({
      certainty: "exact",
      final: true,
      usage: { iterations: 1, toolCalls: 0, costMicros: 0 },
    });
    expect(settlement.handoff?.handoff.summary).toContain("Forked worker complete");
    expect(fixture.requests).toHaveLength(1);
  });

  test("distinguishes low-level agent_end from settled after a retry and counts both requests", async () => {
    const fixture = await createFixture({
      resources: {
        retry: { maxRetries: 2, baseDelayMs: 5, maxAgentDelayMs: 50 },
      },
      handler: (_request, index) => index === 0
        ? { kind: "error", status: 429, message: "rate limit exceeded", headers: { "retry-after": "0" } }
        : { kind: "text", text: "Recovered after retry", usage: { prompt: 20, completion: 4 } },
    });
    const assignment = makeAssignment(fixture);
    const captured = createIO(assignment);
    const adapter = createPiAdapter({ resources: fixture.resources });
    await adapter.run(assignment, captured.io);
    expect(fixture.requests).toHaveLength(2);
    const summaries = captured.observations.map((item) => item.summary);
    expect(summaries.some((summary) => summary.includes("agent_end (retry pending)"))).toBe(true);
    expect(summaries.some((summary) => summary.includes("auto_retry_start"))).toBe(true);
    expect(summaries.filter((summary) => summary === "agent_settled")).toHaveLength(1);
    expect(summaries.filter((summary) => summary.startsWith("agent_end"))).toHaveLength(2);
    expect(captured.usage).toHaveLength(2);
    expect(captured.usage[0]).toMatchObject({
      providerAttemptId: `req-${createHashHex("attempt-1")}-1`,
      usage: { iterations: 1, toolCalls: 0, costMicros: 0 },
      certainty: "estimated",
      final: false,
    });
    expect(captured.usage[1]).toMatchObject({
      providerAttemptId: `req-${createHashHex("attempt-1")}-2`,
      usage: { iterations: 1, toolCalls: 0, costMicros: 0 },
      certainty: "exact",
      final: true,
    });
    expect(captured.handoffs).toEqual([{ summary: "Recovered after retry" }]);
  });

  test("recovers from context overflow through compaction and reports every request", async () => {
    let mainRequests = 0;
    const fixture = await createFixture({
      resources: {
        compaction: { enabled: true, reserveTokens: 100, keepRecentTokens: 50 },
        retry: { maxRetries: 0, baseDelayMs: 1, maxAgentDelayMs: 10 },
      },
      handler: (request) => {
        if (isSummaryRequest(request)) {
          return { kind: "text", text: "Compaction summary fixture", usage: { prompt: 30, completion: 5 } };
        }
        mainRequests += 1;
        if (mainRequests === 1) {
          return {
            kind: "error",
            status: 400,
            message: "This model's maximum context length is 1000 tokens",
          };
        }
        return { kind: "text", text: "Recovered after compaction", usage: { prompt: 25, completion: 4 } };
      },
    });
    const assignment = makeAssignment(fixture, {
      limits: { maxIterations: 10, maxToolCalls: 10, maxDurationMs: 5_000, maxCostMicros: 100_000 },
    });
    const captured = createIO(assignment);
    const adapter = createPiAdapter({ resources: fixture.resources });
    await adapter.run(assignment, captured.io);
    expect(fixture.requests).toHaveLength(3);
    expect(mainRequests).toBe(2);
    const summaries = captured.observations.map((item) => item.summary);
    expect(summaries.some((summary) => summary.includes("compaction_start reason=overflow"))).toBe(true);
    expect(summaries.some((summary) => summary.includes("compaction_end reason=overflow"))).toBe(true);
    expect(captured.usage).toHaveLength(3);
    expect(new Set(captured.usage.map((item) => item.providerAttemptId)).size).toBe(3);
    expect(captured.usage.reduce((sum, item) => sum + (item.usage?.iterations ?? 0), 0)).toBe(3);
    expect(captured.usage.some((item) => item.certainty === "estimated" && !item.final)).toBe(true);
    expect(captured.usage.filter((item) => item.final)).toHaveLength(1);
    expect(captured.usage[captured.usage.length - 1]).toMatchObject({ certainty: "exact", final: true });
    expect(captured.handoffs).toEqual([{ summary: "Recovered after compaction" }]);
  });

  test("cooperatively cancels a stalled request, disposes safely, and allows adapter reuse", async () => {
    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let requestCount = 0;
    const fixture = await createFixture({
      handler: () => {
        requestCount += 1;
        if (requestCount === 1) {
          return { kind: "stall", onRequest: started };
        }
        return { kind: "text", text: "After cancellation", usage: { prompt: 15, completion: 3 } };
      },
    });
    const assignment = makeAssignment(fixture);
    const captured = createIO(assignment);
    const adapter = createPiAdapter({ resources: fixture.resources });
    const running = adapter.run(assignment, captured.io);
    await Promise.race([
      requestStarted,
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error("stalled request never started")), 2_000);
      }),
    ]);
    adapter.abort("user");
    await Promise.race([
      running,
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error("cancelled attempt did not finish")), 2_000);
      }),
    ]);
    expect(captured.usage).toHaveLength(1);
    expect(captured.usage[0]).toMatchObject({
      usage: null,
      certainty: "uncertain",
      final: true,
    });
    expect(captured.handoffs).toHaveLength(0);
    adapter.dispose();
    adapter.dispose();
    const nextAssignment = makeAssignment(fixture, { attemptId: "attempt-after-cancel" });
    const nextIO = createIO(nextAssignment);
    await adapter.run(nextAssignment, nextIO.io);
    expect(fixture.requests).toHaveLength(2);
    expect(nextIO.usage).toHaveLength(1);
    expect(nextIO.usage[0]).toMatchObject({ certainty: "exact", final: true });
    expect(nextIO.handoffs).toEqual([{ summary: "After cancellation" }]);
  });

  test("enforces the duration limit with an uncertain final usage receipt", async () => {
    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const fixture = await createFixture({
      handler: () => ({ kind: "stall", onRequest: started }),
    });
    const assignment = makeAssignment(fixture, {
      limits: { maxIterations: 5, maxToolCalls: 5, maxDurationMs: 700, maxCostMicros: 100_000 },
    });
    const captured = createIO(assignment);
    const adapter = createPiAdapter({ resources: fixture.resources });
    const begin = performance.now();
    const running = adapter.run(assignment, captured.io);
    await Promise.race([
      requestStarted,
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error("stalled request never started")), 2_000);
      }),
    ]);
    const error = await expectRejects(running);
    const elapsed = performance.now() - begin;
    expect(error.message).toMatch(/duration limit exceeded/);
    expect(elapsed).toBeGreaterThanOrEqual(600);
    expect(elapsed).toBeLessThan(3_000);
    expect(captured.usage).toHaveLength(1);
    expect(captured.usage[0]).toMatchObject({
      usage: null,
      certainty: "uncertain",
      final: true,
    });
    expect(captured.observations.some((item) =>
      item.type === "error" && item.summary.includes("duration limit exceeded"))).toBe(true);
  });

  test("bounds tool output, redacts canaries, and reports tool usage across requests", async () => {
    const fixture = await createFixture({
      resources: {
        tools: { worker: ["read"] },
        limits: {
          maxOutputTokens: 128,
          maxPromptBytes: 16 * 1024,
          maxToolOutputBytes: 256,
          toolHeadroomTokens: 32,
          marginTokens: 16,
        },
      },
      handler: (_request, index) => index === 0
        ? {
          kind: "toolCalls",
          calls: [{ name: "read", arguments: JSON.stringify({ path: "large.txt" }) }],
          usage: { prompt: 10, completion: 5 },
        }
        : {
          kind: "text",
          text: `Read complete ${CONTENT_CANARY}`,
          usage: { prompt: 20, completion: 4 },
        },
    });
    writeFileSync(
      join(fixture.worktree, "large.txt"),
      `SECRET_START_${CONTENT_CANARY}
${"A".repeat(4000)}
`,
    );
    const assignment = makeAssignment(fixture);
    const captured = createIO(assignment);
    const adapter = createPiAdapter({ resources: fixture.resources });
    await adapter.run(assignment, captured.io);
    expect(fixture.requests).toHaveLength(2);
    const secondBody = fixture.requests[1]!.body;
    const messages = secondBody.messages as Array<Record<string, unknown>>;
    const toolMessage = messages.find((message) => message.role === "tool");
    expect(toolMessage).toBeDefined();
    const toolText = JSON.stringify(toolMessage);
    expect(toolText).toContain("[truncated]");
    expect(toolText).not.toContain("A".repeat(500));
    const contentText = JSON.stringify(toolMessage?.content);
    expect(Buffer.byteLength(contentText, "utf8")).toBeLessThanOrEqual(400);
    expect(captured.usage).toHaveLength(2);
    expect(captured.usage[0]).toMatchObject({
      usage: { iterations: 1, toolCalls: 1, costMicros: 0 },
      certainty: "exact",
      final: false,
    });
    expect(captured.usage[1]).toMatchObject({
      usage: { iterations: 1, toolCalls: 0, costMicros: 0 },
      certainty: "exact",
      final: true,
    });
    const obsText = JSON.stringify(captured.observations);
    expect(obsText).not.toContain(CONTENT_CANARY);
    expect(obsText).toContain("[REDACTED]");
    expect(JSON.stringify(captured.handoffs)).not.toContain(CONTENT_CANARY);
    expect(JSON.stringify(captured.handoffs)).toContain("[REDACTED]");
  });

  test("blocks tool calls over the cap and iteration loops before the next request", async () => {
    const toolFixture = await createFixture({
      resources: { tools: { worker: ["read"] } },
      handler: () => ({
        kind: "toolCalls",
        calls: [
          { name: "read", arguments: JSON.stringify({ path: "a.txt" }) },
          { name: "read", arguments: JSON.stringify({ path: "b.txt" }) },
        ],
        usage: { prompt: 10, completion: 5 },
      }),
    });
    writeFileSync(join(toolFixture.worktree, "a.txt"), "a\n");
    writeFileSync(join(toolFixture.worktree, "b.txt"), "b\n");
    const toolAssignment = makeAssignment(toolFixture, {
      limits: { maxIterations: 10, maxToolCalls: 1, maxDurationMs: 5_000, maxCostMicros: 100_000 },
    });
    const toolIO = createIO(toolAssignment);
    const toolAdapter = createPiAdapter({ resources: toolFixture.resources });
    const toolError = await expectRejects(toolAdapter.run(toolAssignment, toolIO.io));
    expect(toolError.message).toMatch(/tool call limit exceeded/);
    expect(toolFixture.requests).toHaveLength(1);
    expect(toolIO.usage).toHaveLength(1);
    expect(toolIO.usage[0]).toMatchObject({
      usage: { iterations: 1, toolCalls: 2, costMicros: 0 },
      certainty: "exact",
      final: true,
    });

    const iterationFixture = await createFixture({
      resources: { tools: { worker: ["read"] } },
      handler: (_request, index) => index === 0
        ? {
          kind: "toolCalls",
          calls: [{ name: "read", arguments: JSON.stringify({ path: "a.txt" }) }],
          usage: { prompt: 10, completion: 5 },
        }
        : { kind: "text", text: "must not be requested", usage: { prompt: 10, completion: 5 } },
    });
    writeFileSync(join(iterationFixture.worktree, "a.txt"), "a\n");
    const iterationAssignment = makeAssignment(iterationFixture, {
      limits: { maxIterations: 1, maxToolCalls: 5, maxDurationMs: 5_000, maxCostMicros: 100_000 },
    });
    const iterationIO = createIO(iterationAssignment);
    const iterationAdapter = createPiAdapter({ resources: iterationFixture.resources });
    const iterationError = await expectRejects(iterationAdapter.run(iterationAssignment, iterationIO.io));
    expect(iterationError.message).toMatch(/iteration limit exceeded/);
    expect(iterationFixture.requests).toHaveLength(1);
    expect(iterationIO.usage).toHaveLength(1);
    expect(iterationIO.usage[0]).toMatchObject({
      usage: { iterations: 1, toolCalls: 1, costMicros: 0 },
      certainty: "exact",
      final: true,
    });
  });

  test("enforces configured cost caps before requests and between turns", async () => {
    const preflightFixture = await createFixture({
      modelCost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      handler: () => ({ kind: "text", text: "must not be requested" }),
    });
    const preflightAssignment = makeAssignment(preflightFixture, {
      limits: { maxIterations: 5, maxToolCalls: 5, maxDurationMs: 5_000, maxCostMicros: 1 },
    });
    const preflightIO = createIO(preflightAssignment);
    const preflightAdapter = createPiAdapter({ resources: preflightFixture.resources });
    const preflightError = await expectRejects(preflightAdapter.run(preflightAssignment, preflightIO.io));
    expect(preflightError.message).toMatch(/cost cap/);
    expect(preflightFixture.requests).toHaveLength(0);
    expect(preflightIO.usage).toHaveLength(1);
    expect(preflightIO.usage[0]).toMatchObject({
      usage: { iterations: 0, toolCalls: 0, costMicros: 0 },
      certainty: "exact",
      final: true,
    });

    const turnFixture = await createFixture({
      resources: {
        tools: { worker: ["read"] },
        limits: {
          maxOutputTokens: 64,
          maxPromptBytes: 16 * 1024,
          maxToolOutputBytes: 1024,
          toolHeadroomTokens: 32,
          marginTokens: 16,
        },
      },
      modelCost: { input: 100, output: 200, cacheRead: 0, cacheWrite: 0 },
      handler: (_request, index) => index === 0
        ? {
          kind: "toolCalls",
          calls: [{ name: "read", arguments: JSON.stringify({ path: "a.txt" }) }],
          usage: { prompt: 800, completion: 10 },
        }
        : { kind: "text", text: "must not be requested" },
    });
    writeFileSync(join(turnFixture.worktree, "a.txt"), "a\n");
    const turnAssignment = makeAssignment(turnFixture, {
      limits: { maxIterations: 5, maxToolCalls: 5, maxDurationMs: 5_000, maxCostMicros: 100_000 },
    });
    const turnIO = createIO(turnAssignment);
    const turnAdapter = createPiAdapter({ resources: turnFixture.resources });
    const turnError = await expectRejects(turnAdapter.run(turnAssignment, turnIO.io));
    expect(turnError.message).toMatch(/cost limit exceeded/);
    expect(turnFixture.requests).toHaveLength(1);
    expect(turnIO.usage).toHaveLength(1);
    expect(turnIO.usage[0]).toMatchObject({
      usage: { iterations: 1, toolCalls: 1, costMicros: 82_000 },
      certainty: "exact",
      final: true,
    });

    const singleFixture = await createFixture({
      resources: { limits: { toolHeadroomTokens: 32, marginTokens: 16 } },
      modelCost: { input: 100, output: 200, cacheRead: 0, cacheWrite: 0 },
      handler: () => ({
        kind: "text",
        text: "Expensive response",
        usage: { prompt: 5000, completion: 10 },
      }),
    });
    const singleAssignment = makeAssignment(singleFixture, {
      limits: { maxIterations: 5, maxToolCalls: 5, maxDurationMs: 5_000, maxCostMicros: 200_000 },
    });
    const singleIO = createIO(singleAssignment);
    const singleAdapter = createPiAdapter({ resources: singleFixture.resources });
    const singleError = await expectRejects(singleAdapter.run(singleAssignment, singleIO.io));
    expect(singleError.message).toMatch(/cost limit exceeded/);
    expect(singleFixture.requests).toHaveLength(1);
    expect(singleIO.usage).toHaveLength(1);
    expect(singleIO.usage[0]).toMatchObject({
      certainty: "exact",
      final: true,
    });
    expect(singleIO.usage[0]!.usage?.costMicros).toBeGreaterThan(200_000);
    expect(singleIO.handoffs).toHaveLength(0);
  });

  test("fails closed for unavailable providers, missing providers, and unpriced models", async () => {
    const fixture = await createFixture({
      handler: () => ({ kind: "text", text: "unreachable" }),
    });
    const missingModel = makeAssignment(fixture, {
      model: { provider: "fixture", model: "missing-model" },
    });
    const missingIO = createIO(missingModel);
    const adapter = createPiAdapter({ resources: fixture.resources });
    const missingError = await expectRejects(adapter.run(missingModel, missingIO.io));
    expect(missingError.message).toMatch(/Model provider or model is unavailable/);
    expect(missingIO.usage).toEqual([expect.objectContaining({
      usage: { iterations: 0, toolCalls: 0, durationMs: expect.any(Number), costMicros: 0 },
      certainty: "exact",
      final: true,
    })]);

    const noCredentialFixture = await createFixture({
      auth: {},
      handler: () => ({ kind: "text", text: "unreachable" }),
    });
    const noCredentialAssignment = makeAssignment(noCredentialFixture);
    const noCredentialIO = createIO(noCredentialAssignment);
    const noCredentialAdapter = createPiAdapter({ resources: noCredentialFixture.resources });
    const noCredentialError = await expectRejects(
      noCredentialAdapter.run(noCredentialAssignment, noCredentialIO.io),
    );
    expect(noCredentialError.message).toMatch(/Provider credentials are unavailable/);
    expect(noCredentialFixture.requests).toHaveLength(0);

    const modelsPath = join(fixture.resourceDir, "models.json");
    const validModels = readFileSync(modelsPath, "utf8");
    const unpriced = JSON.parse(validModels) as {
      providers: { fixture: { models: Array<Record<string, unknown>> } };
    };
    delete unpriced.providers.fixture.models[0]!.cost;
    writeFileSync(modelsPath, JSON.stringify(unpriced), { mode: 0o600 });
    expect(() => loadWorkerResources({
      HOME: fixture.home,
      LOOPER_WORKER_ID: "worker-1",
    })).toThrow(/Model pricing is unavailable/);
    writeFileSync(modelsPath, validModels, { mode: 0o600 });
    expect(fixture.requests).toHaveLength(0);
  });

  test("refuses the detached SDK bash tool at loading and preflight without stripping the profile", async () => {
    const fixture = await createFixture({
      handler: () => ({ kind: "text", text: "must not be requested" }),
    });
    const resourcesPath = join(fixture.resourceDir, "resources.json");
    const originalResources = readFileSync(resourcesPath, "utf8");
    const env = { HOME: fixture.home, LOOPER_WORKER_ID: "worker-1" };
    for (const workerTools of [["read", "bash"], ["bash"]]) {
      const changed = JSON.parse(originalResources) as {
        tools: { worker: string[]; reviewer: string[] };
      };
      changed.tools.worker = workerTools;
      writeFileSync(resourcesPath, JSON.stringify(changed, null, 2), { mode: 0o600 });
      expect(() => loadWorkerResources(env), workerTools.join(",")).toThrow(
        /worker tools: bash tool is refused.*detached process group cannot be contained/i,
      );
    }
    writeFileSync(resourcesPath, originalResources, { mode: 0o600 });
    expect(loadWorkerResources(env).config.tools.worker).toEqual(["read", "ls"]);

    // A forged in-memory profile that bypasses file loading still fails
    // preflight explicitly instead of running with bash silently removed.
    const forged = {
      ...fixture.resources,
      config: {
        ...fixture.resources.config,
        tools: {
          ...fixture.resources.config.tools,
          worker: ["read", "bash"] as unknown as WorkerToolName[],
        },
      },
    };
    const assignment = makeAssignment(fixture);
    const captured = createIO(assignment);
    const error = await expectRejects(
      createPiAdapter({ resources: forged }).run(assignment, captured.io),
    );
    expect(error.message).toMatch(/bash tool is refused.*detached process group cannot be contained/i);
    expect(fixture.requests).toHaveLength(0);
    expect(captured.usage).toEqual([{
      providerAttemptId: expect.stringMatching(/^req-[0-9a-f]{16}-0$/),
      usage: { iterations: 0, toolCalls: 0, durationMs: expect.any(Number), costMicros: 0 },
      certainty: "exact",
      final: true,
    }]);
    expect(captured.observations.some((item) =>
      item.type === "error" && /bash tool is refused/i.test(item.summary))).toBe(true);

    // A binding that itself requests bash is rejected at the assignment
    // boundary before any runtime or request.
    const rawAssignment = {
      ...assignment,
      binding: {
        ...assignment.binding,
        resources: {
          ...assignment.binding!.resources,
          tools: {
            ...assignment.binding!.resources.tools,
            worker: ["read", "bash"],
          },
        },
      },
    } as unknown as WorkerAssignment;
    const rawIO = createIO(rawAssignment);
    const rawError = await expectRejects(
      createPiAdapter({ resources: fixture.resources }).run(rawAssignment, rawIO.io),
    );
    expect(rawError.message).toMatch(/Invalid worker assignment/);
    expect(fixture.requests).toHaveLength(0);
  });

  test("rejects invalid or missing catalogs and blocks built-in endpoint fallback", async () => {
    const fixture = await createFixture({
      providerId: "openai",
      modelId: "gpt-4o",
      handler: () => ({
        kind: "text",
        text: "loopback bound response",
        usage: { prompt: 10, completion: 2 },
      }),
    });
    const modelsPath = join(fixture.resourceDir, "models.json");
    const validModels = JSON.parse(readFileSync(modelsPath, "utf8")) as {
      providers: Record<string, { models: Array<Record<string, unknown>> }>;
    };
    const env = { HOME: fixture.home, LOOPER_WORKER_ID: "worker-1" };
    for (const modality of [["audio"], ["image"], ["text", "image"]]) {
      const badSibling = structuredClone(validModels);
      badSibling.providers.openai!.models.push({
        id: "bad-sibling",
        name: "Bad Sibling",
        reasoning: false,
        input: modality,
        contextWindow: 8_000,
        maxTokens: 128,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      });
      writeFileSync(modelsPath, JSON.stringify(badSibling), { mode: 0o600 });
      expect(() => loadWorkerResources(env), modality.join("+")).toThrow(
        /input modality|invalid worker model/i,
      );
    }
    const badSibling = structuredClone(validModels);
    badSibling.providers.openai!.models.push({
      id: "sdk-invalid-sibling",
      name: "SDK Invalid Sibling",
      reasoning: false,
      input: ["audio"],
      contextWindow: 8_000,
      maxTokens: 128,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    rmSync(modelsPath, { force: true });
    expect(() => loadWorkerResources(env)).toThrow(/models|unavailable/i);

    // The bad sibling makes the SDK reject the whole catalog; the loaded
    // binding and immutable snapshot must stop the built-in provider fallback
    // before any request. Physically guard transport even if this regresses.
    writeFileSync(modelsPath, JSON.stringify(badSibling), { mode: 0o600 });
    const assignment = makeAssignment(fixture);
    const captured = createIO(assignment);
    const adapter = createPiAdapter({ resources: fixture.resources });
    const originalFetch = globalThis.fetch;
    const originalConnect = Socket.prototype.connect;
    let fetchCalls = 0;
    let socketCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("network disabled in fixture");
    }) as typeof fetch;
    (Socket.prototype as unknown as {
      connect: (...args: unknown[]) => unknown;
    }).connect = () => {
      socketCalls += 1;
      throw new Error("network disabled in fixture");
    };
    let error: Error;
    try {
      error = await expectRejects(adapter.run(assignment, captured.io));
    } finally {
      globalThis.fetch = originalFetch;
      Socket.prototype.connect = originalConnect;
    }
    expect(fetchCalls).toBe(0);
    expect(socketCalls).toBe(0);
    expect(error.message).toMatch(/runtime is unavailable|authorization binding/i);
    expect(error.message).not.toMatch(/Invalid models|models\.json|api\.openai\.com|OpenAI/i);
    expect(captured.observations.some((item) =>
      item.type === "error" &&
      /Invalid models|models\.json|api\.openai\.com|OpenAI/i.test(item.summary))).toBe(false);
    expect(fixture.requests).toHaveLength(0);

    writeFileSync(modelsPath, JSON.stringify(validModels), { mode: 0o600 });
    const reloaded = loadWorkerResources(env);
    const binding = workerExecutionBindingFor(reloaded, "openai", "gpt-4o");
    expect(binding).toBeDefined();
    const workerAssignment = makeAssignment(fixture, { role: "worker", binding: binding! });
    const workerIO = createIO(workerAssignment);
    await createPiAdapter({ resources: reloaded }).run(workerAssignment, workerIO.io);
    const reviewerAssignment = makeAssignment(fixture, {
      role: "reviewer",
      assignmentId: "assignment-reviewer",
      attemptId: "attempt-reviewer",
      binding: binding!,
    });
    const reviewerIO = createIO(reviewerAssignment);
    await createPiAdapter({ resources: reloaded }).run(reviewerAssignment, reviewerIO.io);
    expect(fixture.requests).toHaveLength(2);
    for (const request of fixture.requests) {
      expect(request.url).toBe("/v1/chat/completions");
      expect(request.headers.authorization).toBe(`Bearer ${AUTH_SECRET}`);
    }
    expect(workerIO.handoffs[0]?.summary).toContain("loopback bound response");
    expect(reviewerIO.handoffs[0]?.summary).toContain("loopback bound response");
    expect(workerIO.usage[0]).toMatchObject({ certainty: "exact", final: true });
    expect(reviewerIO.usage[0]).toMatchObject({ certainty: "exact", final: true });
  });

  test("rejects mismatched bindings and changed resource files before requests", async () => {
    const fixture = await createFixture({
      handler: () => ({ kind: "text", text: "must not be requested" }),
    });
    const env = { HOME: fixture.home, LOOPER_WORKER_ID: "worker-1" };
    const resourcesPath = join(fixture.resourceDir, "resources.json");
    const modelsPath = join(fixture.resourceDir, "models.json");
    const originalResources = readFileSync(resourcesPath, "utf8");
    const originalModels = readFileSync(modelsPath, "utf8");
    const commandMarker = join(fixture.root, "command-ran");

    const changedResources = JSON.parse(originalResources) as {
      limits: { marginTokens: number };
    };
    changedResources.limits.marginTokens = 17;
    writeFileSync(resourcesPath, JSON.stringify(changedResources), { mode: 0o600 });
    const driftedResources = loadWorkerResources(env);
    const profileAssignment = makeAssignment(fixture);
    const profileIO = createIO(profileAssignment);
    const profileError = await expectRejects(
      createPiAdapter({ resources: driftedResources }).run(profileAssignment, profileIO.io),
    );
    expect(profileError.message).toMatch(/authorization binding does not match loaded resources/);
    expect(fixture.requests).toHaveLength(0);
    writeFileSync(resourcesPath, originalResources, { mode: 0o600 });

    const port = (fixture.server.server.address() as AddressInfo).port;
    type MutableCatalog = {
      providers: Record<string, {
        baseUrl?: string;
        api?: string;
        apiKey?: string;
        headers?: Record<string, string>;
        models?: Array<Record<string, unknown>>;
      }>;
    };
    const baseCatalog = JSON.parse(originalModels) as MutableCatalog;
    const modelEntry = baseCatalog.providers.fixture!.models![0]!;
    const mutations: ReadonlyArray<{
      readonly name: string;
      readonly mutate: (catalog: MutableCatalog) => void;
    }> = [
      {
        name: "provider headers",
        mutate: (catalog) => {
          catalog.providers.fixture!.headers = { "X-Fixture": "drifted" };
        },
      },
      {
        name: "model headers",
        mutate: (catalog) => {
          catalog.providers.fixture!.models![0]!.headers = { "X-Fixture": "drifted" };
        },
      },
      {
        name: "configured auth command",
        mutate: (catalog) => {
          catalog.providers.fixture!.apiKey = `!touch ${commandMarker}`;
        },
      },
      {
        name: "changed pricing",
        mutate: (catalog) => {
          const cost = catalog.providers.fixture!.models![0]!.cost as Record<string, number>;
          cost.input = 9;
        },
      },
      {
        name: "changed endpoint",
        mutate: (catalog) => {
          catalog.providers.fixture!.baseUrl = `http://127.0.0.1:${port}/v2`;
        },
      },
      {
        name: "URL template",
        mutate: (catalog) => {
          catalog.providers.fixture!.baseUrl = `https://example.invalid/{location}/v1`;
        },
      },
      {
        name: "unsupported sibling API",
        mutate: (catalog) => {
          catalog.providers.other = {
            baseUrl: `http://127.0.0.1:${port}/v1`,
            api: "google-vertex",
            models: [{ ...modelEntry, id: "other-model" }],
          };
        },
      },
    ];
    for (const mutation of mutations) {
      const changed = structuredClone(baseCatalog);
      mutation.mutate(changed);
      writeFileSync(modelsPath, JSON.stringify(changed), { mode: 0o600 });
      const assignment = makeAssignment(fixture);
      const io = createIO(assignment);
      const error = await expectRejects(
        createPiAdapter({ resources: fixture.resources }).run(assignment, io.io),
      );
      expect(error.message, mutation.name)
        .toMatch(/Worker model runtime is unavailable|authorization binding/i);
      expect(error.message, mutation.name).not.toContain("drifted");
      expect(error.message, mutation.name).not.toContain(commandMarker);
      expect(fixture.requests, mutation.name).toHaveLength(0);
      expect(existsSync(commandMarker), mutation.name).toBe(false);
      writeFileSync(modelsPath, originalModels, { mode: 0o600 });
    }

    const unboundCandidate = { ...makeAssignment(fixture) } as Record<string, unknown>;
    delete unboundCandidate.binding;
    const unbound = validateWorkerAssignment(unboundCandidate);
    const unboundIO = createIO(unbound);
    const unboundError = await expectRejects(
      createPiAdapter({ resources: fixture.resources }).run(unbound, unboundIO.io),
    );
    expect(unboundError.message).toMatch(/authorization binding is unavailable/);
    expect(fixture.requests).toHaveLength(0);
  });

  test("rejects SDK runtime configuration errors and effective model mismatch", async () => {
    const fixture = await createFixture({
      handler: () => ({ kind: "text", text: "must not be requested" }),
    });
    const sdkPath = new URL(
      "../../packages/worker/node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js",
      import.meta.url,
    ).href;
    const sdk = await import(sdkPath) as {
      readonly ModelRuntime: {
        prototype: {
          getError: () => string | undefined;
          getModel: (...args: unknown[]) => unknown;
        };
      };
    };
    const prototype = sdk.ModelRuntime.prototype;
    const originalGetError = prototype.getError;
    const originalGetModel = prototype.getModel;
    try {
      prototype.getError = () => "raw SDK configuration /secret/path";
      const assignment = makeAssignment(fixture);
      const io = createIO(assignment);
      const error = await expectRejects(
        createPiAdapter({ resources: fixture.resources }).run(assignment, io.io),
      );
      expect(error.message).toMatch(/Worker model runtime is unavailable/);
      expect(error.message).not.toContain("/secret/path");
      expect(JSON.stringify(io.observations)).not.toContain("/secret/path");
      expect(fixture.requests).toHaveLength(0);
    } finally {
      prototype.getError = originalGetError;
    }
    try {
      const patched = function (this: unknown, ...args: unknown[]): unknown {
        const model = originalGetModel.apply(this, args) as Record<string, unknown> | undefined;
        return model === undefined
          ? undefined
          : { ...model, baseUrl: "http://127.0.0.1:1/other" };
      };
      prototype.getModel = patched as typeof prototype.getModel;
      const assignment = makeAssignment(fixture);
      const io = createIO(assignment);
      const error = await expectRejects(
        createPiAdapter({ resources: fixture.resources }).run(assignment, io.io),
      );
      expect(error.message).toMatch(/Effective model does not match the authorization binding/);
      expect(fixture.requests).toHaveLength(0);
    } finally {
      prototype.getModel = originalGetModel;
    }
  });

  test("scrubs configured literal credentials from observations, handoff, tool results, and errors", async () => {
    const opaqueKey = "fixtureOpaqueOctagon829147";
    const fixture = await createFixture({
      auth: { fixture: { type: "api_key", key: opaqueKey } },
      resources: { tools: { worker: ["read"] } },
      handler: (_request, index) => index === 0
        ? {
          kind: "toolCalls",
          calls: [{ name: "read", arguments: JSON.stringify({ path: "secret.txt" }) }],
          usage: { prompt: 10, completion: 5 },
        }
        : {
          kind: "text",
          text: `Summary ${opaqueKey} end`,
          usage: { prompt: 12, completion: 4 },
        },
    });
    writeFileSync(join(fixture.worktree, "secret.txt"), `prefix ${opaqueKey} suffix\n`);
    const assignment = makeAssignment(fixture);
    const captured = createIO(assignment);
    const adapter = createPiAdapter({ resources: fixture.resources });
    await adapter.run(assignment, captured.io);
    expect(fixture.requests).toHaveLength(2);
    expect(fixture.requests[1]!.rawBody).not.toContain(opaqueKey);
    expect(fixture.requests[1]!.rawBody).toContain("[REDACTED]");
    const observationText = JSON.stringify(captured.observations);
    expect(observationText).not.toContain(opaqueKey);
    expect(observationText).toContain("[REDACTED]");
    const handoffText = JSON.stringify(captured.handoffs);
    expect(handoffText).not.toContain(opaqueKey);
    expect(handoffText).toContain("[REDACTED]");
    expect(JSON.stringify(captured.usage)).not.toContain(opaqueKey);

    const errorFixture = await createFixture({
      auth: { fixture: { type: "api_key", key: opaqueKey } },
      handler: () => ({
        kind: "error",
        status: 500,
        message: `upstream rejected ${opaqueKey}`,
      }),
    });
    const errorAssignment = makeAssignment(errorFixture);
    const errorIO = createIO(errorAssignment);
    const errorAdapter = createPiAdapter({ resources: errorFixture.resources });
    const error = await expectRejects(errorAdapter.run(errorAssignment, errorIO.io));
    expect(error.message).not.toContain(opaqueKey);
    expect(JSON.stringify(errorIO.observations)).not.toContain(opaqueKey);
    expect(JSON.stringify(errorIO.handoffs)).not.toContain(opaqueKey);
    expect(JSON.stringify(errorIO.observations)).toContain("[REDACTED]");
    expect(errorFixture.requests).toHaveLength(1);
  });

  test("charges conservative bounds for missing usage instead of freeing later requests", async () => {
    const singleFixture = await createFixture({
      resources: {
        limits: {
          maxOutputTokens: 64,
          maxPromptBytes: 16 * 1024,
          maxToolOutputBytes: 1024,
          toolHeadroomTokens: 32,
          marginTokens: 16,
        },
      },
      modelCost: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 },
      handler: () => ({ kind: "text", text: "Response without usage" }),
    });
    const singleAssignment = makeAssignment(singleFixture, {
      limits: { maxIterations: 5, maxToolCalls: 5, maxDurationMs: 5_000, maxCostMicros: 100_000 },
    });
    const singleIO = createIO(singleAssignment);
    const singleAdapter = createPiAdapter({ resources: singleFixture.resources });
    await singleAdapter.run(singleAssignment, singleIO.io);
    expect(singleIO.usage).toHaveLength(1);
    expect(singleIO.usage[0]).toMatchObject({
      certainty: "estimated",
      final: true,
    });
    expect(singleIO.usage[0]!.usage?.costMicros).toBeGreaterThan(0);

    const gateFixture = await createFixture({
      resources: {
        tools: { worker: ["read"] },
        limits: {
          maxOutputTokens: 64,
          maxPromptBytes: 16 * 1024,
          maxToolOutputBytes: 1024,
          toolHeadroomTokens: 32,
          marginTokens: 16,
        },
      },
      modelCost: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 },
      handler: (_request, index) => index === 0
        ? {
          kind: "toolCalls",
          calls: [{ name: "read", arguments: JSON.stringify({ path: "a.txt" }) }],
        }
        : { kind: "text", text: "must not be requested" },
    });
    writeFileSync(join(gateFixture.worktree, "a.txt"), "a\n");
    const gateAssignment = makeAssignment(gateFixture, {
      limits: { maxIterations: 5, maxToolCalls: 5, maxDurationMs: 5_000, maxCostMicros: 12_000 },
    });
    const gateIO = createIO(gateAssignment);
    const gateAdapter = createPiAdapter({ resources: gateFixture.resources });
    const gateError = await expectRejects(gateAdapter.run(gateAssignment, gateIO.io));
    expect(gateError.message).toMatch(/cost limit exceeded/);
    expect(gateFixture.requests).toHaveLength(1);
    expect(gateIO.usage).toHaveLength(1);
    expect(gateIO.usage[0]!.usage?.costMicros).toBeGreaterThan(0);
  });

  test("budgets compaction summary and retry requests before they are sent", async () => {
    let summaryRequests = 0;
    const cancelFixture = await createFixture({
      resources: {
        compaction: { enabled: true, reserveTokens: 100, keepRecentTokens: 50 },
        retry: { maxRetries: 0, baseDelayMs: 1, maxAgentDelayMs: 10 },
        limits: {
          maxOutputTokens: 64,
          maxPromptBytes: 16 * 1024,
          maxToolOutputBytes: 1024,
          toolHeadroomTokens: 32,
          marginTokens: 16,
        },
      },
      modelCost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      handler: (request) => {
        if (isSummaryRequest(request)) {
          summaryRequests += 1;
          return { kind: "text", text: "summary must be blocked", usage: { prompt: 10, completion: 2 } };
        }
        return {
          kind: "error",
          status: 400,
          message: "This model's maximum context length is 1000 tokens",
        };
      },
    });
    const cancelAssignment = makeAssignment(cancelFixture, {
      limits: { maxIterations: 10, maxToolCalls: 10, maxDurationMs: 5_000, maxCostMicros: 1200 },
    });
    const cancelIO = createIO(cancelAssignment);
    const cancelAdapter = createPiAdapter({ resources: cancelFixture.resources });
    const cancelError = await expectRejects(cancelAdapter.run(cancelAssignment, cancelIO.io));
    expect(cancelError.message).toMatch(/cost limit exceeded/);
    expect(cancelFixture.requests).toHaveLength(1);
    expect(summaryRequests).toBe(0);
    expect(cancelIO.usage).toHaveLength(1);
    expect(cancelIO.usage[0]!.usage?.costMicros).toBeGreaterThan(0);

    let retrySummaryRequests = 0;
    const retryFixture = await createFixture({
      resources: {
        compaction: { enabled: true, reserveTokens: 100, keepRecentTokens: 50 },
        retry: { maxRetries: 2, baseDelayMs: 1, maxAgentDelayMs: 10 },
        limits: {
          maxOutputTokens: 64,
          maxPromptBytes: 16 * 1024,
          maxToolOutputBytes: 1024,
          toolHeadroomTokens: 32,
          marginTokens: 16,
        },
      },
      modelCost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      handler: (request) => {
        if (isSummaryRequest(request)) {
          retrySummaryRequests += 1;
          return retrySummaryRequests === 1
            ? { kind: "error", status: 500, message: "summary temporarily unavailable" }
            : { kind: "text", text: "summary retry must be blocked", usage: { prompt: 10, completion: 2 } };
        }
        return {
          kind: "error",
          status: 400,
          message: "This model's maximum context length is 1000 tokens",
        };
      },
    });
    const retryAssignment = makeAssignment(retryFixture, {
      limits: { maxIterations: 10, maxToolCalls: 10, maxDurationMs: 5_000, maxCostMicros: 2800 },
    });
    const retryIO = createIO(retryAssignment);
    const retryAdapter = createPiAdapter({ resources: retryFixture.resources });
    const retryError = await expectRejects(retryAdapter.run(retryAssignment, retryIO.io));
    expect(retryError.message).toMatch(/cost limit exceeded/);
    expect(retryFixture.requests).toHaveLength(2);
    expect(retrySummaryRequests).toBe(1);
    expect(retryIO.usage.reduce((sum, item) => sum + (item.usage?.costMicros ?? 0), 0))
      .toBeGreaterThan(0);
  });

  test("keeps reviewer sessions read-only and validates explicit resource files", async () => {
    const fixture = await createFixture({
      resources: { tools: { reviewer: ["read", "grep"] } },
      handler: () => ({ kind: "text", text: "Review complete", usage: { prompt: 12, completion: 3 } }),
    });
    const assignment = makeAssignment(fixture, { role: "reviewer" });
    const captured = createIO(assignment);
    const adapter = createPiAdapter({ resources: fixture.resources });
    await adapter.run(assignment, captured.io);
    expect(fixture.requests).toHaveLength(1);
    expect(expectedToolNames(fixture.requests[0]!)).toEqual(["read", "grep"]);
    expect(JSON.stringify(fixture.requests[0]!.body.messages)).toContain("read-only review");
    expect(JSON.stringify(fixture.requests[0]!.body.messages)).toContain("reviewer");

    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "looper-worker-resources-")));
    try {
      const home = join(root, "home");
      const resourceDir = join(home, ".looper", "worker");
      mkdirSync(resourceDir, { recursive: true, mode: 0o700 });
      expect(() => loadWorkerResources({
        HOME: "/nonexistent-home",
        LOOPER_WORKER_ID: "worker-1",
      })).toThrow(/home|unavailable/i);
      expect(() => loadWorkerResources({
        HOME: home,
        LOOPER_WORKER_ID: "worker-1",
      })).toThrow(/resources|configured|unavailable/i);
      const validConfig = mergeResourceConfig();
      writeFileSync(join(resourceDir, "resources.json"), JSON.stringify(validConfig), { mode: 0o600 });
      writeFileSync(join(resourceDir, "auth.json"), JSON.stringify({
        fixture: { type: "api_key", key: AUTH_SECRET },
      }), { mode: 0o600 });
      const validModel = {
        providers: {
          fixture: {
            baseUrl: "http://127.0.0.1:9/v1",
            api: "openai-completions",
            models: [{
              id: "fixture-model",
              name: "Fixture Model",
              reasoning: false,
              input: ["text"],
              contextWindow: 8000,
              maxTokens: 512,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            }],
          },
        },
      };
      const writeModels = (value: unknown): void => {
        writeFileSync(join(resourceDir, "models.json"), JSON.stringify(value), { mode: 0o600 });
      };
      expect(() => loadWorkerResources({ HOME: home, LOOPER_WORKER_ID: "worker-1" }))
        .toThrow(/models|unavailable/i);
      writeModels(validModel);
      const loaded = loadWorkerResources({ HOME: home, LOOPER_WORKER_ID: "worker-1" });
      expect(loaded.modelsPath).toBe(join(resourceDir, "models.json"));
      expect(loaded.models.get("fixture/fixture-model")).toBeDefined();
      expect(loaded.auth.get("fixture")).toBe(AUTH_SECRET);
      writeFileSync(join(resourceDir, "resources.json"), JSON.stringify({
        ...validConfig,
        tools: { worker: ["read"], reviewer: ["bash"] },
      }), { mode: 0o600 });
      expect(() => loadWorkerResources({ HOME: home })).toThrow(/reviewer tools/i);
      writeFileSync(join(resourceDir, "resources.json"), JSON.stringify(validConfig), { mode: 0o600 });
      writeFileSync(join(resourceDir, "auth.json"), JSON.stringify({
        fixture: { type: "api_key", key: "!touch /tmp/never" },
      }), { mode: 0o600 });
      expect(() => loadWorkerResources({ HOME: home })).toThrow(/API-key/i);
      writeFileSync(join(resourceDir, "auth.json"), JSON.stringify({
        fixture: { type: "api_key", key: AUTH_SECRET },
      }), { mode: 0o600 });
      chmodSync(join(resourceDir, "auth.json"), 0o644);
      expect(() => loadWorkerResources({ HOME: home })).toThrow(/private|permission/i);
      chmodSync(join(resourceDir, "auth.json"), 0o640);
      expect(() => loadWorkerResources({ HOME: home })).toThrow(/private|permission/i);
      chmodSync(join(resourceDir, "auth.json"), 0o600);
      const modelBase = {
        providers: {
          fixture: {
            baseUrl: "http://127.0.0.1:9/v1",
            api: "openai-completions",
            models: [{
              id: "fixture-model",
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            }],
          },
        },
      };
      writeModels({
        providers: {
          fixture: {
            ...modelBase.providers.fixture,
            modelOverrides: {
              "fixture-model": { headers: { "x-test": "!touch /tmp/never" } },
            },
          },
        },
      });
      expect(() => loadWorkerResources({ HOME: home })).toThrow(/interpolation|not allowed/i);
      writeModels({
        providers: {
          fixture: {
            ...modelBase.providers.fixture,
            modelOverrides: {
              "fixture-model": { headers: { "x-test": "$UNTRUSTED_TOKEN" } },
            },
          },
        },
      });
      expect(() => loadWorkerResources({ HOME: home })).toThrow(/interpolation|not allowed/i);
      writeModels({
        providers: {
          fixture: { ...modelBase.providers.fixture, apiKey: "literal-key" },
        },
      });
      expect(() => loadWorkerResources({ HOME: home })).toThrow(/auth file|credentials/i);
      writeModels({
        providers: {
          fixture: { ...modelBase.providers.fixture, oauth: "radius" },
        },
      });
      expect(() => loadWorkerResources({ HOME: home })).toThrow(/Account authentication/i);
      rmSync(join(resourceDir, "models.json"), { force: true });
      rmSync(join(resourceDir, "auth.json"));
      writeFileSync(join(root, "outside-auth.json"), JSON.stringify({
        fixture: { type: "api_key", key: AUTH_SECRET },
      }), { mode: 0o600 });
      const { symlinkSync } = await import("node:fs");
      symlinkSync(join(root, "outside-auth.json"), join(resourceDir, "auth.json"));
      expect(() => loadWorkerResources({ HOME: home })).toThrow(/safe private regular|unsafe|symlink|available/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function createHashHex(text: string): string {
  // Mirrors the adapter's attempt-scoped provider attempt id derivation.
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}
