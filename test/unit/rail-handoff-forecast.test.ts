import { describe, expect, it } from "vitest";
import {
  compareRailSnapshots,
  forecastQueueCapacity,
  formatQueueCapacityForecastText,
  formatRailSnapshotComparisonText,
} from "../../src/rails/queue.js";
import type { BacklogCandidate, BacklogInspectionReport } from "../../src/rails/types.js";

function makeCandidate(overrides: Partial<BacklogCandidate> = {}): BacklogCandidate {
  return {
    transferId: "1",
    route: 0,
    originChain: "stellar-testnet",
    destinationChain: "sepolia",
    nonce: "1",
    grossAmount: "1000",
    fee: "10",
    netAmount: "990",
    originBlock: "100",
    originTx: "0xorigin",
    observedAt: "2026-12-17T09:00:00.000Z",
    attestationStatus: "pending",
    railStatus: "pending_confirmations",
    verificationFailure: null,
    railReference: null,
    attestedAt: null,
    lastCheckedAt: "2026-12-17T09:05:00.000Z",
    verificationDiagnostics: [],
    checkFailures: 1,
    retryAttempts: 1,
    retryClass: "transient",
    retryState: "overdue",
    lastError: null,
    missingProofStage: "provider_discovery",
    overdue: true,
    delays: {
      totalAgeMs: 600_000,
      providerDiscoveryDelayMs: 600_000,
      receiptVerificationDelayMs: null,
      overdueByMs: 120_000,
    },
    ...overrides,
  };
}

function makeSnapshot(
  overrides: {
    readonly generatedAt?: string;
    readonly parameters?: Partial<BacklogInspectionReport["parameters"]>;
    readonly summary?: Partial<BacklogInspectionReport["summary"]>;
    readonly candidates?: readonly BacklogCandidate[];
  } = {},
): BacklogInspectionReport {
  return {
    generatedAt: overrides.generatedAt ?? "2026-12-17T09:10:00.000Z",
    readOnly: true,
    parameters: {
      routes: [0, 1],
      destinationChain: null,
      stage: null,
      retryClass: null,
      overdueOnly: false,
      recheckAfterMs: 10_000,
      maxCheckFailures: 10,
      ...overrides.parameters,
    },
    summary: {
      totalMatching: 5,
      overdueCount: 3,
      heldCount: 1,
      oldestAgeMs: 600_000,
      maxProviderDiscoveryDelayMs: 600_000,
      maxReceiptVerificationDelayMs: 150_000,
      byDestination: { sepolia: 5 },
      byRoute: { "0": 3, "1": 2 },
      byStage: {
        provider_discovery: 3,
        destination_receipt_verification: 2,
        attestation_reconciliation: 0,
      },
      byRetryClass: { transient: 4, exhausted: 1 },
      byRetryState: {
        never_checked: 1,
        cooling_down: 0,
        not_due: 0,
        overdue: 3,
        held: 1,
      },
      ...overrides.summary,
    },
    pageInfo: {
      limit: 50,
      sort: "asc",
      hasMore: false,
      nextCursor: null,
    },
    candidates: overrides.candidates ?? [makeCandidate()],
  };
}

describe("rail snapshot comparison for incident handoffs", () => {
  it("computes count and oldest retry window deltas for compatible snapshots", () => {
    const baseline = makeSnapshot({
      generatedAt: "2026-12-17T09:10:00.000Z",
    });
    const current = makeSnapshot({
      generatedAt: "2026-12-17T09:20:00.000Z",
      summary: {
        totalMatching: 8,
        overdueCount: 5,
        heldCount: 2,
        oldestAgeMs: 900_000,
        maxProviderDiscoveryDelayMs: 750_000,
        maxReceiptVerificationDelayMs: 250_000,
        byRetryState: {
          never_checked: 1,
          cooling_down: 0,
          not_due: 0,
          overdue: 5,
          held: 2,
        },
      },
      candidates: [
        makeCandidate({
          delays: {
            totalAgeMs: 900_000,
            providerDiscoveryDelayMs: 750_000,
            receiptVerificationDelayMs: null,
            overdueByMs: 300_000,
          },
        }),
      ],
    });

    const comparison = compareRailSnapshots(baseline, current);
    expect(comparison.compatible).toBe(true);
    if (comparison.compatible) {
      expect(comparison.elapsedMs).toBe(600_000);
      expect(comparison.counts.totalMatching).toEqual({ baseline: 5, current: 8, delta: 3 });
      expect(comparison.counts.overdueCount).toEqual({ baseline: 3, current: 5, delta: 2 });
      expect(comparison.counts.heldCount).toEqual({ baseline: 1, current: 2, delta: 1 });
      expect(comparison.retryWindows.oldestAgeMs).toEqual({
        baseline: 600_000,
        current: 900_000,
        delta: 300_000,
      });
      expect(comparison.retryWindows.oldestOverdueByMs).toEqual({
        baseline: 120_000,
        current: 300_000,
        delta: 180_000,
      });
    }

    const text = formatRailSnapshotComparisonText(comparison);
    expect(text).toContain("totalMatching: 5 -> 8 (+3)");
    expect(text).toContain("oldestOverdueByMs: 120000ms -> 300000ms (+180000ms)");
  });

  it("explains incompatible thresholds instead of comparing unlike data", () => {
    const baseline = makeSnapshot({
      parameters: { recheckAfterMs: 10_000, maxCheckFailures: 10 },
    });
    const current = makeSnapshot({
      parameters: { recheckAfterMs: 30_000, maxCheckFailures: 5, overdueOnly: true },
    });

    const comparison = compareRailSnapshots(baseline, current);
    expect(comparison.compatible).toBe(false);
    if (!comparison.compatible) {
      expect(comparison.mismatches.map((m) => m.field)).toEqual([
        "overdueOnly",
        "recheckAfterMs",
        "maxCheckFailures",
      ]);
      expect(comparison.explanation).toContain("recheckAfterMs");
      expect(comparison.explanation).toContain("maxCheckFailures");
    }

    const text = formatRailSnapshotComparisonText(comparison);
    expect(text).toContain("INCOMPATIBLE THRESHOLDS");
    expect(text).toContain("recheckAfterMs");
  });
});

describe("dry-run queue capacity forecast", () => {
  it("estimates drain time from observed throughput and prints assumptions", () => {
    const forecast = forecastQueueCapacity(120, [
      { settled: 15, durationMs: 15_000 },
      { settled: 15, durationMs: 15_000 },
      { settled: 30, durationMs: 30_000 },
    ]);

    expect(forecast.dryRun).toBe(true);
    expect(forecast.status).toBe("forecasted");
    if (forecast.status === "forecasted") {
      expect(forecast.throughputPerSecond).toBe(1);
      expect(forecast.estimatedDrainMs).toBe(120_000);
    }
    expect(forecast.assumptions.length).toBeGreaterThanOrEqual(3);

    const text = formatQueueCapacityForecastText(forecast);
    expect(text).toContain("Estimated time to drain: 120000ms");
    expect(text).toContain("Assumptions:");
  });

  it("reports insufficient samples instead of predicting an unsupported SLA", () => {
    const tooFew = forecastQueueCapacity(50, [{ settled: 10, durationMs: 15_000 }]);
    expect(tooFew.status).toBe("insufficient_samples");
    expect(tooFew.estimatedDrainMs).toBeNull();
    expect(formatQueueCapacityForecastText(tooFew)).toContain("INSUFFICIENT SAMPLES");

    const zeroThroughput = forecastQueueCapacity(50, [
      { settled: 0, durationMs: 15_000 },
      { settled: 0, durationMs: 15_000 },
      { settled: 0, durationMs: 15_000 },
    ]);
    expect(zeroThroughput.status).toBe("insufficient_samples");
    expect(zeroThroughput.estimatedDrainMs).toBeNull();
  });
});
