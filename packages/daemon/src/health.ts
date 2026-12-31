import { readFileSync } from "node:fs";
import type { DaemonStatus, Installation } from "@looper/protocol";
import type { StoreHealth } from "./storage/database.js";

export type DaemonHealth = DaemonStatus;
export type RecoveryStage = DaemonStatus["recoveryStage"];

function readDaemonVersion(): string {
  const raw: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Invalid daemon package manifest");
  }
  const version = (raw as { version?: unknown }).version;
  if (typeof version !== "string" || version.length < 1 || version.length > 128) {
    throw new Error("Invalid daemon version");
  }
  return version;
}

export const DAEMON_VERSION = readDaemonVersion();

export interface DaemonIdentity {
  readonly version: string;
  readonly installation: Installation;
  readonly home: string;
}

/** Single source of truth for daemon health and readiness transitions. */
export class HealthMonitor {
  private stage: RecoveryStage = "starting";
  private observed: Pick<StoreHealth, "schemaVersion" | "revision" | "lastSequence"> = {
    schemaVersion: 0,
    revision: 0,
    lastSequence: 0,
  };

  constructor(private readonly identity: DaemonIdentity) {}

  setStage(stage: RecoveryStage): void {
    this.stage = stage;
  }

  observe(health: StoreHealth): void {
    this.observed = {
      schemaVersion: health.schemaVersion,
      revision: health.revision,
      lastSequence: health.lastSequence,
    };
  }

  snapshot(): DaemonStatus {
    return {
      version: this.identity.version,
      installation: { ...this.identity.installation },
      home: this.identity.home,
      schemaVersion: this.observed.schemaVersion,
      recoveryStage: this.stage,
      ready: this.stage === "ready",
      revision: this.observed.revision,
      lastSequence: this.observed.lastSequence,
    };
  }
}
