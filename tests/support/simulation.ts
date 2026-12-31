import { spawn, type ChildProcess } from "node:child_process";
import {
  createSeededIds, runEventInterpreter,
  type InterpreterResult, type InterpretedEvent, type ReplayTraceEntry,
} from "@looper/core";
import {
  openStore, STORE_SCHEMA_VERSION, StoreError,
  type ApplyResult, type JsonValue, type Store,
} from "@looper/daemon";
import {
  decodeFrame, encodeFrame, FrameReader, ProtocolError,
  type EventFrame,
} from "@looper/protocol";
import { deferred } from "./barriers.js";
import { createTestHome } from "./home.js";
import { createVirtualClock } from "./virtual-clock.js";

export interface OwnershipEndpoint {
  readonly ino: number;
  readonly live: boolean;
  readonly owner: string | null;
}

export interface OwnershipHome {
  readonly owners: readonly string[];
  readonly endpoint: OwnershipEndpoint | null;
  readonly foreignInode: number | null;
}

export interface OwnershipState {
  readonly homes: Readonly<Record<"a" | "b", OwnershipHome>>;
  readonly nextInode: number;
  readonly refusals: number;
  readonly recoveries: number;
  readonly livePreserved: number;
}

export interface OwnershipSimulationOptions {
  readonly seed: number;
  readonly faultyCleanup?: boolean;
}

const OWNERSHIP_ACTIONS: readonly {
  readonly type: "start" | "contend" | "replace" | "close" | "kill";
  readonly data: "a" | "b";
}[] = [
  { type: "start", data: "a" },
  { type: "contend", data: "a" },
  { type: "replace", data: "a" },
  { type: "close", data: "a" },
  { type: "start", data: "a" },
  { type: "start", data: "b" },
  { type: "kill", data: "b" },
  { type: "start", data: "b" },
  { type: "close", data: "b" },
];

function emptyHome(): OwnershipHome {
  return { owners: [], endpoint: null, foreignInode: null };
}

function withHome(
  state: OwnershipState,
  name: "a" | "b",
  home: OwnershipHome,
): OwnershipState {
  return { ...state, homes: { ...state.homes, [name]: home } };
}

function verifyOwnershipInvariants(state: OwnershipState): void {
  for (const name of ["a", "b"] as const) {
    const home = state.homes[name];
    if (home.owners.length > 1) {
      throw new Error(`F01 invariant: multiple owners on home ${name}`);
    }
    if (home.foreignInode !== null) {
      if (
        home.endpoint === null || !home.endpoint.live ||
        home.endpoint.ino !== home.foreignInode || home.endpoint.owner !== null
      ) {
        throw new Error(`F01 invariant: live endpoint deleted or replaced on home ${name}`);
      }
    }
    if (
      home.endpoint !== null && home.endpoint.live &&
      home.endpoint.owner !== null && !home.owners.includes(home.endpoint.owner)
    ) {
      throw new Error(`F01 invariant: live endpoint without owner on home ${name}`);
    }
    if (
      home.owners.length === 1 && home.endpoint !== null &&
      !home.endpoint.live
    ) {
      throw new Error(`F01 invariant: owner on stale endpoint on home ${name}`);
    }
  }
}

function homeName(event: InterpretedEvent): "a" | "b" {
  if (event.data !== "a" && event.data !== "b") {
    throw new RangeError("Invalid ownership simulation home");
  }
  return event.data;
}

function startDaemonModel(
  state: OwnershipState,
  name: "a" | "b",
  actor: string,
): OwnershipState {
  const home = state.homes[name];
  if (home.owners.length > 0) {
    return { ...state, refusals: state.refusals + 1 };
  }
  if (home.endpoint !== null && home.endpoint.live) {
    return { ...state, refusals: state.refusals + 1 };
  }
  const recovered = home.endpoint !== null;
  const endpoint: OwnershipEndpoint = {
    ino: state.nextInode,
    live: true,
    owner: actor,
  };
  return {
    ...state,
    homes: {
      ...state.homes,
      [name]: { ...home, owners: [actor], endpoint },
    },
    nextInode: state.nextInode + 1,
    recoveries: state.recoveries + (recovered ? 1 : 0),
  };
}

/** Deterministic F01 ownership and endpoint model driven by the seeded interpreter. */
export function runOwnershipSimulation(
  options: OwnershipSimulationOptions,
): InterpreterResult<OwnershipState> {
  const seed = options.seed;
  const ids = createSeededIds(seed);
  const initial: OwnershipState = {
    homes: { a: emptyHome(), b: emptyHome() },
    nextInode: 1,
    refusals: 0,
    recoveries: 0,
    livePreserved: 0,
  };
  return runEventInterpreter<OwnershipState>({
    seed,
    maxSteps: OWNERSHIP_ACTIONS.length,
    clock: createVirtualClock(),
    ids,
    initialState: initial,
    initialEvents: OWNERSHIP_ACTIONS.map(({ type, data }) => ({ type, data })),
    verify: (state) => verifyOwnershipInvariants(state),
    interpret(state, event, controls) {
      const name = homeName(event);
      const home = state.homes[name];
      if (event.type === "start" || event.type === "contend") {
        const actor = controls.ids.next("daemon");
        if (event.type === "contend" && home.owners.length === 0) {
          throw new Error("F01 simulation contention requires an owner");
        }
        const next = startDaemonModel(state, name, actor);
        const refused = next.refusals > state.refusals;
        return {
          state: next,
          summary: `${event.type}:${name}:${actor}:${refused ? "refused" : "started"}`,
        };
      }
      if (event.type === "replace") {
        if (home.endpoint === null) {
          throw new Error("F01 simulation replacement requires an endpoint");
        }
        const ino = state.nextInode;
        const next = withHome(
          { ...state, nextInode: ino + 1 },
          name,
          {
            ...home,
            endpoint: { ino, live: true, owner: null },
            foreignInode: ino,
          },
        );
        return { state: next, summary: `replace:${name}:ino-${ino}` };
      }
      if (event.type === "kill") {
        const actor = home.owners[0];
        if (actor === undefined) {
          return { state, summary: `kill:${name}:none` };
        }
        const endpoint = home.endpoint !== null && home.endpoint.owner === actor
          ? { ...home.endpoint, live: false }
          : home.endpoint;
        return {
          state: withHome(state, name, { ...home, owners: [], endpoint }),
          summary: `kill:${name}:${actor}`,
        };
      }
      if (event.type === "close") {
        const actor = home.owners[0];
        if (actor === undefined) {
          return { state, summary: `close:${name}:none` };
        }
        const endpoint = home.endpoint;
        const preserved = endpoint !== null && endpoint.live && endpoint.owner === null;
        const remove = endpoint !== null &&
          (options.faultyCleanup === true || endpoint.owner === actor);
        const nextEndpoint = remove ? null : endpoint;
        return {
          state: {
            ...withHome(state, name, { ...home, owners: [], endpoint: nextEndpoint }),
            livePreserved: state.livePreserved + (preserved && !remove ? 1 : 0),
          },
          summary: `close:${name}:${actor}:${preserved && !remove ? "preserved" : "closed"}`,
        };
      }
      throw new RangeError("Invalid ownership simulation event");
    },
  });
}

export interface ProtocolClient {
  readonly open: boolean;
  readonly queueBytes: number;
}

export interface ProtocolState {
  readonly clients: Readonly<Record<"healthy" | "slow", ProtocolClient>>;
  readonly ledger: { readonly revision: number; readonly lastSequence: number };
  readonly offendersRejected: number;
  readonly validRequests: number;
}

export interface ProtocolSimulationOptions {
  readonly seed: number;
  readonly maxFrameBytes?: number;
  readonly maxQueueBytes?: number;
  readonly faultyQueue?: boolean;
}

const PROTOCOL_ACTIONS = [
  "malformed", "oversized", "incompatible", "slow", "valid", "valid",
] as const;

function expectProtocolError(
  operation: () => unknown,
  code: "INVALID_INPUT" | "INCOMPATIBLE",
): void {
  try {
    operation();
  } catch (error) {
    if (error instanceof ProtocolError && error.code === code) return;
    throw error;
  }
  throw new Error(`Expected protocol error ${code}`);
}

function verifyProtocolInvariants(state: ProtocolState, maxQueueBytes: number): void {
  if (state.ledger.revision !== 0 || state.ledger.lastSequence !== 0) {
    throw new Error("F04 invariant: read-only or rejected traffic mutated the ledger");
  }
  if (!state.clients.healthy.open) {
    throw new Error("F04 invariant: healthy client was disconnected");
  }
  for (const name of ["healthy", "slow"] as const) {
    const client = state.clients[name];
    if (client.open && client.queueBytes > maxQueueBytes) {
      throw new Error(`F04 invariant: queue bound exceeded for ${name} client`);
    }
    if (!client.open && client.queueBytes !== 0) {
      throw new Error(`F04 invariant: disconnected client retained queued bytes`);
    }
  }
}

/** Deterministic F04 protocol boundary model with validated frame encoders and readers. */
export function runProtocolSimulation(
  options: ProtocolSimulationOptions,
): InterpreterResult<ProtocolState> {
  const maxFrameBytes = options.maxFrameBytes ?? 1024;
  const maxQueueBytes = options.maxQueueBytes ?? 4096;
  if (
    !Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1024 ||
    maxFrameBytes > 16_384
  ) {
    throw new RangeError("Invalid simulated frame limit");
  }
  if (
    !Number.isSafeInteger(maxQueueBytes) || maxQueueBytes < maxFrameBytes + 1 ||
    maxQueueBytes > 65_536
  ) {
    throw new RangeError("Invalid simulated queue limit");
  }
  const seed = options.seed;
  const initial: ProtocolState = {
    clients: {
      healthy: { open: true, queueBytes: 0 },
      slow: { open: true, queueBytes: 0 },
    },
    ledger: { revision: 0, lastSequence: 0 },
    offendersRejected: 0,
    validRequests: 0,
  };
  return runEventInterpreter<ProtocolState>({
    seed,
    maxSteps: PROTOCOL_ACTIONS.length,
    clock: createVirtualClock(),
    ids: createSeededIds(seed),
    initialState: initial,
    initialEvents: PROTOCOL_ACTIONS.map((type) => ({ type })),
    verify: (state) => verifyProtocolInvariants(state, maxQueueBytes),
    interpret(state, event, controls) {
      if (event.type === "malformed") {
        const id = controls.ids.next("frame");
        const raw = `{"v":1,"id":"${id}","secret":"canary"\n`;
        expectProtocolError(
          () => decodeFrame(Buffer.from(raw, "utf8"), "client", maxFrameBytes),
          "INVALID_INPUT",
        );
        return {
          state: { ...state, offendersRejected: state.offendersRejected + 1 },
          summary: `malformed:${id}:INVALID_INPUT`,
        };
      }
      if (event.type === "oversized") {
        const id = controls.ids.next("frame");
        const reader = new FrameReader<"client">("client", maxFrameBytes);
        expectProtocolError(
          () => reader.push(Buffer.alloc(maxFrameBytes + 2, 0x78)),
          "INVALID_INPUT",
        );
        return {
          state: { ...state, offendersRejected: state.offendersRejected + 1 },
          summary: `oversized:${id}:${maxFrameBytes + 2}:INVALID_INPUT`,
        };
      }
      if (event.type === "incompatible") {
        const id = controls.ids.next("frame");
        const raw = `${JSON.stringify({
          v: 2, id, kind: "command", method: "daemon.status", params: {},
        })}\n`;
        expectProtocolError(
          () => decodeFrame(Buffer.from(raw, "utf8"), "client", maxFrameBytes),
          "INCOMPATIBLE",
        );
        return {
          state: { ...state, offendersRejected: state.offendersRejected + 1 },
          summary: `incompatible:${id}:INCOMPATIBLE`,
        };
      }
      if (event.type === "slow") {
        const id = controls.ids.next("frame");
        const frame: EventFrame = {
          v: 1,
          kind: "event",
          sequence: 1,
          type: "test.event",
          timestamp: controls.clock.now().toISOString(),
          correlationId: id,
        };
        const bytes = encodeFrame(frame, "server", maxFrameBytes);
        const frames = Math.ceil(maxQueueBytes / bytes.length) +
          1 + controls.nextInt(4);
        const queueBytes = frames * bytes.length;
        const overflow = queueBytes > maxQueueBytes;
        const slow = state.clients.slow;
        if (!overflow || slow.queueBytes > maxQueueBytes) {
          return {
            state,
            summary: `slow:${id}:bytes-${queueBytes}`,
          };
        }
        const nextSlow = options.faultyQueue === true
          ? { open: true, queueBytes: slow.queueBytes + queueBytes }
          : { open: false, queueBytes: 0 };
        return {
          state: {
            ...state,
            clients: { ...state.clients, slow: nextSlow },
            offendersRejected: options.faultyQueue === true
              ? state.offendersRejected
              : state.offendersRejected + 1,
          },
          summary: `slow:${id}:overflow-${queueBytes}:${nextSlow.open ? "retained" : "disconnected"}`,
        };
      }
      if (event.type === "valid") {
        const id = controls.ids.next("req");
        const request = {
          v: 1, id, kind: "command", method: "daemon.status", params: {},
        } as const;
        const bytes = encodeFrame(request, "client", maxFrameBytes);
        const decoded = decodeFrame(bytes, "client", maxFrameBytes);
        if (decoded.method !== "daemon.status") {
          throw new Error("F04 simulation decoded the wrong request");
        }
        return {
          state: { ...state, validRequests: state.validRequests + 1 },
          summary: `valid:${id}:daemon.status`,
        };
      }
      throw new RangeError("Invalid protocol simulation event");
    },
  });
}

interface CommittedMutation {
  readonly payload: { readonly note: string; readonly count: number };
  readonly result: { readonly key: string; readonly count: number };
  readonly revision: number;
  readonly lastSequence: number;
}

interface StoreScenarioState {
  readonly store: Store;
  readonly clock: ReturnType<typeof createVirtualClock>;
  readonly committed: ReadonlyMap<string, CommittedMutation>;
  readonly actions: readonly ("commit" | "replay" | "conflict")[];
  readonly transitions: number;
}

export interface SeededStoreSnapshot {
  readonly revision: number;
  readonly lastSequence: number;
  readonly counter: string;
  readonly events: readonly {
    readonly sequence: number;
    readonly type: string;
    readonly correlationId: string;
    readonly timestamp: string;
  }[];
  readonly outbox: readonly {
    readonly sequence: number;
    readonly key: string;
    readonly kind: string;
    readonly status: string;
  }[];
  readonly receiptKeys: readonly string[];
}

export interface SeededStoreResult {
  readonly seed: number;
  readonly status: "done" | "blocked" | "step-limit";
  readonly steps: number;
  readonly actions: readonly ("commit" | "replay" | "conflict")[];
  readonly snapshot: SeededStoreSnapshot;
  readonly trace: readonly ReplayTraceEntry[];
}

export interface SeededStoreOptions {
  readonly seed: number;
  readonly steps?: number;
}

function buildSnapshot(state: StoreScenarioState): SeededStoreSnapshot {
  const health = state.store.health();
  const events = state.store.readEvents(0, 500).events;
  const outbox = state.store.listOutbox(500);
  return {
    revision: health.revision,
    lastSequence: health.lastSequence,
    counter: state.store.getMetadata("counter") ?? "",
    events: events.map((event) => ({
      sequence: event.sequence,
      type: event.type,
      correlationId: event.correlationId,
      timestamp: event.timestamp,
    })),
    outbox: outbox.map((intent) => ({
      sequence: intent.sequence,
      key: intent.key,
      kind: intent.kind,
      status: intent.status,
    })),
    receiptKeys: [...state.committed.keys()],
  };
}

/** Invariant oracle for durable ledger snapshots; also used as a negative control target. */
export function assertLedgerSnapshot(snapshot: SeededStoreSnapshot): void {
  if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0) {
    throw new Error("Ledger invariant: invalid revision");
  }
  if (snapshot.lastSequence !== snapshot.revision) {
    throw new Error("Ledger invariant: last sequence mismatch");
  }
  if (snapshot.events.length !== snapshot.revision) {
    throw new Error("Ledger invariant: event count mismatch");
  }
  if (snapshot.receiptKeys.length !== snapshot.revision) {
    throw new Error("Ledger invariant: receipt count mismatch");
  }
  if (snapshot.counter !== String(snapshot.revision)) {
    throw new Error("Ledger invariant: metadata counter mismatch");
  }
  const seenKeys = new Set<string>();
  for (let index = 0; index < snapshot.events.length; index += 1) {
    const event = snapshot.events[index]!;
    if (event.sequence !== index + 1) {
      throw new Error("Ledger invariant: non-contiguous event sequence");
    }
    if (event.type !== "sim.committed") {
      throw new Error("Ledger invariant: unexpected event type");
    }
    if (event.correlationId !== snapshot.receiptKeys[index]) {
      throw new Error("Ledger invariant: event and receipt order mismatch");
    }
    if (seenKeys.has(event.correlationId)) {
      throw new Error("Ledger invariant: duplicate logical effect");
    }
    seenKeys.add(event.correlationId);
    if (Number.isNaN(Date.parse(event.timestamp))) {
      throw new Error("Ledger invariant: invalid event timestamp");
    }
  }
  if (snapshot.outbox.length !== snapshot.revision) {
    throw new Error("Ledger invariant: outbox count mismatch");
  }
  const effectKeys = new Set<string>();
  for (let index = 0; index < snapshot.outbox.length; index += 1) {
    const intent = snapshot.outbox[index]!;
    if (intent.sequence !== index + 1) {
      throw new Error("Ledger invariant: non-contiguous outbox sequence");
    }
    if (intent.key !== `effect:${snapshot.receiptKeys[index]}`) {
      throw new Error("Ledger invariant: outbox intent mismatch");
    }
    if (intent.kind !== "sim.effect" || intent.status !== "pending") {
      throw new Error("Ledger invariant: unexpected outbox state");
    }
    if (effectKeys.has(intent.key)) {
      throw new Error("Ledger invariant: duplicate outbox key");
    }
    effectKeys.add(intent.key);
  }
}

function verifyStoreInvariants(state: StoreScenarioState): void {
  const snapshot = buildSnapshot(state);
  assertLedgerSnapshot(snapshot);
  if (state.transitions !== snapshot.revision) {
    throw new Error("Seeded invariant: transition count mismatch");
  }
  for (const [key, expected] of state.committed) {
    const receipt = state.store.readReceipt<JsonValue>("sim", key);
    if (receipt === undefined) {
      throw new Error("Seeded invariant: lost receipt");
    }
    if (
      JSON.stringify(receipt.result) !== JSON.stringify(expected.result) ||
      receipt.revision !== expected.revision ||
      receipt.lastSequence !== expected.lastSequence
    ) {
      throw new Error("Seeded invariant: receipt changed across replay");
    }
  }
}

/** Replays a seeded command history against the real durable store with a virtual clock. */
export function runSeededStoreHistory(options: SeededStoreOptions): SeededStoreResult {
  const seed = options.seed;
  const steps = options.steps ?? 18;
  if (!Number.isSafeInteger(steps) || steps < 1 || steps > 100) {
    throw new RangeError("Seeded history steps must be between 1 and 100");
  }
  const ids = createSeededIds(seed);
  const clock = createVirtualClock({ start: "2026-02-01T00:00:00.000Z" });
  const home = createTestHome("looper-sim-");
  let store: Store | undefined;
  try {
    store = openStore(home.home, { clock: () => clock.now() });
    const initial: StoreScenarioState = {
      store,
      clock,
      committed: new Map(),
      actions: [],
      transitions: 0,
    };
    const result = runEventInterpreter<StoreScenarioState>({
      seed,
      maxSteps: steps,
      clock,
      ids,
      initialState: initial,
      initialEvents: Array.from({ length: steps }, () => ({ type: "command" })),
      verify: (state) => verifyStoreInvariants(state),
      interpret(state, event, controls) {
        if (event.type !== "command") {
          throw new RangeError("Invalid seeded store event");
        }
        const keys = [...state.committed.keys()];
        let choice = controls.nextInt(3);
        if (keys.length === 0) choice = 0;
        if (choice === 0) {
          const key = controls.ids.next("key");
          const count = state.committed.size + 1;
          const payload = { note: controls.ids.next("note"), count };
          const expectedRevision = state.store.health().revision;
          let transitions = state.transitions;
          const applied: ApplyResult<{ key: string; count: number }> = state.store.applyOnce(
            "sim",
            key,
            payload,
            (context) => {
              context.expectRevision(expectedRevision);
              const current = Number(context.getMetadata("counter") ?? "0");
              const next = current + 1;
              context.setMetadata("counter", String(next));
              context.emit({
                type: "sim.committed",
                correlationId: key,
                data: { key },
              });
              context.enqueue({
                key: `effect:${key}`,
                kind: "sim.effect",
                payload: { key },
              });
              transitions += 1;
              return { key, count: next };
            },
          );
          if (applied.replayed) {
            throw new Error("Seeded invariant: fresh key replayed");
          }
          const nextCommitted = new Map(state.committed);
          nextCommitted.set(key, {
            payload,
            result: applied.result,
            revision: applied.revision,
            lastSequence: applied.lastSequence,
          });
          state.clock.advance(1000);
          return {
            state: {
              ...state,
              committed: nextCommitted,
              actions: [...state.actions, "commit"],
              transitions,
            },
            summary: `commit:${key}:r${applied.revision}`,
          };
        }
        if (choice === 1) {
          const key = keys[controls.nextInt(keys.length)]!;
          const entry = state.committed.get(key)!;
          const reordered = { count: entry.payload.count, note: entry.payload.note };
          const replayed: ApplyResult<{ key: string; count: number }> = state.store.applyOnce(
            "sim",
            key,
            reordered,
            () => {
              throw new Error("Seeded invariant: replay ran the transition");
            },
          );
          if (
            !replayed.replayed ||
            JSON.stringify(replayed.result) !== JSON.stringify(entry.result) ||
            replayed.revision !== entry.revision
          ) {
            throw new Error("Seeded invariant: replay result changed");
          }
          state.clock.advance(1000);
          return {
            state: {
              ...state,
              actions: [...state.actions, "replay"],
            },
            summary: `replay:${key}:r${replayed.revision}`,
          };
        }
        const key = keys[controls.nextInt(keys.length)]!;
        const conflict = { note: controls.ids.next("conflict"), count: 999 };
        let rejected = false;
        try {
          state.store.applyOnce("sim", key, conflict, () => {
            throw new Error("Seeded invariant: conflict ran the transition");
          });
        } catch (error) {
          if (error instanceof StoreError && error.code === "CONFLICT") rejected = true;
          else throw error;
        }
        if (!rejected) {
          throw new Error("Seeded invariant: conflicting payload was accepted");
        }
        state.clock.advance(1000);
        return {
          state: {
            ...state,
            actions: [...state.actions, "conflict"],
          },
          summary: `conflict:${key}:CONFLICT`,
        };
      },
    });
    const snapshot = buildSnapshot(result.state);
    assertLedgerSnapshot(snapshot);
    return {
      seed,
      status: result.status,
      steps: result.steps,
      actions: result.state.actions,
      snapshot,
      trace: result.trace,
    };
  } finally {
    if (store !== undefined) {
      try {
        store.close();
      } catch {
        // Preserve the original failure while still removing the temporary home.
      }
    }
    home.dispose();
  }
}

export type StorageFixtureMode = "commit-after" | "commit-before" | "migration-after";

export interface FixtureHome {
  readonly root: string;
  readonly userHome: string;
  readonly home: string;
}

export interface StorageFixtureConfig {
  readonly home: string;
  readonly mode: StorageFixtureMode;
  readonly scope: string;
  readonly key: string;
  readonly expectedRevision: number;
}

export interface StorageFixtureBarrier {
  readonly stage: "afterCommit" | "beforeCommit" | "migration-after";
  readonly scope?: string;
  readonly key?: string;
  readonly revision?: number;
  readonly lastSequence?: number;
  readonly events?: number;
  readonly intents?: number;
  readonly version?: number;
  readonly name?: string;
}

export interface FixtureExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface StorageFixture {
  readonly child: ChildProcess;
  readonly barrier: Promise<StorageFixtureBarrier>;
  readonly exited: Promise<FixtureExit>;
  stderr(): string;
  kill(): Promise<FixtureExit>;
  dispose(): Promise<void>;
}

const MAX_FIXTURE_LINE_BYTES = 4096;
const MAX_FIXTURE_STDERR_BYTES = 4096;
const FIXTURE_ID = /^[a-zA-Z0-9._:-]{1,128}$/;
const DAEMON_DIST_URL = new URL("../../packages/daemon/dist/index.js", import.meta.url).href;

const FIXTURE_SCRIPT = `
import { readSync, writeSync } from "node:fs";
const buffer = Buffer.alloc(4097);
let length = 0;
while (length < buffer.length) {
  const count = readSync(0, buffer, length, buffer.length - length, null);
  if (count === 0) break;
  length += count;
}
if (length === 0 || length > 4096) throw new Error("Invalid fixture config");
const raw = buffer.subarray(0, length).toString("utf8");
const config = JSON.parse(raw);
const keys = Object.keys(config).sort().join(",");
if (keys !== "expectedRevision,home,key,mode,scope") throw new Error("Invalid fixture config");
if (typeof config.home !== "string" || !config.home.startsWith("/") ||
    config.home.includes("\\0")) throw new Error("Invalid fixture home");
if (!["commit-after", "commit-before", "migration-after"].includes(config.mode)) {
  throw new Error("Invalid fixture mode");
}
const id = /^[a-zA-Z0-9._:-]{1,128}$/;
if (typeof config.scope !== "string" || !id.test(config.scope) ||
    typeof config.key !== "string" || !id.test(config.key)) {
  throw new Error("Invalid fixture identifiers");
}
if (!Number.isSafeInteger(config.expectedRevision) || config.expectedRevision < 0) {
  throw new Error("Invalid fixture revision");
}
const daemon = await import(${JSON.stringify(DAEMON_DIST_URL)});
const barrier = (payload) => {
  writeSync(1, JSON.stringify({ event: "fixture.barrier", ...payload }) + "\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
if (config.mode === "migration-after") {
  const nextVersion = daemon.STORE_SCHEMA_VERSION + 1;
  const migration = {
    version: nextVersion,
    name: "chaos-marker",
    up(db) {
      db.exec("CREATE TABLE chaos_marker (id INTEGER PRIMARY KEY) STRICT");
    },
  };
  daemon.openStore(config.home, {
    clock: () => new Date(0),
    migrations: [...daemon.STORE_MIGRATIONS, migration],
    faults: {
      migration: (info) => {
        if (info.version === nextVersion && info.stage === "after") {
          barrier({ stage: "migration-after", version: info.version, name: info.name });
        }
      },
    },
  });
} else {
  const store = daemon.openStore(config.home, {
    clock: () => new Date(0),
    faults: {
      afterCommit: (info) => {
        if (config.mode === "commit-after") {
          barrier({
            stage: "afterCommit", scope: info.scope, key: info.key,
            revision: info.revision, lastSequence: info.lastSequence,
            events: info.events, intents: info.intents,
          });
        }
      },
      beforeCommit: (info) => {
        if (config.mode === "commit-before") {
          barrier({
            stage: "beforeCommit", scope: info.scope, key: info.key,
            revision: info.revision, lastSequence: info.lastSequence,
            events: info.events, intents: info.intents,
          });
        }
      },
    },
  });
  store.applyOnce(config.scope, config.key, { expectedRevision: config.expectedRevision }, (ctx) => {
    ctx.expectRevision(config.expectedRevision);
    const current = Number(ctx.getMetadata("counter") ?? "0");
    const next = current + 1;
    ctx.setMetadata("counter", String(next));
    ctx.emit({ type: "test.fixture.committed", correlationId: config.key, data: { next } });
    ctx.enqueue({
      key: \`effect:\${config.key}\`,
      kind: "test.effect",
      payload: { key: config.key },
    });
    return { key: config.key, count: next };
  });
  store.close();
}
`;

function validateFixtureBarrier(value: unknown): StorageFixtureBarrier {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid fixture barrier message");
  }
  const record = value as Record<string, unknown>;
  if (record.event !== "fixture.barrier") {
    throw new Error("Invalid fixture barrier event");
  }
  const stage = record.stage;
  const keysAllowed = new Set(["event", "stage"]);
  if (stage === "migration-after") {
    for (const key of ["version", "name"]) keysAllowed.add(key);
    const nextVersion = STORE_SCHEMA_VERSION + 1;
    if (
      record.version !== nextVersion || record.name !== "chaos-marker" ||
      Object.keys(record).length !== keysAllowed.size
    ) {
      throw new Error("Invalid fixture migration barrier");
    }
    return { stage, version: nextVersion, name: "chaos-marker" };
  }
  if (stage !== "afterCommit" && stage !== "beforeCommit") {
    throw new Error("Invalid fixture barrier stage");
  }
  for (const key of ["scope", "key", "revision", "lastSequence", "events", "intents"]) {
    keysAllowed.add(key);
  }
  if (Object.keys(record).length !== keysAllowed.size) {
    throw new Error("Invalid fixture commit barrier");
  }
  if (
    typeof record.scope !== "string" || !FIXTURE_ID.test(record.scope) ||
    typeof record.key !== "string" || !FIXTURE_ID.test(record.key)
  ) {
    throw new Error("Invalid fixture barrier identifiers");
  }
  for (const field of ["revision", "lastSequence", "events", "intents"] as const) {
    const number = record[field];
    if (!Number.isSafeInteger(number) || (number as number) < 0 || (number as number) > 1_000_000) {
      throw new Error("Invalid fixture barrier number");
    }
  }
  return {
    stage,
    scope: record.scope,
    key: record.key,
    revision: record.revision as number,
    lastSequence: record.lastSequence as number,
    events: record.events as number,
    intents: record.intents as number,
  };
}

/** Spawns a real bounded storage fixture subprocess with sanitized environment. */
export function spawnStorageFixture(
  home: FixtureHome,
  options: { readonly mode: StorageFixtureMode; readonly scope: string; readonly key: string; readonly expectedRevision: number },
): StorageFixture {
  const config: StorageFixtureConfig = {
    home: home.home,
    mode: options.mode,
    scope: options.scope,
    key: options.key,
    expectedRevision: options.expectedRevision,
  };
  const serialized = JSON.stringify(config);
  if (Buffer.byteLength(serialized, "utf8") > MAX_FIXTURE_LINE_BYTES) {
    throw new RangeError("Fixture configuration is too large");
  }
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", FIXTURE_SCRIPT],
    {
      cwd: home.root,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home.userHome,
        TMPDIR: "/tmp",
        LANG: "C",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const barrier = deferred<StorageFixtureBarrier>();
  let barrierSettled = false;
  let stderr = "";
  let lineBuffer = Buffer.alloc(0);
  let stdoutLines = 0;
  const exited = new Promise<FixtureExit>((resolve) => {
    let done = false;
    const finish = (result: FixtureExit): void => {
      if (done) return;
      done = true;
      if (!barrierSettled) {
        barrierSettled = true;
        barrier.reject(new Error(
          `Storage fixture exited before barrier (code=${result.code ?? "null"}, signal=${result.signal ?? "null"}): ${stderr}`,
        ));
      }
      resolve(result);
    };
    child.once("close", (code, signal) => finish({ code, signal }));
    child.once("error", () => finish({ code: null, signal: null }));
  });
  const failBarrier = (message: string): void => {
    if (barrierSettled) return;
    barrierSettled = true;
    barrier.reject(new Error(message));
  };
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    if (stderr.length < MAX_FIXTURE_STDERR_BYTES) {
      stderr += chunk.slice(0, MAX_FIXTURE_STDERR_BYTES - stderr.length);
    }
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    if (barrierSettled) return;
    if (lineBuffer.length + chunk.length > MAX_FIXTURE_LINE_BYTES + 1) {
      failBarrier("Storage fixture IPC line exceeded bound");
      return;
    }
    lineBuffer = Buffer.concat([lineBuffer, chunk]);
    while (!barrierSettled) {
      const newline = lineBuffer.indexOf(10);
      if (newline === -1) break;
      const line = lineBuffer.subarray(0, newline).toString("utf8");
      lineBuffer = lineBuffer.subarray(newline + 1);
      stdoutLines += 1;
      if (stdoutLines > 1) {
        failBarrier("Storage fixture sent too many IPC lines");
        break;
      }
      try {
        const parsed: unknown = JSON.parse(line);
        const message = validateFixtureBarrier(parsed);
        barrierSettled = true;
        barrier.resolve(message);
      } catch (error) {
        failBarrier(error instanceof Error ? error.message : "Invalid storage fixture message");
      }
    }
  });
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(serialized);
  barrier.promise.catch(() => undefined);
  const fixture: StorageFixture = {
    child,
    barrier: barrier.promise,
    exited,
    stderr: () => stderr,
    async kill(): Promise<FixtureExit> {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // The process may have exited between the check and the signal.
        }
      }
      return await exited;
    },
    async dispose(): Promise<void> {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Cleanup is best effort after a failed assertion.
        }
      }
      await exited;
    },
  };
  return fixture;
}
