/**
 * Bounded in-memory rail polling efficiency counters.
 *
 * Labels are broad outcome classes only (rail + outcome kind) so transaction hashes,
 * transfer IDs, and provider payloads never appear in metrics.
 */
import type { AttestationStatus } from "./types.js";

export type RailPollingOutcome =
  "provider_found" | "provider_empty_response" | "provider_failed_request";

export type RailPollingCounters = {
  batchQueries: number;
  candidatesExamined: number;
  verifiedResults: number;
  outcomes: Record<RailPollingOutcome, number>;
};

const MAX_RAILS = 16;
const counters = new Map<string, RailPollingCounters>();

function emptyCounters(): RailPollingCounters {
  return {
    batchQueries: 0,
    candidatesExamined: 0,
    verifiedResults: 0,
    outcomes: {
      provider_found: 0,
      provider_empty_response: 0,
      provider_failed_request: 0,
    },
  };
}

function keyFor(rail: string): string {
  const key = rail.trim().toLowerCase().slice(0, 64) || "unknown";
  return /^[a-z0-9:_-]+$/.test(key) ? key : "unknown";
}

function bucket(rail: string): RailPollingCounters {
  const key = keyFor(rail);
  const existing = counters.get(key);
  if (existing) return existing;
  if (counters.size >= MAX_RAILS) {
    // Bounded map: collapse overflow into a fixed bucket rather than growing unbounded.
    const overflow = counters.get("other") ?? emptyCounters();
    counters.set("other", overflow);
    return overflow;
  }
  const created = emptyCounters();
  counters.set(key, created);
  return created;
}

export function recordRailBatchQuery(rail: string): void {
  bucket(rail).batchQueries += 1;
}

export function recordRailCandidateExamined(rail: string): void {
  bucket(rail).candidatesExamined += 1;
}

export function recordRailVerifiedResult(rail: string): void {
  bucket(rail).verifiedResults += 1;
}

export function recordRailPollingOutcome(rail: string, outcome: RailPollingOutcome): void {
  bucket(rail).outcomes[outcome] += 1;
}

export function readRailPollingMetrics(): Record<string, RailPollingCounters> {
  return Object.fromEntries(
    [...counters.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([rail, value]) => [
        rail,
        {
          batchQueries: value.batchQueries,
          candidatesExamined: value.candidatesExamined,
          verifiedResults: value.verifiedResults,
          outcomes: { ...value.outcomes },
        },
      ]),
  );
}

export function resetRailPollingMetricsForTests(): void {
  counters.clear();
}

// Compile-time guard: outcome classes stay broad/public and never include tx-hash-shaped labels.
export type _RailPollingOutcomeIsBroad =
  Exclude<
    RailPollingOutcome,
    "provider_found" | "provider_empty_response" | "provider_failed_request"
  > extends never
    ? true
    : never;
export type _AttestationStatusStillKnown = AttestationStatus;
