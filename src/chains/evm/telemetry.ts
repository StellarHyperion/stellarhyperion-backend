/**
 * Bounded EVM provider read latency telemetry.
 *
 * Checkpoint reads (head/finalized/block metadata) and log retrieval have very different cost
 * profiles, so they are timed and bucketed independently. Provider labels are deliberately coarse
 * (primary/fallback/database/unknown) so measured snapshots never expose RPC URLs, credentials, or
 * query filters. Samples are kept in fixed-capacity rings per bucket.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";

import type { EvmClient } from "./client.js";

export type EvmReadKind = "checkpoint" | "logs" | "log";
export type EvmReadBucketKind = "checkpoint" | "logs";
export type EvmProviderCategory =
  | "primary"
  | "fallback"
  | "secondary"
  | "database"
  | "unknown";

export const DEFAULT_EVM_READ_LATENCY_SAMPLES = 256;
export const DEFAULT_MAX_SAMPLES_PER_EVM_READ_BUCKET = DEFAULT_EVM_READ_LATENCY_SAMPLES;
export const EVM_READ_LATENCY_SAMPLES = DEFAULT_EVM_READ_LATENCY_SAMPLES;

export interface EvmReadMeasurement {
  readonly kind: EvmReadKind;
  readonly provider?: EvmProviderCategory;
  readonly durationMs: number;
  readonly ok?: boolean;
  /** 1 for a fast-path request; greater than 1 when the provider request was retried. */
  readonly attempts?: number;
  readonly retried?: boolean;
  readonly nowMs?: number;
}

export interface EvmReadLatencySummary {
  readonly count: number;
  readonly errorCount: number;
  readonly sampleCount: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly avgMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly lastReadAt: string | null;
}

export interface EvmReadLatencyStats extends EvmReadLatencySummary {
  readonly retryCount: number;
  readonly fastPathCount: number;
  readonly fastPath: EvmReadLatencySummary;
  readonly retry: EvmReadLatencySummary;
  readonly fastPathAvgMs: number;
  readonly retryAvgMs: number;
}

export interface EvmReadLatencyBucket {
  readonly primary: EvmReadLatencyStats;
  readonly fallback: EvmReadLatencyStats;
  /** Alias for fallback, kept for callers that describe the second endpoint as secondary. */
  readonly secondary: EvmReadLatencyStats;
  readonly database: EvmReadLatencyStats;
  readonly unknown: EvmReadLatencyStats;
}

export interface EvmProviderReadTelemetrySnapshot {
  readonly checkpoint: EvmReadLatencyBucket;
  readonly logs: EvmReadLatencyBucket;
  /** Singular alias for logs, matching the issue terminology. */
  readonly log: EvmReadLatencyBucket;
}

class BoundedLatencyRing {
  private readonly samples: number[];
  private writeIndex = 0;
  private filled = 0;
  private totalCount = 0;
  private errorCount = 0;
  private lastReadAtMs: number | null = null;

  constructor(private readonly capacity: number) {
    this.samples = new Array<number>(capacity).fill(0);
  }

  record(durationMs: number, ok: boolean, nowMs: number): void {
    const clamped = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
    this.samples[this.writeIndex] = clamped;
    this.writeIndex = (this.writeIndex + 1) % this.capacity;
    if (this.filled < this.capacity) this.filled += 1;
    this.totalCount += 1;
    if (!ok) this.errorCount += 1;
    this.lastReadAtMs = nowMs;
  }

  summary(): EvmReadLatencySummary {
    if (this.filled === 0) {
      return {
        count: this.totalCount,
        errorCount: this.errorCount,
        sampleCount: 0,
        minMs: 0,
        maxMs: 0,
        avgMs: 0,
        p50Ms: 0,
        p95Ms: 0,
        p99Ms: 0,
        lastReadAt:
          this.lastReadAtMs !== null ? new Date(this.lastReadAtMs).toISOString() : null,
      };
    }
    const active = this.samples.slice(0, this.filled).sort((a, b) => a - b);
    let sum = 0;
    for (const value of active) sum += value;
    return {
      count: this.totalCount,
      errorCount: this.errorCount,
      sampleCount: this.filled,
      minMs: roundMs(active[0] ?? 0),
      maxMs: roundMs(active[active.length - 1] ?? 0),
      avgMs: roundMs(sum / active.length),
      p50Ms: roundMs(percentile(active, 0.5)),
      p95Ms: roundMs(percentile(active, 0.95)),
      p99Ms: roundMs(percentile(active, 0.99)),
      lastReadAt:
        this.lastReadAtMs !== null ? new Date(this.lastReadAtMs).toISOString() : null,
    };
  }
}

class ReadBucket {
  private readonly all: BoundedLatencyRing;
  private readonly fastPath: BoundedLatencyRing;
  private readonly retry: BoundedLatencyRing;
  private retryCount = 0;
  private fastPathCount = 0;

  constructor(capacity: number) {
    this.all = new BoundedLatencyRing(capacity);
    this.fastPath = new BoundedLatencyRing(capacity);
    this.retry = new BoundedLatencyRing(capacity);
  }

  record(durationMs: number, ok: boolean, retried: boolean, nowMs: number): void {
    this.all.record(durationMs, ok, nowMs);
    if (retried) {
      this.retryCount += 1;
      this.retry.record(durationMs, ok, nowMs);
    } else {
      this.fastPathCount += 1;
      this.fastPath.record(durationMs, ok, nowMs);
    }
  }

  stats(): EvmReadLatencyStats {
    const fastPath = this.fastPath.summary();
    const retry = this.retry.summary();
    return {
      ...this.all.summary(),
      retryCount: this.retryCount,
      fastPathCount: this.fastPathCount,
      fastPath,
      retry,
      fastPathAvgMs: fastPath.avgMs,
      retryAvgMs: retry.avgMs,
    };
  }
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function normalizeReadKind(kind: string): EvmReadBucketKind {
  return kind === "checkpoint" ? "checkpoint" : "logs";
}

function normalizeProviderCategory(provider: string | undefined): EvmProviderCategory {
  if (provider === "primary" || provider === "database" || provider === "unknown") {
    return provider;
  }
  if (provider === "fallback" || provider === "secondary") return "fallback";
  return "unknown";
}

interface EvmReadAttemptState {
  attempts: number;
  retried: boolean;
  usedFallback: boolean;
  usedDatabase: boolean;
}

const attemptStorage = new AsyncLocalStorage<EvmReadAttemptState>();
const suppressionStorage = new AsyncLocalStorage<ReadonlySet<EvmReadBucketKind>>();

/** Mark the currently timed read as having taken a retry path. */
export function markEvmReadRetried(): void {
  const state = attemptStorage.getStore();
  if (state !== undefined) state.retried = true;
}

/** Count one provider request inside the currently timed read, including internal retries. */
export function noteEvmReadAttempt(
  provider: EvmProviderCategory = "primary",
  retried = false,
): void {
  const state = attemptStorage.getStore();
  if (state === undefined) return;
  state.attempts += 1;
  if (retried) state.retried = true;
  const category = normalizeProviderCategory(provider);
  if (category === "fallback") state.usedFallback = true;
  if (category === "database") state.usedDatabase = true;
}

/** Run work while inner measurements for the supplied kinds defer to an outer measurement. */
export async function withoutEvmReadTelemetry<T>(
  kinds: readonly EvmReadBucketKind[],
  work: () => Promise<T>,
): Promise<T> {
  const current = suppressionStorage.getStore();
  const next = new Set<EvmReadBucketKind>(current ?? []);
  for (const kind of kinds) next.add(kind);
  return suppressionStorage.run(next, work);
}

function isEvmReadSuppressed(kind: EvmReadBucketKind): boolean {
  return suppressionStorage.getStore()?.has(kind) === true;
}

export class EvmReadTelemetry {
  private readonly buckets = new Map<string, ReadBucket>();
  private readonly maxSamplesPerBucket: number;

  constructor(maxSamplesPerBucket = DEFAULT_EVM_READ_LATENCY_SAMPLES) {
    if (
      !Number.isSafeInteger(maxSamplesPerBucket) ||
      maxSamplesPerBucket < 1 ||
      maxSamplesPerBucket > 4096
    )
      throw new RangeError("EVM read latency sample capacity must be 1–4096");
    this.maxSamplesPerBucket = maxSamplesPerBucket;
  }

  record(measurement: EvmReadMeasurement, nowMs = measurement.nowMs ?? Date.now()): void {
    const kind = normalizeReadKind(measurement.kind);
    const provider = normalizeProviderCategory(measurement.provider);
    const attempts =
      measurement.attempts !== undefined &&
      Number.isSafeInteger(measurement.attempts) &&
      measurement.attempts > 0
        ? measurement.attempts
        : 1;
    const retried =
      measurement.retried === true || (measurement.retried === undefined && attempts > 1);
    const key = `${kind}:${provider}`;
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      bucket = new ReadBucket(this.maxSamplesPerBucket);
      this.buckets.set(key, bucket);
    }
    bucket.record(measurement.durationMs, measurement.ok !== false, retried, nowMs);
  }

  recordDuration(
    kind: EvmReadKind,
    provider: EvmProviderCategory,
    durationMs: number,
    ok = true,
    options: {
      readonly attempts?: number;
      readonly retried?: boolean;
      readonly nowMs?: number;
    } = {},
  ): void {
    this.record({
      kind,
      provider,
      durationMs,
      ok,
      ...(options.attempts === undefined ? {} : { attempts: options.attempts }),
      ...(options.retried === undefined ? {} : { retried: options.retried }),
      ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    });
  }

  reset(): void {
    this.buckets.clear();
  }

  snapshot(): EvmProviderReadTelemetrySnapshot {
    const bucketOf = (kind: EvmReadBucketKind, provider: EvmProviderCategory): ReadBucket => {
      let bucket = this.buckets.get(`${kind}:${provider}`);
      if (bucket === undefined) {
        bucket = new ReadBucket(1);
      }
      return bucket;
    };
    const bucketFor = (kind: EvmReadBucketKind): EvmReadLatencyBucket => {
      const primary = bucketOf(kind, "primary").stats();
      const fallback = bucketOf(kind, "fallback").stats();
      return {
        primary,
        fallback,
        secondary: fallback,
        database: bucketOf(kind, "database").stats(),
        unknown: bucketOf(kind, "unknown").stats(),
      };
    };
    const checkpoint = bucketFor("checkpoint");
    const logs = bucketFor("logs");
    return {
      checkpoint,
      logs,
      log: logs,
    };
  }

  snapshotFor(kind: EvmReadKind): EvmReadLatencyBucket {
    const snapshot = this.snapshot();
    return normalizeReadKind(kind) === "checkpoint" ? snapshot.checkpoint : snapshot.logs;
  }
}

export interface EvmReadScopeOptions {
  readonly telemetry?: EvmReadTelemetry;
  readonly kind: EvmReadKind;
  readonly provider?: EvmProviderCategory | (() => EvmProviderCategory);
  readonly attempts?: number | (() => number);
  readonly retried?: boolean;
  /** Count the method invocation itself when the underlying client does not report attempts. */
  readonly countMethodAttempt?: boolean;
  readonly now?: () => number;
  readonly clock?: () => number;
  readonly nowMs?: () => number;
}

export type ObserveEvmReadOptions = EvmReadScopeOptions;

function resolveProviderOption(
  option: EvmReadScopeOptions["provider"],
  state: EvmReadAttemptState,
): EvmProviderCategory {
  if (typeof option === "function") return normalizeProviderCategory(option());
  if (option !== undefined) return normalizeProviderCategory(option);
  if (state.usedFallback) return "fallback";
  if (state.usedDatabase) return "database";
  return "primary";
}

function resolveAttemptsOption(
  option: EvmReadScopeOptions["attempts"],
  state: EvmReadAttemptState,
): number {
  const value = typeof option === "function" ? option() : option;
  if (value !== undefined && Number.isSafeInteger(value) && value > 0) return value;
  return Math.max(1, state.attempts);
}

/**
 * Time one provider read and report its total duration, including any retry wait, to telemetry.
 * Independent timing keeps checkpoint metadata reads distinguishable from log retrieval.
 */
export async function observeEvmRead<T>(
  options: ObserveEvmReadOptions,
  work: () => Promise<T>,
): Promise<T> {
  const kind = normalizeReadKind(options.kind);
  const suppressed = isEvmReadSuppressed(kind);
  const existing = attemptStorage.getStore();
  const state: EvmReadAttemptState =
    suppressed && existing !== undefined
      ? existing
      : { attempts: 0, retried: false, usedFallback: false, usedDatabase: false };

  if (suppressed) {
    // Nested calls are not timed on their own; count them as attempts of the outer read instead.
    if (options.countMethodAttempt === true) {
      const provider = resolveProviderOption(options.provider, state);
      if (state.attempts > 0) state.retried = true;
      state.attempts += 1;
      if (provider === "fallback") state.usedFallback = true;
      if (provider === "database") state.usedDatabase = true;
    }
    return work();
  }

  const clock = options.now ?? options.clock ?? (() => performance.now());
  const startedAt = clock();
  try {
    const value = await attemptStorage.run(state, work);
    if (options.telemetry !== undefined) {
      const durationMs = clock() - startedAt;
      const provider = resolveProviderOption(options.provider, state);
      const attempts = resolveAttemptsOption(options.attempts, state);
      const retried =
        options.retried === true ||
        state.retried ||
        (options.attempts !== undefined && attempts > 1);
      options.telemetry.record({
        kind,
        provider,
        durationMs,
        ok: true,
        attempts,
        retried,
        ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs() }),
      });
    }
    return value;
  } catch (error) {
    if (options.telemetry !== undefined) {
      const durationMs = clock() - startedAt;
      const provider = resolveProviderOption(options.provider, state);
      const attempts = resolveAttemptsOption(options.attempts, state);
      const retried =
        options.retried === true ||
        state.retried ||
        (options.attempts !== undefined && attempts > 1);
      options.telemetry.record({
        kind,
        provider,
        durationMs,
        ok: false,
        attempts,
        retried,
        ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs() }),
      });
    }
    throw error;
  }
}

export const timeEvmRead = observeEvmRead;
export const measureEvmRead = observeEvmRead;

export interface EvmClientTelemetryOptions {
  readonly telemetry: EvmReadTelemetry;
  readonly provider?: EvmProviderCategory;
  readonly providerCategory?: EvmProviderCategory;
  readonly now?: () => number;
  readonly clock?: () => number;
  readonly nowMs?: () => number;
}

const instrumentedClients = new WeakMap<EvmClient, EvmReadTelemetry | null>();

/** Wrap any EvmClient so checkpoint reads and log retrieval are timed independently. */
export function instrumentEvmClient(
  client: EvmClient,
  options: EvmClientTelemetryOptions,
): EvmClient {
  const alreadyInstrumented = instrumentedClients.has(client);
  if (alreadyInstrumented && instrumentedClients.get(client) === options.telemetry) return client;
  const explicitProvider = options.provider ?? options.providerCategory;
  const clock = options.now ?? options.clock;
  const observe = <T>(kind: EvmReadBucketKind, work: () => Promise<T>): Promise<T> =>
    observeEvmRead(
      {
        telemetry: options.telemetry,
        kind,
        ...(explicitProvider === undefined ? {} : { provider: explicitProvider }),
        countMethodAttempt: !alreadyInstrumented,
        ...(clock === undefined ? {} : { now: clock }),
        ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
      },
      work,
    );
  const wrapped: EvmClient = {
    chainId: (signal) => client.chainId(signal),
    blockNumber: (signal) => observe("checkpoint", () => client.blockNumber(signal)),
    logs: (query, signal) => observe("logs", () => client.logs(query, signal)),
    blocks: (numbers, signal) => observe("checkpoint", () => client.blocks(numbers, signal)),
  };
  const finalizedBlock = client.finalizedBlock?.bind(client);
  if (finalizedBlock !== undefined) {
    wrapped.finalizedBlock = (signal) => observe("checkpoint", () => finalizedBlock(signal));
  }
  instrumentedClients.set(wrapped, options.telemetry);
  return wrapped;
}

export function markEvmClientInstrumented(
  client: EvmClient,
  telemetry: EvmReadTelemetry | null = null,
): EvmClient {
  instrumentedClients.set(client, telemetry);
  return client;
}

export function isEvmClientInstrumented(client: EvmClient): boolean {
  return instrumentedClients.has(client);
}

export function createEvmReadTelemetry(
  maxSamplesPerBucket = DEFAULT_EVM_READ_LATENCY_SAMPLES,
): EvmReadTelemetry {
  return new EvmReadTelemetry(maxSamplesPerBucket);
}

export const createEvmReadLatencyTelemetry = createEvmReadTelemetry;

export { EvmReadTelemetry as EvmReadLatencyTelemetry };
export { EvmReadTelemetry as EvmProviderReadTelemetry };
export { EvmReadTelemetry as EvmProviderLatencyTelemetry };

export type EvmProviderReadLatencySnapshot = EvmProviderReadTelemetrySnapshot;
export type EvmReadTimingSnapshot = EvmProviderReadTelemetrySnapshot;
export type EvmReadLatencyCollector = EvmReadTelemetry;
export type EvmReadLatencyMeasurement = EvmReadMeasurement;
export type EvmReadSummary = EvmReadLatencySummary;
export type EvmReadStats = EvmReadLatencyStats;
