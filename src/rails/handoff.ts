/**
 * Read-only comparison of two public rail queue snapshots for incident handoffs.
 */
import type {
  BacklogInspectionReport,
  BacklogRetryState,
  MissingProofStage,
} from "./types.js";

const RETRY_STATES: readonly BacklogRetryState[] = [
  "never_checked",
  "cooling_down",
  "not_due",
  "overdue",
  "held",
];

const STAGES: readonly MissingProofStage[] = [
  "provider_discovery",
  "destination_receipt_verification",
  "attestation_reconciliation",
];

export interface CountDelta {
  readonly baseline: number;
  readonly current: number;
  readonly delta: number;
}

export interface NullableDelta {
  readonly baseline: number | null;
  readonly current: number | null;
  readonly delta: number | null;
}

export interface SnapshotThresholdMismatch {
  readonly field: keyof BacklogInspectionReport["parameters"];
  readonly baseline: unknown;
  readonly current: unknown;
  readonly reason: string;
}

export type RailSnapshotComparison =
  | {
      readonly compatible: false;
      readonly readOnly: true;
      readonly baselineGeneratedAt: string;
      readonly currentGeneratedAt: string;
      readonly mismatches: readonly SnapshotThresholdMismatch[];
      readonly explanation: string;
    }
  | {
      readonly compatible: true;
      readonly readOnly: true;
      readonly baselineGeneratedAt: string;
      readonly currentGeneratedAt: string;
      readonly elapsedMs: number;
      readonly counts: {
        readonly totalMatching: CountDelta;
        readonly overdueCount: CountDelta;
        readonly heldCount: CountDelta;
        readonly byRetryState: Readonly<Record<BacklogRetryState, CountDelta>>;
        readonly byStage: Readonly<Record<MissingProofStage, CountDelta>>;
        readonly byRetryClass: Readonly<Record<string, CountDelta>>;
        readonly byDestination: Readonly<Record<string, CountDelta>>;
        readonly byRoute: Readonly<Record<string, CountDelta>>;
      };
      readonly retryWindows: {
        readonly oldestAgeMs: NullableDelta;
        readonly maxProviderDiscoveryDelayMs: NullableDelta;
        readonly maxReceiptVerificationDelayMs: NullableDelta;
        readonly oldestOverdueByMs: NullableDelta;
        readonly oldestEligibleAgeMs: NullableDelta;
      };
    };

function countDelta(baseline: number, current: number): CountDelta {
  return { baseline, current, delta: current - baseline };
}

function nullableDelta(baseline: number | null, current: number | null): NullableDelta {
  return {
    baseline,
    current,
    delta: baseline !== null && current !== null ? current - baseline : null,
  };
}

function buildRecordDeltas<K extends string>(
  keys: readonly K[],
  baseline: Readonly<Record<string, number>>,
  current: Readonly<Record<string, number>>,
): Record<K, CountDelta> {
  const result = {} as Record<K, CountDelta>;
  for (const key of keys) {
    result[key] = countDelta(baseline[key] ?? 0, current[key] ?? 0);
  }
  return result;
}

function unionKeys(
  baseline: Readonly<Record<string, number>>,
  current: Readonly<Record<string, number>>,
): string[] {
  return [...new Set([...Object.keys(baseline), ...Object.keys(current)])].sort((a, b) =>
    a.localeCompare(b),
  );
}

function sameRoutes(left: readonly number[], right: readonly number[]): boolean {
  const a = [...new Set(left)].sort((x, y) => x - y);
  const b = [...new Set(right)].sort((x, y) => x - y);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function findThresholdMismatches(
  baseline: BacklogInspectionReport["parameters"],
  current: BacklogInspectionReport["parameters"],
): SnapshotThresholdMismatch[] {
  const mismatches: SnapshotThresholdMismatch[] = [];
  if (!sameRoutes(baseline.routes, current.routes)) {
    mismatches.push({
      field: "routes",
      baseline: baseline.routes,
      current: current.routes,
      reason: "snapshots cover different rail routes",
    });
  }
  if (baseline.destinationChain !== current.destinationChain) {
    mismatches.push({
      field: "destinationChain",
      baseline: baseline.destinationChain,
      current: current.destinationChain,
      reason: "snapshots filter different destination chains",
    });
  }
  if (baseline.stage !== current.stage) {
    mismatches.push({
      field: "stage",
      baseline: baseline.stage,
      current: current.stage,
      reason: "snapshots filter different missing-proof stages",
    });
  }
  if (baseline.retryClass !== current.retryClass) {
    mismatches.push({
      field: "retryClass",
      baseline: baseline.retryClass,
      current: current.retryClass,
      reason: "snapshots filter different retry classes",
    });
  }
  if (baseline.overdueOnly !== current.overdueOnly) {
    mismatches.push({
      field: "overdueOnly",
      baseline: baseline.overdueOnly,
      current: current.overdueOnly,
      reason: "one snapshot restricts to overdue candidates while the other includes non-due rows",
    });
  }
  if (baseline.recheckAfterMs !== current.recheckAfterMs) {
    mismatches.push({
      field: "recheckAfterMs",
      baseline: baseline.recheckAfterMs,
      current: current.recheckAfterMs,
      reason:
        "recheckAfterMs defines the retry eligibility window; different thresholds classify different transfers as overdue",
    });
  }
  if (baseline.maxCheckFailures !== current.maxCheckFailures) {
    mismatches.push({
      field: "maxCheckFailures",
      baseline: baseline.maxCheckFailures,
      current: current.maxCheckFailures,
      reason:
        "maxCheckFailures defines the held threshold; different values shift transfers between held and overdue",
    });
  }
  return mismatches;
}

function oldestOverdueByMs(report: BacklogInspectionReport): number | null {
  let max: number | null = null;
  for (const candidate of report.candidates) {
    if (!candidate.overdue) continue;
    max = max === null ? candidate.delays.overdueByMs : Math.max(max, candidate.delays.overdueByMs);
  }
  return max;
}

function oldestEligibleAgeMs(report: BacklogInspectionReport): number | null {
  let max: number | null = null;
  for (const candidate of report.candidates) {
    if (candidate.retryState !== "overdue" && candidate.retryState !== "never_checked") continue;
    max = max === null ? candidate.delays.totalAgeMs : Math.max(max, candidate.delays.totalAgeMs);
  }
  return max;
}

function validateSnapshotTimestamp(value: string, label: string): number {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new Error(`${label} snapshot has invalid generatedAt timestamp: ${value}`);
  }
  return ms;
}

/**
 * Compare two public `BacklogInspectionReport` snapshots without mutating state.
 * Refuses to produce numeric deltas when thresholds or filters are incompatible.
 */
export function compareRailSnapshots(
  baseline: BacklogInspectionReport,
  current: BacklogInspectionReport,
): RailSnapshotComparison {
  const baselineMs = validateSnapshotTimestamp(baseline.generatedAt, "baseline");
  const currentMs = validateSnapshotTimestamp(current.generatedAt, "current");

  const mismatches = findThresholdMismatches(baseline.parameters, current.parameters);
  if (mismatches.length > 0) {
    const details = mismatches
      .map(
        (mismatch) =>
          `${mismatch.field} (${JSON.stringify(mismatch.baseline)} vs ${JSON.stringify(mismatch.current)}): ${mismatch.reason}`,
      )
      .join("; ");
    return {
      compatible: false,
      readOnly: true,
      baselineGeneratedAt: baseline.generatedAt,
      currentGeneratedAt: current.generatedAt,
      mismatches,
      explanation: `Cannot compare snapshots with incompatible thresholds or filters: ${details}. Re-capture both snapshots with matching parameters before comparing.`,
    };
  }

  return {
    compatible: true,
    readOnly: true,
    baselineGeneratedAt: baseline.generatedAt,
    currentGeneratedAt: current.generatedAt,
    elapsedMs: currentMs - baselineMs,
    counts: {
      totalMatching: countDelta(baseline.summary.totalMatching, current.summary.totalMatching),
      overdueCount: countDelta(baseline.summary.overdueCount, current.summary.overdueCount),
      heldCount: countDelta(baseline.summary.heldCount, current.summary.heldCount),
      byRetryState: buildRecordDeltas(
        RETRY_STATES,
        baseline.summary.byRetryState,
        current.summary.byRetryState,
      ),
      byStage: buildRecordDeltas(STAGES, baseline.summary.byStage, current.summary.byStage),
      byRetryClass: buildRecordDeltas(
        unionKeys(baseline.summary.byRetryClass, current.summary.byRetryClass),
        baseline.summary.byRetryClass,
        current.summary.byRetryClass,
      ),
      byDestination: buildRecordDeltas(
        unionKeys(baseline.summary.byDestination, current.summary.byDestination),
        baseline.summary.byDestination,
        current.summary.byDestination,
      ),
      byRoute: buildRecordDeltas(
        unionKeys(baseline.summary.byRoute, current.summary.byRoute),
        baseline.summary.byRoute,
        current.summary.byRoute,
      ),
    },
    retryWindows: {
      oldestAgeMs: nullableDelta(baseline.summary.oldestAgeMs, current.summary.oldestAgeMs),
      maxProviderDiscoveryDelayMs: nullableDelta(
        baseline.summary.maxProviderDiscoveryDelayMs,
        current.summary.maxProviderDiscoveryDelayMs,
      ),
      maxReceiptVerificationDelayMs: nullableDelta(
        baseline.summary.maxReceiptVerificationDelayMs,
        current.summary.maxReceiptVerificationDelayMs,
      ),
      oldestOverdueByMs: nullableDelta(
        oldestOverdueByMs(baseline),
        oldestOverdueByMs(current),
      ),
      oldestEligibleAgeMs: nullableDelta(
        oldestEligibleAgeMs(baseline),
        oldestEligibleAgeMs(current),
      ),
    },
  };
}

function formatSigned(delta: number): string {
  return delta > 0 ? `+${String(delta)}` : String(delta);
}

function formatCountDelta(label: string, entry: CountDelta): string {
  return `- ${label}: ${String(entry.baseline)} -> ${String(entry.current)} (${formatSigned(entry.delta)})`;
}

function formatNullableDelta(label: string, entry: NullableDelta): string {
  const before = entry.baseline === null ? "none" : `${String(entry.baseline)}ms`;
  const after = entry.current === null ? "none" : `${String(entry.current)}ms`;
  const delta = entry.delta === null ? "n/a" : `${formatSigned(entry.delta)}ms`;
  return `- ${label}: ${before} -> ${after} (${delta})`;
}

/** Format a rail snapshot comparison as a human-readable incident handoff report. */
export function formatRailSnapshotComparisonText(comparison: RailSnapshotComparison): string {
  if (!comparison.compatible) {
    const lines = [
      `Rail snapshot comparison [read-only] (${comparison.baselineGeneratedAt} vs ${comparison.currentGeneratedAt})`,
      "Status: INCOMPATIBLE THRESHOLDS — numeric comparison skipped",
      comparison.explanation,
      "Mismatched thresholds:",
      ...comparison.mismatches.map(
        (m) =>
          `- ${m.field}: baseline=${JSON.stringify(m.baseline)}, current=${JSON.stringify(m.current)} (${m.reason})`,
      ),
    ];
    return `${lines.join("\n")}\n`;
  }

  const lines = [
    `Rail snapshot comparison [read-only] (${comparison.baselineGeneratedAt} -> ${comparison.currentGeneratedAt}, elapsed=${String(comparison.elapsedMs)}ms)`,
    "Counts:",
    formatCountDelta("totalMatching", comparison.counts.totalMatching),
    formatCountDelta("overdueCount", comparison.counts.overdueCount),
    formatCountDelta("heldCount", comparison.counts.heldCount),
    "Retry states:",
    ...RETRY_STATES.map((state) => formatCountDelta(state, comparison.counts.byRetryState[state])),
    "Oldest retry windows:",
    formatNullableDelta("oldestAgeMs", comparison.retryWindows.oldestAgeMs),
    formatNullableDelta("oldestEligibleAgeMs", comparison.retryWindows.oldestEligibleAgeMs),
    formatNullableDelta("oldestOverdueByMs", comparison.retryWindows.oldestOverdueByMs),
    formatNullableDelta(
      "maxProviderDiscoveryDelayMs",
      comparison.retryWindows.maxProviderDiscoveryDelayMs,
    ),
    formatNullableDelta(
      "maxReceiptVerificationDelayMs",
      comparison.retryWindows.maxReceiptVerificationDelayMs,
    ),
  ];
  return `${lines.join("\n")}\n`;
}
