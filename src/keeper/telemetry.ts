/**
 * Bounded keeper job latency histograms (#480).
 *
 * Queue delay (time from enqueue to processing start) and execution time are tracked as two
 * separate histograms so waiting in Redis is not confused with work done by the job. Both use the
 * fixed job-name labels only. Job ids, signer keys and transaction hashes never become labels.
 */
import { performance } from "node:perf_hooks";

export const KEEPER_JOB_TELEMETRY_LABELS = ["ttl-bump", "claim-settlement"] as const;
export type KeeperJobTelemetryLabel = (typeof KEEPER_JOB_TELEMETRY_LABELS)[number];

export const KEEPER_QUEUE_DELAY_BUCKETS_MS = [
  10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000, 300_000,
] as const;

export const KEEPER_EXECUTION_BUCKETS_MS = [
  5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000, 120_000, 300_000,
] as const;

export interface HistogramBucket {
  /** Upper bound in milliseconds, inclusive. */
  readonly le: number;
  /** Cumulative observations at or below this bound. */
  readonly count: number;
}

export interface HistogramSnapshot {
  readonly count: number;
  readonly sumMs: number;
  readonly buckets: readonly HistogramBucket[];
}

export type KeeperHistogramByLabel = Readonly<Record<KeeperJobTelemetryLabel, HistogramSnapshot>>;

export interface KeeperJobTelemetrySnapshot {
  readonly queueDelayMs: KeeperHistogramByLabel;
  readonly executionMs: KeeperHistogramByLabel;
  /** Alias kept for callers that use the shorter name. */
  readonly queueDelay: KeeperHistogramByLabel;
  /** Alias kept for callers that use the shorter name. */
  readonly execution: KeeperHistogramByLabel;
}

class BoundedHistogram {
  private readonly counts: number[];
  private total = 0;
  private sum = 0;

  constructor(private readonly bounds: readonly number[]) {
    this.counts = new Array<number>(bounds.length).fill(0);
  }

  observe(durationMs: number): void {
    const value = Number.isFinite(durationMs) && durationMs >= 0 ? Math.floor(durationMs) : 0;
    this.total += 1;
    this.sum += value;
    for (let index = 0; index < this.bounds.length; index += 1) {
      if (value <= (this.bounds[index] ?? 0)) {
        this.counts[index] = (this.counts[index] ?? 0) + 1;
      }
    }
  }

  snapshot(): HistogramSnapshot {
    return {
      count: this.total,
      sumMs: this.sum,
      buckets: this.bounds.map((le, index) => ({
        le,
        count: this.counts[index] ?? 0,
      })),
    };
  }
}

function emptyHistograms(bounds: readonly number[]): BoundedHistogram[] {
  return KEEPER_JOB_TELEMETRY_LABELS.map(() => new BoundedHistogram(bounds));
}

function emptySnapshot(): HistogramSnapshot {
  return { count: 0, sumMs: 0, buckets: [] };
}

function normalizeLabel(name: string): KeeperJobTelemetryLabel | null {
  return (KEEPER_JOB_TELEMETRY_LABELS as readonly string[]).includes(name)
    ? (name as KeeperJobTelemetryLabel)
    : null;
}

export class KeeperJobTelemetry {
  private readonly queueDelay = emptyHistograms(KEEPER_QUEUE_DELAY_BUCKETS_MS);
  private readonly execution = emptyHistograms(KEEPER_EXECUTION_BUCKETS_MS);

  observeQueueDelay(jobName: string, delayMs: number): void {
    const label = normalizeLabel(jobName);
    if (label === null) return;
    this.queueDelay[KEEPER_JOB_TELEMETRY_LABELS.indexOf(label)]?.observe(delayMs);
  }

  observeExecution(jobName: string, durationMs: number): void {
    const label = normalizeLabel(jobName);
    if (label === null) return;
    this.execution[KEEPER_JOB_TELEMETRY_LABELS.indexOf(label)]?.observe(durationMs);
  }

  snapshot(): KeeperJobTelemetrySnapshot {
    const queueDelayMs = Object.fromEntries(
      KEEPER_JOB_TELEMETRY_LABELS.map((label, index) => [
        label,
        this.queueDelay[index]?.snapshot() ?? emptySnapshot(),
      ]),
    ) as Record<KeeperJobTelemetryLabel, HistogramSnapshot>;
    const executionMs = Object.fromEntries(
      KEEPER_JOB_TELEMETRY_LABELS.map((label, index) => [
        label,
        this.execution[index]?.snapshot() ?? emptySnapshot(),
      ]),
    ) as Record<KeeperJobTelemetryLabel, HistogramSnapshot>;
    return { queueDelayMs, executionMs, queueDelay: queueDelayMs, execution: executionMs };
  }
}

export const keeperJobTelemetry = new KeeperJobTelemetry();

/** Measure one keeper job run and record queue delay and execution time. */
export async function measureKeeperJob<T>(
  jobName: string,
  enqueuedAtMs: number | undefined,
  work: () => Promise<T>,
  telemetry: KeeperJobTelemetry = keeperJobTelemetry,
): Promise<T> {
  const startedAt = Date.now();
  if (
    typeof enqueuedAtMs === "number" &&
    Number.isFinite(enqueuedAtMs) &&
    enqueuedAtMs > 0 &&
    enqueuedAtMs <= startedAt
  ) {
    telemetry.observeQueueDelay(jobName, startedAt - enqueuedAtMs);
  }
  const executionStartedAt = performance.now();
  try {
    return await work();
  } finally {
    telemetry.observeExecution(jobName, performance.now() - executionStartedAt);
  }
}

export function emptyKeeperJobTelemetrySnapshot(): KeeperJobTelemetrySnapshot {
  return new KeeperJobTelemetry().snapshot();
}
