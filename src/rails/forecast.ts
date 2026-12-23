/**
 * Dry-run queue capacity forecast for rail operators.
 *
 * Estimates time to drain from observed recent throughput and current backlog,
 * prints explicit assumptions, and refuses to predict an SLA when samples are insufficient.
 */

const DEFAULT_MIN_SAMPLES = 3;

export interface ThroughputSample {
  /** Number of transfers settled during this observation window. */
  readonly settled: number;
  /** Duration of the observation window in milliseconds. */
  readonly durationMs: number;
}

export interface QueueCapacityForecastOptions {
  /** Minimum number of valid samples required before predicting a drain time (default: 3). */
  readonly minSamples?: number;
  /** Minimum total observation duration in milliseconds across all samples (default: 0). */
  readonly minObservationMs?: number;
}

export type QueueCapacityForecast =
  | {
      readonly dryRun: true;
      readonly status: "insufficient_samples";
      readonly currentBacklog: number;
      readonly sampleCount: number;
      readonly requiredSamples: number;
      readonly totalSettled: number;
      readonly totalObservationMs: number;
      readonly throughputPerSecond: number | null;
      readonly estimatedDrainMs: null;
      readonly reason: string;
      readonly assumptions: readonly string[];
    }
  | {
      readonly dryRun: true;
      readonly status: "forecasted";
      readonly currentBacklog: number;
      readonly sampleCount: number;
      readonly requiredSamples: number;
      readonly totalSettled: number;
      readonly totalObservationMs: number;
      readonly throughputPerSecond: number;
      readonly estimatedDrainMs: number;
      readonly assumptions: readonly string[];
    };

function validateInputs(
  currentBacklog: number,
  samples: readonly ThroughputSample[],
  minSamples: number,
  minObservationMs: number,
): void {
  if (!Number.isSafeInteger(currentBacklog) || currentBacklog < 0) {
    throw new RangeError("currentBacklog must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(minSamples) || minSamples < 1) {
    throw new RangeError("minSamples must be a positive safe integer");
  }
  if (!Number.isFinite(minObservationMs) || minObservationMs < 0) {
    throw new RangeError("minObservationMs must be a non-negative finite number");
  }
  for (const sample of samples) {
    if (!Number.isSafeInteger(sample.settled) || sample.settled < 0) {
      throw new RangeError("sample.settled must be a non-negative safe integer");
    }
    if (!Number.isFinite(sample.durationMs) || sample.durationMs <= 0) {
      throw new RangeError("sample.durationMs must be a positive finite number");
    }
  }
}

function buildAssumptions(
  sampleCount: number,
  totalObservationMs: number,
  throughputPerSecond: number | null,
): readonly string[] {
  const rateText =
    throughputPerSecond === null
      ? "unestablished"
      : `${throughputPerSecond.toFixed(3)} transfers/s`;
  return [
    "Dry-run forecast only; no queue state, leases, or worker settings are modified.",
    "Assumes zero new inbound arrivals during the drain window (net backlog drain).",
    `Assumes future throughput remains steady at ${rateText} across ${String(sampleCount)} sample(s) (${String(totalObservationMs)}ms observed).`,
    "Assumes provider rate limits, circuit breakers, and destination RPC latency remain comparable to the sampled window.",
  ];
}

/**
 * Compute a dry-run queue drain forecast from current backlog and recent throughput samples.
 * Reports `insufficient_samples` with `estimatedDrainMs: null` rather than predicting an unsupported SLA.
 */
export function forecastQueueCapacity(
  currentBacklog: number,
  samples: readonly ThroughputSample[],
  options: QueueCapacityForecastOptions = {},
): QueueCapacityForecast {
  const minSamples = options.minSamples ?? DEFAULT_MIN_SAMPLES;
  const minObservationMs = options.minObservationMs ?? 0;
  validateInputs(currentBacklog, samples, minSamples, minObservationMs);

  const sampleCount = samples.length;
  const totalSettled = samples.reduce((sum, sample) => sum + sample.settled, 0);
  const totalObservationMs = samples.reduce((sum, sample) => sum + sample.durationMs, 0);
  const throughputPerSecond =
    totalObservationMs > 0 ? (totalSettled * 1000) / totalObservationMs : null;

  if (sampleCount < minSamples) {
    return {
      dryRun: true,
      status: "insufficient_samples",
      currentBacklog,
      sampleCount,
      requiredSamples: minSamples,
      totalSettled,
      totalObservationMs,
      throughputPerSecond,
      estimatedDrainMs: null,
      reason: `Observed ${String(sampleCount)} sample(s), which is below the minimum of ${String(minSamples)} required to predict a drain SLA.`,
      assumptions: buildAssumptions(sampleCount, totalObservationMs, throughputPerSecond),
    };
  }

  if (totalObservationMs < minObservationMs) {
    return {
      dryRun: true,
      status: "insufficient_samples",
      currentBacklog,
      sampleCount,
      requiredSamples: minSamples,
      totalSettled,
      totalObservationMs,
      throughputPerSecond,
      estimatedDrainMs: null,
      reason: `Observed ${String(totalObservationMs)}ms total window, which is below the minimum of ${String(minObservationMs)}ms required to predict a drain SLA.`,
      assumptions: buildAssumptions(sampleCount, totalObservationMs, throughputPerSecond),
    };
  }

  if (currentBacklog > 0 && totalSettled === 0) {
    return {
      dryRun: true,
      status: "insufficient_samples",
      currentBacklog,
      sampleCount,
      requiredSamples: minSamples,
      totalSettled,
      totalObservationMs,
      throughputPerSecond: 0,
      estimatedDrainMs: null,
      reason: `Observed 0 settled transfers across ${String(sampleCount)} sample(s); cannot predict a finite drain SLA without positive throughput.`,
      assumptions: buildAssumptions(sampleCount, totalObservationMs, 0),
    };
  }

  const resolvedThroughput = throughputPerSecond ?? 0;
  const estimatedDrainMs =
    currentBacklog === 0 ? 0 : Math.ceil((currentBacklog / totalSettled) * totalObservationMs);

  return {
    dryRun: true,
    status: "forecasted",
    currentBacklog,
    sampleCount,
    requiredSamples: minSamples,
    totalSettled,
    totalObservationMs,
    throughputPerSecond: resolvedThroughput,
    estimatedDrainMs,
    assumptions: buildAssumptions(sampleCount, totalObservationMs, resolvedThroughput),
  };
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${String(ms)}ms`;
  const totalSeconds = Math.ceil(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${String(seconds)}s`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (hours === 0) return `${String(minutes)}m ${String(seconds)}s`;
  return `${String(hours)}h ${String(remMinutes)}m ${String(seconds)}s`;
}

/** Format a dry-run queue capacity forecast for operator terminal output. */
export function formatQueueCapacityForecastText(forecast: QueueCapacityForecast): string {
  const rate =
    forecast.throughputPerSecond === null
      ? "n/a"
      : `${forecast.throughputPerSecond.toFixed(3)} transfers/s`;
  const lines = [
    "Rail queue capacity forecast [dry-run]",
    `Backlog: ${String(forecast.currentBacklog)} transfer(s)`,
    `Samples: ${String(forecast.sampleCount)}/${String(forecast.requiredSamples)} required (${String(forecast.totalSettled)} settled over ${String(forecast.totalObservationMs)}ms; ${rate})`,
  ];

  if (forecast.status === "insufficient_samples") {
    lines.push("Status: INSUFFICIENT SAMPLES — no SLA predicted");
    lines.push(`Reason: ${forecast.reason}`);
  } else {
    lines.push("Status: FORECASTED");
    lines.push(
      `Estimated time to drain: ${String(forecast.estimatedDrainMs)}ms (${formatDuration(forecast.estimatedDrainMs)})`,
    );
  }

  lines.push("Assumptions:");
  for (const assumption of forecast.assumptions) {
    lines.push(`- ${assumption}`);
  }
  return `${lines.join("\n")}\n`;
}
