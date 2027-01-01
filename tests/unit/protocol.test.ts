import {
  ActiveFrameReader, assertInstallation, createWorkerExecutionBinding, decodeActiveFrame,
  decodeFrame, decodeWorkerMessage, encodeActiveFrame, encodeFrame, encodeWorkerMessage,
  FrameReader, HELLO_CAPABILITIES, LOOP_HELLO_OPT_IN, LOOP_METHODS, MAX_FRAME_BYTES,
  negotiateHello, ProtocolError, validateActiveFrame, validateFrame,
  validateWorkerAssignment, validateWorkerExecutionBinding, validateWorkerMessage,
  workerExecutionBindingSchema, workerExecutionBindingsEqual,
  type ActiveClientFrame, type ActiveServerFrame, type ClientFrame, type Direction,
  type Frame, type ServerFrame,
} from "@looper/protocol";
import { describe, expect, test } from "vitest";

const installation = { instance: "dev", installationId: "install-1" } as const;
const request = { v: 1, kind: "command", id: "req-1" } as const;
const hello = {
  ...request, method: "hello", params: { majors: [2, 1], client: "cli", installation, cursor: 0 },
} satisfies ClientFrame;
const status = { ...request, method: "daemon.status", params: {} } satisfies ClientFrame;
const subscribe = { ...request, method: "events.subscribe", params: { cursor: 10 } } satisfies ClientFrame;
const response = { v: 1, kind: "result", id: request.id } as const;
const welcome = {
  ...response, method: "hello", result: negotiateHello(hello.params, installation),
} satisfies ServerFrame;
const snapshot = {
  ...response, method: "daemon.status",
  result: {
    version: "0.0.0", installation, home: "/tmp/ローカル", schemaVersion: 1,
    recoveryStage: "recovering", ready: false, revision: 3, lastSequence: 10,
  },
} satisfies ServerFrame;
const subscribed = { ...response, method: "events.subscribe", result: { cursor: 10 } } satisfies ServerFrame;
const failure = {
  v: 1, kind: "error", id: request.id,
  error: { code: "GAP", message: "Resnapshot 🔁", retryable: false, details: { firstSequence: 12 } },
} satisfies ServerFrame;
const event = {
  v: 1, kind: "event", sequence: 11, type: "daemon.ready", timestamp: "2026-01-02T03:04:05Z",
  correlationId: "op-1", causationId: "cmd-1",
} satisfies ServerFrame;

function raw(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value) + "\n");
}

function rejected(value: unknown, direction: Direction, code = "INVALID_INPUT") {
  const expected = expect.objectContaining({ name: "ProtocolError", code });
  expect(() => decodeFrame(raw(value), direction)).toThrow(expected);
  expect(() => encodeFrame(value as Frame, direction)).toThrow(expected);
}

describe("v1 messages", () => {
  test("round trips every envelope stably and rejects the opposite direction", () => {
    const groups = {
      client: [hello, status, subscribe], server: [welcome, snapshot, subscribed, failure, event],
    };
    for (const sender of ["client", "server"] as const) {
      for (const frame of groups[sender]) {
        const encoded = encodeFrame(frame, sender);
        const decoded = decodeFrame(encoded, sender);
        expect(decoded).toStrictEqual(frame);
        expect(encodeFrame(decoded, sender)).toEqual(encoded);
        rejected(frame, sender === "client" ? "server" : "client");
      }
    }
    rejected(status, "unknown" as Direction);
  });

  test("negotiates only v1 and matches both parts of the installation on both peers", () => {
    expect(welcome.result).toEqual({ major: 1, installation, capabilities: ["daemon.status", "events.subscribe"] });
    for (const other of [
      { ...installation, instance: "stable" as const }, { ...installation, installationId: "install-2" },
    ]) {
      const mismatch = expect.objectContaining({ code: "INCOMPATIBLE" });
      expect(() => negotiateHello(hello.params, other)).toThrow(mismatch);
      expect(() => assertInstallation(welcome.result.installation, other)).toThrow(mismatch);
    }
    const foreign = { ...hello.params, majors: [2] };
    expect(() => negotiateHello(foreign, installation)).toThrow(/major/);
    rejected({ ...hello, params: foreign }, "client", "INCOMPATIBLE");
    expect(() => decodeFrame(raw({ ...hello, params: foreign }), "client"))
      .toThrow(expect.objectContaining({ requestId: hello.id, code: "INCOMPATIBLE" }));
    rejected({ ...welcome, result: { ...welcome.result, major: 2 } }, "server", "INCOMPATIBLE");
    rejected({ ...status, v: 2 }, "client", "INCOMPATIBLE");
    rejected({ ...event, v: 2 }, "server", "INCOMPATIBLE");
  });

  test("rejects unsupported commands, identity shapes and invalid cursors", () => {
    for (const value of [
      null, [], { ...status, id: "" }, { ...status, method: "loop.pause" },
      { ...status, params: { sql: "SELECT 1" } }, { ...status, key: "mutation" },
      { ...hello, params: { ...hello.params, installation: { instance: "dev" } } },
      { ...hello, params: { ...hello.params, majors: [] } },
      { ...hello, params: { ...hello.params, majors: Array(17).fill(1) } },
      { ...hello, params: { ...hello.params, client: "daemon" } },
      { ...hello, params: { ...hello.params, cursor: -1 } },
      { ...hello, params: { ...hello.params, capabilities: "loop" } },
      { ...hello, params: { ...hello.params, capabilities: ["loops"] } },
      { ...hello, params: { ...hello.params, capabilities: ["loop", "loop"] } },
      { ...hello, params: { ...hello.params, capabilities: [], extra: "canary" } },
      ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "1"].map((cursor) => ({ ...subscribe, params: { cursor } })),
    ]) rejected(value, "client");
  });

  test("rejects unvalidated health, result, event and error data", () => {
    for (const value of [
      { ...snapshot, result: { ...snapshot.result, ready: true } },
      { ...snapshot, result: { ...snapshot.result, schemaVersion: -1 } },
      { ...snapshot, result: { ...snapshot.result, home: "relative" } },
      { ...snapshot, method: "events.subscribe" }, { ...snapshot, error: failure.error },
      { ...event, sequence: 0 }, { ...event, timestamp: "yesterday" }, { ...event, correlationId: "" },
      { ...failure, error: { ...failure.error, code: "UNKNOWN" } },
      { ...failure, error: { ...failure.error, retryable: 0 } },
      { ...failure, error: { ...failure.error, details: { secret: "canary" } } },
    ]) rejected(value, "server");
  });
});

describe("bounded UTF-8 NDJSON", () => {
  test("reads byte fragments and multiple lines even when the chunk exceeds the per-frame cap", () => {
    const first = encodeFrame(failure, "server");
    const second = encodeFrame(snapshot, "server");
    const stream = Buffer.concat([first, second, first]);
    const reader = new FrameReader("server", Math.max(first.length, second.length) - 1);
    const split = first.indexOf("🔁") + 1;
    expect(reader.push(stream.subarray(0, split))).toEqual([]);
    expect(reader.push(stream.subarray(split))).toEqual([failure, snapshot, failure]);
    reader.finish();
    const bytewise = new FrameReader("server");
    expect([...stream].flatMap((byte) => bytewise.push(Uint8Array.of(byte))))
      .toEqual([failure, snapshot, failure]);
    bytewise.finish();
  });

  test("counts bytes, not characters, and checks unterminated fragments before buffering", () => {
    const bytes = encodeFrame(failure, "server");
    const exact = bytes.length - 1;
    expect(encodeFrame(failure, "server", exact)).toEqual(bytes);
    expect(decodeFrame(bytes, "server", exact)).toEqual(failure);
    expect(() => encodeFrame(failure, "server", exact - 1)).toThrow(/too large/);
    expect(() => decodeFrame(bytes, "server", exact - 1)).toThrow(/too large/);
    const reader = new FrameReader("client");
    expect(reader.push(Buffer.alloc(MAX_FRAME_BYTES, 32))).toEqual([]);
    expect(() => reader.push(Buffer.of(32))).toThrow(/too large/);
    expect(() => reader.push(raw(status))).toThrow(/closed/);
    expect(() => new FrameReader("client").push(Buffer.alloc(MAX_FRAME_BYTES + 1))).toThrow(/too large/);
    for (const bad of [0, -1, NaN, 1.5, MAX_FRAME_BYTES + 1]) {
      expect(() => new FrameReader("client", bad)).toThrow(/limit/);
      expect(() => decodeFrame(raw(status), "client", bad)).toThrow(/limit/);
      expect(() => encodeFrame(status, "client", bad)).toThrow(/limit/);
    }
  });

  test("rejects malformed lines, truncated input and invalid UTF-8 without echoing secrets", () => {
    const invalid = raw(failure);
    invalid[invalid.indexOf("🔁")] = 0xff;
    const carriageReturn = Buffer.from(raw(event).toString().replace(",", ",\r"));
    for (const line of [
      invalid, carriageReturn, Buffer.alloc(0), Buffer.from("\n"), Buffer.from("{canary\n"),
      Buffer.concat([raw(event), raw(event)]),
    ]) {
      expect(() => decodeFrame(line, "server")).toThrow(ProtocolError);
      expect(() => decodeFrame(line, "server")).not.toThrow(/canary/);
    }
    const reader = new FrameReader("client");
    const truncated = raw(status).subarray(0, -1);
    expect(() => decodeFrame(truncated, "client")).toThrow(/complete/);
    expect(reader.push(truncated)).toEqual([]);
    expect(() => reader.finish()).toThrow(/Truncated/);
  });
});

describe("active loop frames and capabilities", () => {
  const listCommand: ActiveClientFrame = {
    v: 1, id: "list-1", kind: "command", method: "loop.list", params: { limit: 50 },
  };
  const pauseCommand: ActiveClientFrame = {
    v: 1, id: "pause-1", kind: "command", method: "loop.pause",
    params: { loopId: "loop-1", expectedRevision: 2 }, key: "pause-key-1",
  };
  const pauseResult: ActiveServerFrame = {
    v: 1, id: "pause-1", kind: "result", method: "loop.pause",
    result: { loopId: "loop-1", revision: 3, desired: "paused", observed: "pausing" },
  };
  const listResult: ActiveServerFrame = {
    v: 1, id: "list-1", kind: "result", method: "loop.list",
    result: { loops: [], lastSequence: 0 },
  };

  test("round trips legacy and loop frames through the active codec", () => {
    expect(validateActiveFrame(listCommand, "client")).toMatchObject({ method: "loop.list" });
    expect(validateActiveFrame(status, "client")).toEqual(status);
    expect(validateActiveFrame(subscribed, "server")).toEqual(subscribed);
    for (const [direction, frame] of [
      ["client", listCommand], ["client", pauseCommand], ["client", status],
      ["server", pauseResult], ["server", listResult], ["server", snapshot],
    ] as const) {
      const encoded = encodeActiveFrame(frame, direction);
      expect(decodeActiveFrame(encoded, direction)).toEqual(validateActiveFrame(frame, direction));
      expect(encodeActiveFrame(decodeActiveFrame(encoded, direction), direction)).toEqual(encoded);
    }
    const bytes = encodeActiveFrame(pauseResult, "server");
    const reader = new ActiveFrameReader<"server">("server");
    expect(reader.push(bytes.subarray(0, 5))).toEqual([]);
    expect(reader.push(bytes.subarray(5))).toEqual([pauseResult]);
    const mixed = Buffer.concat([encodeActiveFrame(event, "server"), bytes]);
    const mixedReader = new ActiveFrameReader<"server">("server");
    expect(mixedReader.push(mixed)).toEqual([event, pauseResult]);
    mixedReader.finish();
  });

  test("rejects malformed, wrong-direction, unsupported and incompatible active frames", () => {
    const invalidPauseResult = {
      v: 1, id: "pause-1", kind: "result", method: "loop.pause",
      result: { loopId: "loop-1", revision: 3, desired: "paused", observed: "active" },
    };
    for (const [value, direction, code] of [
      [pauseResult, "client", "INVALID_INPUT"],
      [listCommand, "server", "INVALID_INPUT"],
      [{ ...listCommand, method: "loop.amend" }, "client", "INVALID_INPUT"],
      [{ ...pauseCommand, key: undefined }, "client", "INVALID_INPUT"],
      [{ ...pauseCommand, params: { loopId: "loop-1", expectedRevision: -1 } }, "client", "INVALID_INPUT"],
      [invalidPauseResult, "server", "INVALID_INPUT"],
      [{ ...listCommand, v: 2 }, "client", "INCOMPATIBLE"],
      [{ ...pauseResult, v: 2 }, "server", "INCOMPATIBLE"],
    ] as const) {
      expect(() => validateActiveFrame(value, direction))
        .toThrow(expect.objectContaining({ name: "ProtocolError", code }));
      const bytes = Buffer.from(JSON.stringify(value) + "\n");
      expect(() => decodeActiveFrame(bytes, direction)).toThrow(ProtocolError);
    }
    expect(() => decodeActiveFrame(Buffer.from("{canary\n"), "client")).toThrow(ProtocolError);
    expect(() => decodeActiveFrame(Buffer.from("{canary\n"), "client")).not.toThrow(/canary/);
    const large = { ...listResult, result: { loops: [], lastSequence: 0, padding: "x".repeat(200) } };
    const bytes = Buffer.from(JSON.stringify(large) + "\n");
    expect(() => decodeActiveFrame(bytes, "server", 64)).toThrow(/too large/);
    expect(() => encodeActiveFrame(listResult, "server", 0)).toThrow(/limit/);
  });

  test("validates additive config binding and explicit truncation fields", () => {
    const startCommand: ActiveClientFrame = {
      v: 1, id: "start-cfg-1", kind: "command", method: "loop.start", key: "start-cfg-key",
      params: {
        projectPath: "/tmp/project",
        source: { kind: "plain" },
        confirmedDigest: "a".repeat(64),
        configDigest: "b".repeat(64),
        confirm: true,
      },
    };
    expect(validateActiveFrame(startCommand, "client")).toMatchObject({ method: "loop.start" });
    for (const bad of [
      { ...startCommand, params: { ...startCommand.params, configDigest: "abc" } },
      { ...startCommand, params: { ...startCommand.params, configDigest: "z".repeat(64) } },
    ]) {
      expect(() => validateActiveFrame(bad, "client")).toThrow(ProtocolError);
    }
    const truncatedList = {
      ...listResult,
      result: { loops: [], lastSequence: 0, truncated: true },
    } satisfies ActiveServerFrame;
    expect(decodeActiveFrame(encodeActiveFrame(truncatedList, "server"), "server"))
      .toEqual(truncatedList);
    expect(() => validateActiveFrame({
      ...listResult,
      result: { loops: [], lastSequence: 0, truncated: "yes" },
    }, "server")).toThrow(ProtocolError);
  });

  test("negotiates additive loop capabilities only on explicit opt-in and keeps the default subset compatible", () => {
    const optedHello = {
      ...hello,
      params: { ...hello.params, capabilities: [LOOP_HELLO_OPT_IN] },
    } satisfies ClientFrame;
    expect(validateActiveFrame(optedHello, "client")).toEqual(optedHello);
    const extended = negotiateHello(optedHello.params, installation, {
      capabilities: HELLO_CAPABILITIES,
    });
    expect(extended.capabilities).toEqual([
      "daemon.status", "events.subscribe",
      "loop.preview", "loop.start", "loop.list", "loop.inspect", "loop.logs",
      "loop.pause", "loop.resume", "loop.stop",
    ]);
    expect(negotiateHello(optedHello.params, installation).capabilities)
      .toEqual([...HELLO_CAPABILITIES]);
    for (const method of LOOP_METHODS) expect(extended.capabilities).toContain(method);
    expect(negotiateHello(hello.params, installation, {
      capabilities: HELLO_CAPABILITIES,
    }).capabilities).toEqual(["daemon.status", "events.subscribe"]);
    expect(negotiateHello(hello.params, installation).capabilities)
      .toEqual(["daemon.status", "events.subscribe"]);
    const activeWelcome = { ...welcome, result: extended } satisfies ServerFrame;
    const roundTrip = decodeActiveFrame(encodeActiveFrame(activeWelcome, "server"), "server");
    expect(roundTrip).toEqual(activeWelcome);
    rejected({ ...welcome, result: { ...welcome.result, capabilities: ["daemon.status", "loop.amend"] } }, "server");
    rejected({ ...welcome, result: { ...welcome.result, capabilities: ["daemon.status", "daemon.status"] } }, "server");
  });
});

describe("worker authorization binding", () => {
  const resources = {
    version: 1 as const,
    tools: { worker: ["read", "edit"] as const, reviewer: ["read"] as const },
    limits: {
      maxOutputTokens: 128,
      maxPromptBytes: 16 * 1024,
      maxToolOutputBytes: 1024,
      toolHeadroomTokens: 32,
      marginTokens: 16,
    },
    retry: { maxRetries: 0, baseDelayMs: 5, maxAgentDelayMs: 100 },
    compaction: { enabled: false, reserveTokens: 100, keepRecentTokens: 50 },
    thinkingLevel: "off" as const,
  };
  const model = {
    provider: "fixture",
    providerName: null,
    id: "fixture-model",
    type: "chat" as const,
    name: "Fixture Model",
    reasoning: false,
    input: ["text"] as const,
    baseUrl: "http://127.0.0.1:1234/v1",
    api: "openai-completions",
    contextWindow: 16_000,
    maxTokens: 256,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  };
  const binding = createWorkerExecutionBinding({ resources, model });
  const assignment = {
    assignmentId: "assignment-1",
    loopId: "loop-1",
    runId: "run-1",
    taskId: "task-1",
    attemptId: "attempt-1",
    leaseId: "lease-1",
    reservationId: "reservation-1",
    epoch: 1,
    role: "worker",
    cwd: "/tmp/worktree",
    model: { provider: "fixture", model: "fixture-model" },
    limits: { maxIterations: 10, maxToolCalls: 20, maxDurationMs: 5_000, maxCostMicros: 100_000 },
    context: {
      goal: "Fix the fixture",
      instructions: [],
      acceptance: [{ id: "A1", statement: "Fixture passes" }],
      handoff: null,
    },
    binding,
  };

  test("validates strict non-secret bindings and couples assignments to the selected model", () => {
    expect(workerExecutionBindingSchema.safeParse(binding).success).toBe(true);
    expect(validateWorkerExecutionBinding(structuredClone(binding))).toEqual(binding);
    expect(workerExecutionBindingsEqual(binding, structuredClone(binding))).toBe(true);
    expect(workerExecutionBindingsEqual(binding, {
      ...binding,
      model: { ...binding.model, baseUrl: "http://127.0.0.1:4321/v1" },
    })).toBe(false);
    expect(workerExecutionBindingsEqual(binding, {
      ...binding,
      model: { ...binding.model, cost: { ...binding.model.cost, input: 9 } },
    })).toBe(false);

    const validated = validateWorkerAssignment(assignment);
    expect(validated.binding).toEqual(binding);
    const message = {
      v: 1 as const, kind: "assign" as const, sequence: 1, workerId: "worker-1",
      heartbeatIntervalMs: 1_000, assignment: validated,
    };
    expect(validateWorkerMessage(message, "daemon")).toEqual(message);
    expect(decodeWorkerMessage(encodeWorkerMessage(message, "daemon"), "daemon")).toEqual(message);

    const { binding: _omitted, ...legacy } = assignment;
    expect(validateWorkerAssignment(legacy).binding).toBeUndefined();
    expect(() => validateWorkerAssignment({
      ...assignment,
      model: { provider: "fixture", model: "other-model" },
    })).toThrow(ProtocolError);

    for (const bad of [
      { ...binding, extra: true },
      { ...binding, resources: { ...binding.resources, extra: true } },
      { ...binding, resources: { ...binding.resources, thinkingLevel: "turbo" } },
      { ...binding, resources: { ...binding.resources, tools: { worker: ["read", "read"], reviewer: ["read"] } } },
      { ...binding, model: { ...binding.model, input: ["image"] } },
      { ...binding, model: { ...binding.model, input: ["text", "image"] } },
      { ...binding, model: { ...binding.model, baseUrl: "http://user:pass@127.0.0.1/v1" } },
      { ...binding, model: { ...binding.model, baseUrl: "$UNTRUSTED_MODEL_URL" } },
      { ...binding, model: { ...binding.model, baseUrl: "https://example.invalid/{location}/v1" } },
      { ...binding, model: { ...binding.model, baseUrl: "https://api.openai.com/v1?token=secretvalue" } },
      { ...binding, model: { ...binding.model, api: "!command" } },
      { ...binding, model: { ...binding.model, api: "unknown-chat-api" } },
      { ...binding, model: { ...binding.model, api: "google-vertex" } },
      { ...binding, model: { ...binding.model, api: "bedrock-converse-stream" } },
      { ...binding, model: { ...binding.model, cost: { ...binding.model.cost, input: -1 } } },
      { ...binding, model: { ...binding.model, extra: "field" } },
    ]) {
      expect(() => validateWorkerExecutionBinding(bad)).toThrow(ProtocolError);
      expect(() => validateWorkerAssignment({ ...assignment, binding: bad })).toThrow(ProtocolError);
    }
  });
});
