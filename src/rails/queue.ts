/**
 * Choosing which transfers to ask a rail about next.
 *
 * One query, and the shape of it is the whole design. A transfer needs looking at when it has left
 * one chain and has not arrived on the other, which is two conditions the schema expresses in two
 * different tables: no `rail_attestation` row yet, or one that is still `pending` or `attested`.
 * A `LEFT JOIN` covers both without a union, and the ordering matches the partial index over
 * persisted retry times.
 *
 * The `delivered` column is the part worth reading twice. It is computed from our own
 * `inbound_delivery` table rather than from a rail, because an inbound row means the money arrived
 * and that is a stronger claim than any rail's opinion about whether it will. A transfer that has
 * arrived is settled without spending a request on it, which on a busy day is most of them.
 */
import { randomUUID } from "node:crypto";

import type { Queryable } from "../db/pool.js";
import { bigintOf, integer, text, textOrNull } from "../db/rows.js";
import {
  RailLeaseLostError,
  type AttestationStatus,
  type PendingTransfer,
  type RailWorkLease,
} from "./types.js";

export {
  BacklogValidationError,
  formatBacklogReportText,
  inspectRailBacklog,
  type InspectRailBacklogOptions,
} from "./backlog.js";

export {
  compareRailSnapshots,
  formatRailSnapshotComparisonText,
  type CountDelta,
  type NullableDelta,
  type RailSnapshotComparison,
  type SnapshotThresholdMismatch,
} from "./handoff.js";

export {
  forecastQueueCapacity,
  formatQueueCapacityForecastText,
  type QueueCapacityForecast,
  type QueueCapacityForecastOptions,
  type ThroughputSample,
} from "./forecast.js";

export { requeueTerminalTransfer } from "./requeue.js";

const STATUSES: readonly string[] = ["pending", "attested", "delivered", "failed", "expired"];

export interface QueueQuery {
  readonly route: number;
  readonly limit: number;
  readonly now: Date;
  /** Only inside the transaction that processes and writes this transfer. */
  readonly lock?: boolean;
  readonly excludedTransferIds?: readonly bigint[];
  /** Destinations that have already used their share of the current pass. */
  readonly excludedDestinationChains?: readonly string[];
  readonly onlyTransferId?: bigint;
  /** Alternate between new (never checked) and existing work when scheduling a pass. */
  readonly scheduleBucket?: 0 | 1;
  /**
   * Skip transfers checked more recently than this.
   *
   * Without it a single stuck transfer at the front of the ordering is re-checked on every tick
   * and the rest of the queue never gets a turn.
   */
  readonly notCheckedSince: Date;
  /** Give up on a transfer after this many consecutive failures, and stop polling it. */
  readonly maxCheckFailures: number;
  readonly signal?: AbortSignal;
}

export interface ClaimedRailTransfer {
  readonly transfer: PendingTransfer;
  readonly lease: RailWorkLease;
}

/** Select and claim one due transfer. The caller must run this inside a transaction. */
export async function claimPendingForRail(
  db: Queryable,
  query: QueueQuery,
  ownerId: string,
  leaseDurationMs: number,
): Promise<ClaimedRailTransfer | null> {
  const transfer = (
    await pendingForRail(db, {
      ...query,
      limit: 1,
      lock: true,
    })
  )[0];
  if (transfer === undefined) return null;

  const lease: RailWorkLease = {
    transferId: transfer.transferId,
    ownerId,
    token: randomUUID(),
  };
  const { rowCount } = await db.query(
    `INSERT INTO rail_work_lease
       (transfer_id, owner_id, lease_token, lease_until, updated_at)
     VALUES ($1, $2, $3, clock_timestamp() + ($4 * INTERVAL '1 millisecond'), clock_timestamp())
     ON CONFLICT (transfer_id) DO UPDATE
       SET owner_id = EXCLUDED.owner_id,
           lease_token = EXCLUDED.lease_token,
           lease_until = EXCLUDED.lease_until,
           updated_at = EXCLUDED.updated_at
       WHERE rail_work_lease.lease_until <= clock_timestamp()
     RETURNING transfer_id`,
    [transfer.transferId.toString(), lease.ownerId, lease.token, leaseDurationMs],
  );
  return rowCount === 0 ? null : { transfer, lease };
}

/** Extend a still-live claim. The row lock fences competing claims until the caller commits. */
export async function renewRailWorkLease(
  db: Queryable,
  lease: RailWorkLease,
  leaseDurationMs: number,
): Promise<void> {
  const { rowCount } = await db.query(
    `UPDATE rail_work_lease
        SET lease_until = clock_timestamp() + ($4 * INTERVAL '1 millisecond'),
            updated_at = clock_timestamp()
      WHERE transfer_id = $1
        AND owner_id = $2
        AND lease_token = $3
        AND lease_until > clock_timestamp()
     RETURNING transfer_id`,
    [lease.transferId.toString(), lease.ownerId, lease.token, leaseDurationMs],
  );
  if (rowCount === 0) throw new RailLeaseLostError(lease.transferId);
}

export async function releaseRailWorkLease(db: Queryable, lease: RailWorkLease): Promise<void> {
  await db.query(
    `DELETE FROM rail_work_lease
      WHERE transfer_id = $1 AND owner_id = $2 AND lease_token = $3`,
    [lease.transferId.toString(), lease.ownerId, lease.token],
  );
}

export async function releaseRailWorkLeases(db: Queryable, ownerId: string): Promise<void> {
  await db.query("DELETE FROM rail_work_lease WHERE owner_id = $1", [ownerId]);
}

export async function pendingForRail(
  db: Queryable,
  query: QueueQuery,
): Promise<readonly PendingTransfer[]> {
  query.signal?.throwIfAborted();
  const { rows } = await db.query(
    `SELECT t.id,
            t.route,
            t.origin_chain,
            t.destination_chain,
            t.nonce,
            t.origin_tx,
            a.status,
            COALESCE(a.check_failures, 0) AS check_failures,
            COALESCE(a.retry_attempts, 0) AS retry_attempts,
            EXISTS (
              SELECT 1 FROM inbound_delivery d
               WHERE d.delivered = true
                 AND d.destination_chain = t.destination_chain
                 AND d.route = t.route
                 AND d.source_chain = t.origin_chain
                 AND d.source_nonce = t.nonce
      AND (d.source_transfer_id = t.id OR (d.source_transfer_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM outbound_transfer other
         WHERE other.origin_chain = t.origin_chain AND other.nonce = t.nonce
           AND other.id <> t.id
      )))
                 AND d.recipient = CASE
                   WHEN t.destination ~ '^0x0{24}[0-9a-fA-F]{40}$'
                     THEN lower('0x' || right(t.destination, 40))
                   WHEN t.destination ~ '^0x[0-9a-fA-F]{40}$' THEN lower(t.destination)
                   ELSE t.destination END
            ) AS delivered
       FROM outbound_transfer t
       LEFT JOIN rail_attestation a ON a.transfer_id = t.id
      WHERE t.route = $1
        AND NOT EXISTS (
          SELECT 1 FROM rail_work_lease l
           WHERE l.transfer_id = t.id
             AND l.lease_until > clock_timestamp()
        )
        AND NOT (t.id = ANY($6::bigint[]))
        AND NOT (t.destination_chain = ANY($8::text[]))
        AND ($7::bigint IS NULL OR t.id = $7)
        AND (a.transfer_id IS NULL OR a.status IN ('pending', 'attested'))
        AND COALESCE(a.check_failures, 0) < $2
        AND a.retry_class IS DISTINCT FROM 'permanent'
        AND a.retry_class IS DISTINCT FROM 'exhausted'
        AND (
          (a.next_attempt_at IS NOT NULL AND a.next_attempt_at <= $3)
          OR
          (a.next_attempt_at IS NULL AND
            (a.last_checked_at IS NULL OR a.last_checked_at < $4))
        )
      ORDER BY
        CASE
          WHEN $9::integer IS NULL THEN 0
          WHEN $9::integer = 0 AND a.last_checked_at IS NULL THEN 0
          WHEN $9::integer = 1 AND a.last_checked_at IS NOT NULL THEN 0
          ELSE 1
        END,
        a.next_attempt_at NULLS FIRST,
        a.last_checked_at NULLS FIRST,
        t.id
      LIMIT $5
      ${query.lock === true ? "FOR UPDATE OF t SKIP LOCKED" : ""}`,
    [
      query.route,
      query.maxCheckFailures,
      query.now,
      query.notCheckedSince,
      query.limit,
      (query.excludedTransferIds ?? []).map(String),
      query.onlyTransferId?.toString() ?? null,
      query.excludedDestinationChains ?? [],
      query.scheduleBucket ?? null,
    ],
    { workload: "rails", ...(query.signal === undefined ? {} : { signal: query.signal }) },
  );

  return rows.map((row) => mapPendingRow(row));
}

/** Fetch one active transfer for an operator-requested immediate re-evaluation. */
export async function pendingTransferById(
  db: Queryable,
  route: number,
  transferId: bigint,
  maxCheckFailures = 5,
  signal?: AbortSignal,
): Promise<PendingTransfer | null> {
  const now = new Date();
  const rows = await pendingForRail(db, {
    route,
    limit: 1,
    now,
    notCheckedSince: now,
    maxCheckFailures,
    onlyTransferId: transferId,
    lock: true,
    ...(signal === undefined ? {} : { signal }),
  });
  return rows[0] ?? null;
}

function mapPendingRow(row: Record<string, unknown>): PendingTransfer {
  return {
    transferId: bigintOf(row, "id"),
    route: integer(row, "route"),
    originChain: text(row, "origin_chain"),
    destinationChain: text(row, "destination_chain"),
    nonce: bigintOf(row, "nonce"),
    originTx: text(row, "origin_tx"),
    status: readStatus(row.status === undefined ? null : textOrNull(row, "status")),
    checkFailures: integer(row, "check_failures"),
    retryAttempts: integer(row, "retry_attempts"),
    delivered: row.delivered === true,
  };
}

/**
 * How many transfers are stuck on this rail, for readiness to report.
 *
 * Counted separately from the queue because the queue is capped at a batch and the interesting
 * number is the whole backlog: a hundred pending transfers and a batch of twenty means the poller
 * is five ticks behind, which is a different situation from twenty and a batch of twenty.
 */
export async function outstandingForRail(db: Queryable, route: number): Promise<number> {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n
       FROM outbound_transfer t
       LEFT JOIN rail_attestation a ON a.transfer_id = t.id
      WHERE t.route = $1
        AND (a.transfer_id IS NULL OR a.status IN ('pending', 'attested'))`,
    [route],
  );
  const row = rows[0];
  return row === undefined ? 0 : integer(row, "n");
}

/** A status the database holds, refused rather than widened if it is not one of the five. */
function readStatus(value: string | null): AttestationStatus | null {
  if (value === null) return null;
  if (!STATUSES.includes(value)) {
    // The column has a check constraint, so this means a migration added a state the code does
    // not know, and guessing which of the five it resembles would file a transfer under the wrong
    // one forever.
    throw new Error(`rail_attestation.status holds ${value}, which this build does not know`);
  }
  return value as AttestationStatus;
}
