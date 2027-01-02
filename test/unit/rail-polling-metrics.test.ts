import { beforeEach, describe, expect, it } from "vitest";
import {
  readRailPollingMetrics,
  recordRailBatchQuery,
  recordRailCandidateExamined,
  recordRailPollingOutcome,
  recordRailVerifiedResult,
  resetRailPollingMetricsForTests,
} from "../../src/rails/polling-metrics.js";

describe("rail polling efficiency metrics", () => {
  beforeEach(() => {
    resetRailPollingMetricsForTests();
  });

  it("counts batch queries, candidates examined, verified results, and broad outcome classes", () => {
    recordRailBatchQuery("cctp");
    recordRailBatchQuery("cctp");
    recordRailCandidateExamined("cctp");
    recordRailCandidateExamined("cctp");
    recordRailPollingOutcome("cctp", "provider_empty_response");
    recordRailPollingOutcome("cctp", "provider_found");
    recordRailVerifiedResult("cctp");
    recordRailPollingOutcome("cctp", "provider_failed_request");

    expect(readRailPollingMetrics()).toEqual({
      cctp: {
        batchQueries: 2,
        candidatesExamined: 2,
        verifiedResults: 1,
        outcomes: {
          provider_found: 1,
          provider_empty_response: 1,
          provider_failed_request: 1,
        },
      },
    });
  });

  it("keeps rail buckets separate and never records transaction-hash labels", () => {
    recordRailBatchQuery("axelar");
    recordRailPollingOutcome("axelar", "provider_empty_response");
    recordRailBatchQuery(`0x${"ab".repeat(32)}`);
    recordRailBatchQuery("cd".repeat(32));

    const metrics = readRailPollingMetrics();
    expect(Object.keys(metrics)).toEqual(["axelar", "unknown"]);
    expect(metrics.unknown?.batchQueries).toBe(2);
    expect(JSON.stringify(metrics)).not.toContain("0x");
  });
});
