import type { DatabaseSync } from "node:sqlite";
import { assertId, toSafeInt } from "./receipts.js";

export const WRITER_SLOT = "writer" as const;
export type LeaseSlot = typeof WRITER_SLOT;
export type LeaseStatus = "active" | "released" | "revoked";

export interface LeaseRecord {
  readonly leaseId: string;
  readonly loopId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly slot: LeaseSlot;
  readonly epoch: number;
  readonly status: LeaseStatus;
  readonly acquiredAt: string;
  readonly releasedAt?: string;
}

function mapLeaseRow(row: Record<string, unknown>): LeaseRecord {
  const status = String(row.status) as LeaseStatus;
  if (!["active", "released", "revoked"].includes(status)) {
    throw new Error("Stored lease status is invalid");
  }
  if (String(row.slot) !== WRITER_SLOT) throw new Error("Stored lease slot is invalid");
  const releasedAt = row.released_at;
  return {
    leaseId: String(row.lease_id),
    loopId: String(row.loop_id),
    taskId: String(row.task_id),
    attemptId: String(row.attempt_id),
    slot: WRITER_SLOT,
    epoch: toSafeInt(row.epoch, "lease epoch"),
    status,
    acquiredAt: String(row.acquired_at),
    ...(releasedAt === null || releasedAt === undefined
      ? {}
      : { releasedAt: String(releasedAt) }),
  };
}

export function insertLease(db: DatabaseSync, record: LeaseRecord): void {
  db.prepare(`
    INSERT INTO leases (
      lease_id, loop_id, task_id, attempt_id, slot, epoch, status,
      acquired_at, released_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.leaseId,
    record.loopId,
    record.taskId,
    record.attemptId,
    record.slot,
    record.epoch,
    record.status,
    record.acquiredAt,
    record.releasedAt ?? null,
  );
}

export function selectLease(db: DatabaseSync, leaseId: string): LeaseRecord | undefined {
  assertId(leaseId, "lease id");
  const row = db.prepare("SELECT * FROM leases WHERE lease_id = ?").get(leaseId);
  return row === undefined ? undefined : mapLeaseRow(row);
}

export function selectLeaseByAttempt(
  db: DatabaseSync,
  attemptId: string,
): LeaseRecord | undefined {
  assertId(attemptId, "attempt id");
  const row = db.prepare("SELECT * FROM leases WHERE attempt_id = ?").get(attemptId);
  return row === undefined ? undefined : mapLeaseRow(row);
}

export function selectActiveLease(db: DatabaseSync): LeaseRecord | undefined {
  const row = db.prepare(`
    SELECT * FROM leases WHERE status = 'active' ORDER BY epoch ASC, lease_id ASC LIMIT 1
  `).get();
  return row === undefined ? undefined : mapLeaseRow(row);
}

export function releaseLeaseRow(
  db: DatabaseSync,
  leaseId: string,
  releasedAt: string,
): void {
  assertId(leaseId, "lease id");
  const result = db.prepare(`
    UPDATE leases SET status = 'released', released_at = ?
    WHERE lease_id = ? AND status = 'active'
  `).run(releasedAt, leaseId);
  if (Number(result.changes) !== 1) throw new Error("Lease release did not match an active lease");
}

/** Transactionally fences an active lease so no stale generation can continue. */
export function revokeLeaseRow(
  db: DatabaseSync,
  leaseId: string,
  revokedAt: string,
): void {
  assertId(leaseId, "lease id");
  const result = db.prepare(`
    UPDATE leases SET status = 'revoked', released_at = ?
    WHERE lease_id = ? AND status = 'active'
  `).run(revokedAt, leaseId);
  if (Number(result.changes) !== 1) throw new Error("Lease revocation did not match an active lease");
}
