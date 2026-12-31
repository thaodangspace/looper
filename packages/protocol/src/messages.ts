import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { ProtocolError, wireError } from "./errors.js";

export const PROTOCOL_VERSION = 1 as const;
export const identifierSchema = z.string().max(128).regex(/^[a-zA-Z0-9._:-]+$/);
export const cursorSchema = z.int().nonnegative();
export const protocolVersionSchema = z.literal(PROTOCOL_VERSION);
const id = identifierSchema;
const cursor = cursorSchema;
const version = protocolVersionSchema;
export const installationSchema = z.strictObject({
  instance: z.enum(["stable", "dev", "test"]),
  installationId: id,
});
export type Installation = z.infer<typeof installationSchema>;
export type Instance = Installation["instance"];

// Both peers can derive the default from the canonical home without reading daemon config.
export function defaultInstallationId(home: string): string {
  return createHash("sha256").update(home).digest("hex");
}

// Check length before validating entries: even a capped line can contain
// hundreds of thousands of invalid elements and generate as many issues.
function boundedArray<T extends z.ZodType>(item: T, max: number) {
  return z.custom<unknown[]>((value) => Array.isArray(value) && value.length <= max)
    .pipe(z.array(item));
}

export const HELLO_CAPABILITIES = [
  "daemon.status", "events.subscribe",
  "loop.preview", "loop.start", "loop.list", "loop.inspect", "loop.logs",
  "loop.pause", "loop.resume", "loop.stop",
] as const;
export type HelloCapability = (typeof HELLO_CAPABILITIES)[number];
const DEFAULT_CAPABILITIES: readonly HelloCapability[] = [
  "daemon.status", "events.subscribe",
];
export const LOOP_HELLO_OPT_IN = "loop" as const;
export type HelloOptInCapability = typeof LOOP_HELLO_OPT_IN;

const hello = z.strictObject({
  majors: boundedArray(z.int().positive(), 16).refine((values) => values.length > 0),
  client: z.enum(["cli", "tui", "pi-extension", "test"]),
  installation: installationSchema,
  cursor: cursor.optional(),
  capabilities: boundedArray(z.enum([LOOP_HELLO_OPT_IN]), 1)
    .refine((values) => new Set(values).size === values.length, {
      message: "Hello capabilities must be unique",
    })
    .optional(),
});
const helloResult = z.strictObject({
  major: z.int().positive(),
  installation: installationSchema,
  capabilities: boundedArray(z.enum(HELLO_CAPABILITIES), HELLO_CAPABILITIES.length)
    .refine((values) => new Set(values).size === values.length, {
      message: "Capabilities must be unique",
    }),
});
export type Hello = z.infer<typeof hello>;
export type HelloResult = Omit<z.infer<typeof helloResult>, "major"> & { major: 1 };

const status = z.strictObject({
  version: z.string().min(1).max(128),
  installation: installationSchema,
  home: z.string().max(4096).refine((path) => isAbsolute(path) && !path.includes("\0")),
  schemaVersion: z.int().nonnegative(),
  recoveryStage: z.enum(["starting", "recovering", "ready", "blocked", "stopping"]),
  ready: z.boolean(),
  revision: cursor,
  lastSequence: cursor,
}).refine((value) => value.ready === (value.recoveryStage === "ready"));
export type DaemonStatus = z.infer<typeof status>;

const request = { v: version, id, kind: z.literal("command") };
const command = z.discriminatedUnion("method", [
  z.strictObject({ ...request, method: z.literal("hello"), params: hello }),
  z.strictObject({ ...request, method: z.literal("daemon.status"), params: z.strictObject({}) }),
  z.strictObject({
    ...request, method: z.literal("events.subscribe"), params: z.strictObject({ cursor }),
  }),
]);
export type ClientFrame = z.infer<typeof command>;

const response = { v: version, id, kind: z.literal("result") };
const result = z.discriminatedUnion("method", [
  z.strictObject({ ...response, method: z.literal("hello"), result: helloResult }),
  z.strictObject({ ...response, method: z.literal("daemon.status"), result: status }),
  z.strictObject({
    ...response, method: z.literal("events.subscribe"), result: z.strictObject({ cursor }),
  }),
]);
const failure = z.strictObject({ v: version, id, kind: z.literal("error"), error: wireError });
const event = z.strictObject({
  v: version,
  kind: z.literal("event"),
  sequence: z.int().positive(),
  type: id,
  timestamp: z.iso.datetime(),
  correlationId: id,
  causationId: id.optional(),
});
export type EventFrame = z.infer<typeof event>;
const server = z.discriminatedUnion("kind", [result, failure, event]);
export type ServerFrame = z.infer<typeof server>;
export type Frame = ClientFrame | ServerFrame;
/** The sender, not the endpoint reading the bytes. */
export type Direction = "client" | "server";
export type FrameFor<D extends Direction> = D extends "client" ? ClientFrame : ServerFrame;

export function assertInstallation(actual: Installation, expected: Installation): void {
  if (actual.instance !== expected.instance || actual.installationId !== expected.installationId) {
    throw new ProtocolError("INCOMPATIBLE", "Installation mismatch");
  }
}

function requireV1(majors: number[], requestId?: string): void {
  if (!majors.includes(1)) {
    throw new ProtocolError("INCOMPATIBLE", "Unsupported protocol major", requestId);
  }
}

export interface HelloOptions {
  readonly capabilities?: readonly HelloCapability[];
}

export function negotiateHello(
  params: Hello,
  expected: Installation,
  options: HelloOptions = {},
): HelloResult {
  requireV1(params.majors);
  assertInstallation(params.installation, expected);
  const advertisedInput = options.capabilities ?? HELLO_CAPABILITIES;
  const validated = helloResult.shape.capabilities.safeParse(advertisedInput);
  if (!validated.success || new Set(validated.data).size !== validated.data.length) {
    throw new TypeError("Invalid negotiated capabilities");
  }
  const optIn = params.capabilities?.includes(LOOP_HELLO_OPT_IN) === true;
  if (!optIn) {
    const advertised = new Set(validated.data);
    return {
      major: 1,
      installation: expected,
      capabilities: DEFAULT_CAPABILITIES.filter((capability) => advertised.has(capability)),
    };
  }
  return { major: 1, installation: expected, capabilities: validated.data };
}

export function validateFrame<D extends Direction>(value: unknown, direction: D): FrameFor<D> {
  const schema = direction === "client" ? command : direction === "server" ? server : undefined;
  const parsed = schema?.safeParse(value);
  if (!parsed?.success) {
    const envelope = value && typeof value === "object" ? value : {};
    const requestId = "id" in envelope ? id.safeParse(envelope.id).data : undefined;
    if ("v" in envelope && typeof envelope.v === "number" && envelope.v !== 1) {
      throw new ProtocolError("INCOMPATIBLE", "Unsupported protocol major", requestId);
    }
    throw new ProtocolError("INVALID_INPUT", "Invalid frame or direction", requestId);
  }
  const frame = parsed.data;
  if (frame.kind === "command" && frame.method === "hello") requireV1(frame.params.majors, frame.id);
  if (frame.kind === "result" && frame.method === "hello") requireV1([frame.result.major], frame.id);
  return frame as FrameFor<D>;
}
