import {
  assertInstallation, decodeFrame, encodeFrame, FrameReader, MAX_FRAME_BYTES, negotiateHello,
  ProtocolError, type ClientFrame, type Direction, type Frame, type ServerFrame,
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
