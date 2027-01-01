/**
 * CCTP outcome latency, split at the boundary between Circle and us.
 *
 * Time from source finality to attestation is Circle's work. Time from attestation to a verified
 * destination payout is our own proof pipeline. One number spanning both hides a slow attestation
 * behind a fast verifier, and vice versa, so the two intervals are sampled and summarized
 * separately from the same stored observations.
 *
 * A sample is a number and nothing else. Transfer ids, nonces, digests, transaction hashes and
 * provider diagnostics never enter a metric: there is no per-transfer label to enumerate and no
 * identifier to leak through a dashboard.
 */
import { RouteKind } from "@hyperion/protocol";

import type { Queryable } from "../../db/pool.js";
import { timestampOrNull } from "../../db/rows.js";

/** Kept small and fixed: a metrics snapshot must not grow with transfer volume. */
export const CCTP_OUTCOME_LATENCY_SAMPLE_CAPACITY = 256;
/** A metrics read never turns a large table into a large response or a large in-memory array. */
export const MAX_CCTP_OUTCOME_OBSERVATIONS = 4096;

export interface CctpOutcomeObservation {
  /** The source burn's finalized block time, as recorded by the chain watcher. */
  readonly sourceFinalAt: Date | null;
  /** When Circle's attestation became available, when it did. */
  readonly attestedAt: Date | null;
  /** When the destination proof was verified, when it was. */
  readonly destinationVerifiedAt: Date | null;
}

export interface CctpLatencySummary {
  /** Every usable interval seen since this process started, including evicted samples. */
  readonly count: number;
  /** Intervals currently held for percentiles. */
  readonly samples: number;
  readonly minMs: number;
  readonly avgMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
}

export interface CctpOutcomeLatencySnapshot {
  readonly sourceFinalToAttestation: CctpLatencySummary;
  readonly destinationVerification: CctpLatencySummary;
  /** Observations that could not yield either interval, e.g. a still-pending transfer. */
  readonly unpairedObservations: number;
}

class LatencyRing {
  private readonly values: number[];
  private cursor = 0;
  private filled = 0;
  private total = 0;

  constructor(private readonly capacity: number) {
    this.values = new Array<number>(capacity).fill(0);
  }

  record(durationMs: number): void {
    this.values[this.cursor] = durationMs;
    this.cursor = (this.cursor + 1) % this.capacity;
    if (this.filled < this.capacity) this.filled += 1;
    this.total += 1;
  }

  summary(): CctpLatencySummary {
    if (this.filled === 0) return emptySummary(this.total);
    const sorted = this.values.slice(0, this.filled).sort((a, b) => a - b);
    let sum = 0;
    for (const value of sorted) sum += value;
    return {
      count: this.total,
      samples: sorted.length,
      minMs: round(sorted[0] ?? 0),
      avgMs: round(sum / sorted.length),
      p50Ms: round(percentile(sorted, 0.5)),
      p95Ms: round(percentile(sorted, 0.95)),
      maxMs: round(sorted[sorted.length - 1] ?? 0),
    };
  }
}

function emptySummary(count = 0): CctpLatencySummary {
  return { count, samples: 0, minMs: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
}

/** A missing timestamp is not a zero-latency observation, and clock skew is not a fast transfer. */
function elapsed(from: Date | null, to: Date | null): number | null {
  if (!(from instanceof Date) || !(to instanceof Date)) return null;
  const start = from.getTime();
  const end = to.getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.ceil(sorted.length * fraction) - 1;
  return sorted[Math.max(0, Math.min(index, sorted.length - 1))] ?? 0;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Accumulates both intervals without ever retaining an observation identifier. */
export class CctpOutcomeLatency {
  private readonly sourceFinalToAttestationRing = new LatencyRing(
    CCTP_OUTCOME_LATENCY_SAMPLE_CAPACITY,
  );
  private readonly destinationVerificationRing = new LatencyRing(
    CCTP_OUTCOME_LATENCY_SAMPLE_CAPACITY,
  );
  private unpaired = 0;

  record(observation: CctpOutcomeObservation): void {
    const attestationMs = elapsed(observation.sourceFinalAt, observation.attestedAt);
    const destinationMs = elapsed(observation.attestedAt, observation.destinationVerifiedAt);
    if (attestationMs === null && destinationMs === null) {
      this.unpaired += 1;
      return;
    }
    // Each ring is fed only from its own pair of timestamps. A transfer with a destination
    // observation but no usable source timestamp still contributes to destination verification.
    if (attestationMs !== null) this.sourceFinalToAttestationRing.record(attestationMs);
    if (destinationMs !== null) this.destinationVerificationRing.record(destinationMs);
  }

  recordAll(observations: readonly CctpOutcomeObservation[]): void {
    for (const observation of observations.slice(0, MAX_CCTP_OUTCOME_OBSERVATIONS)) {
      this.record(observation);
    }
  }

  snapshot(): CctpOutcomeLatencySnapshot {
    return {
      sourceFinalToAttestation: this.sourceFinalToAttestationRing.summary(),
      destinationVerification: this.destinationVerificationRing.summary(),
      unpairedObservations: this.unpaired,
    };
  }
}

export function emptyCctpOutcomeLatency(): CctpOutcomeLatencySnapshot {
  return new CctpOutcomeLatency().snapshot();
}

/**
 * Read the stored observations behind both intervals.
 *
 * `outbound_transfer.observed_at` is the finalized source block's timestamp; the attestation and
 * proof timestamps are what the backend recorded when each stage completed. Only timestamps cross
 * into the telemetry, so the SQL result is reduced to those three columns before aggregation.
 */
export async function readCctpOutcomeLatency(db: Queryable): Promise<CctpOutcomeLatencySnapshot> {
  const { rows } = await db.query(
    `/* cctp_outcome_latency */
     SELECT t.observed_at AS source_final_at,
            a.attested_at,
            e.verified_at AS destination_verified_at
       FROM rail_attestation a
       JOIN outbound_transfer t ON t.id = a.transfer_id
       LEFT JOIN cctp_delivery_evidence e
         ON e.transfer_id = a.transfer_id AND e.status = 'canonical'
      WHERE a.route = $1 AND a.attested_at IS NOT NULL
      ORDER BY a.attested_at DESC
      LIMIT $2`,
    [RouteKind.Cctp, MAX_CCTP_OUTCOME_OBSERVATIONS],
  );
  const telemetry = new CctpOutcomeLatency();
  telemetry.recordAll(
    rows.map((row) => ({
      sourceFinalAt: timestampOrNull(row, "source_final_at"),
      attestedAt: timestampOrNull(row, "attested_at"),
      destinationVerifiedAt: timestampOrNull(row, "destination_verified_at"),
    })),
  );
  return telemetry.snapshot();
}
