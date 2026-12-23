/**
 * The operator summary for one keeper job: read-only, allow-listed, and explicit about unknown IDs.
 */
import { describe, expect, it } from "vitest";

import {
  classifyKeeperFailure,
  parseKeeperSummaryArguments,
  summarizeKeeperJob,
  type KeeperJobLike,
  type KeeperJobReader,
} from "../../src/keeper/job-summary.js";
import { loadConfig } from "../../src/config/config.js";
import { KeeperWorker } from "../../src/keeper/worker.js";
import { completeEnv } from "../helpers.js";
import { RecordingDb, capturingLogger } from "../stellar-fakes.js";

const REDIS_URL = "redis://:queue-password@redis.internal:6379/4";

/** A BullMQ-shaped job that also carries everything the summary must not repeat. */
function failedJob(name: string, failedReason: string): KeeperJobLike & Record<string, unknown> {
  return {
    name,
    attemptsMade: 1,
    failedReason,
    finishedOn: Date.UTC(2026, 11, 18, 9, 30),
    stacktrace: [`Error: ${failedReason}\n    at connect (${REDIS_URL})`],
    data: { claimIds: ["7"], secret: "SBPRIVATESIGNERSEED" },
    opts: { attempts: 1, removeOnFail: { age: 2_592_000, count: 5_000 } },
    queueQualifiedName: "bull:hyperion-keeper",
    getState: () => Promise.resolve("failed"),
  };
}

/** Lookup-only queue fake that records every call so a write would be visible. */
class FakeQueue implements KeeperJobReader {
  readonly calls: string[] = [];
  constructor(private readonly jobs: Readonly<Record<string, KeeperJobLike>>) {}
  getJob(jobId: string): Promise<KeeperJobLike | undefined> {
    this.calls.push(`getJob:${jobId}`);
    return Promise.resolve(this.jobs[jobId]);
  }
}

describe("keeper failed job summary", () => {
  it("summarizes a failed job with its public kind, category and next action", async () => {
    const queue = new FakeQueue({
      "42": failedJob(
        "claim-settlement",
        "Keeper broadcast outcome is unknown; reconcile the saved public hash before retry.",
      ),
    });

    const summary = await summarizeKeeperJob(queue, "42");

    expect(summary).toEqual({
      schemaVersion: 1,
      status: "failed",
      jobId: "42",
      kind: "claim-settlement",
      state: "failed",
      category: "unresolved_submission",
      nextAction: expect.stringContaining("npm run keeper:requeue reconciles") as unknown,
      requeueEligible: true,
      attemptsMade: 1,
      failedAt: "2026-12-18T09:30:00.000Z",
    });
    expect(queue.calls).toEqual(["getJob:42"]);
  });

  it("redacts queue configuration, payloads and raw failure details", async () => {
    const reason = `Keeper RPC network could not be verified via ${REDIS_URL}`;
    const queue = new FakeQueue({ "9": failedJob("ttl-bump", reason) });

    const shared = JSON.stringify(await summarizeKeeperJob(queue, "9"));

    for (const secret of [
      REDIS_URL,
      "queue-password",
      "redis.internal",
      "hyperion-keeper",
      "SBPRIVATESIGNERSEED",
      "removeOnFail",
      "stacktrace",
      reason,
    ])
      expect(shared).not.toContain(secret);
    expect(JSON.parse(shared)).toMatchObject({ kind: "ttl-bump", category: "network_unverified" });
  });

  it("returns a clear not-found response for an unknown job ID", async () => {
    const summary = await summarizeKeeperJob(new FakeQueue({}), "does-not-exist");

    expect(summary).toEqual({
      schemaVersion: 1,
      status: "not_found",
      jobId: "does-not-exist",
      message: expect.stringContaining("No retained keeper job has this ID") as unknown,
    });
  });

  it("does not invent a failure for a job that has not failed", async () => {
    const job = { ...failedJob("ttl-bump", ""), getState: () => Promise.resolve("completed") };
    const summary = await summarizeKeeperJob(new FakeQueue({ "5": job }), "5");

    expect(summary).toMatchObject({ status: "not_failed", kind: "ttl-bump", state: "completed" });
    expect(summary).not.toHaveProperty("category");
  });

  it("reports retired or unknown job kinds as unsupported and not requeueable", async () => {
    const queue = new FakeQueue({
      "3": failedJob("gas-topup", "unknown keeper job name: gas-topup"),
    });

    expect(await summarizeKeeperJob(queue, "3")).toMatchObject({
      kind: "unsupported",
      category: "unsupported_job",
      requeueEligible: false,
    });
  });

  it.each([
    ["Keeper maintenance is paused.", "maintenance_paused"],
    ["Keeper daily spending cap reached.", "spending_cap_reached"],
    [
      "Keeper transaction outcome is not terminal; failed job recovery is blocked.",
      "unresolved_submission",
    ],
    ["Keeper checkpoint contains an invalid public hash.", "unresolved_submission"],
    ["Keeper transaction failed on chain.", "transaction_failed"],
    ["Keeper submission rejected by RPC.", "transaction_failed"],
    ["Keeper RPC network mismatch; failed job recovery is blocked.", "network_unverified"],
    ["Keeper signer is unfunded.", "signer_unavailable"],
    ["Keeper signer lease is held by another replica.", "signer_unavailable"],
    ["Claim settlement batch contains duplicate IDs.", "invalid_payload"],
    ["Claim IDs must be unsigned decimal strings.", "invalid_payload"],
    ["socket hang up", "unclassified"],
  ] as const)("classifies %j as %s", (reason, category) => {
    expect(classifyKeeperFailure("claim-settlement", reason)).toBe(category);
  });

  it("marks invalid payloads as not requeueable", async () => {
    const queue = new FakeQueue({
      "8": failedJob("claim-settlement", "Claim ID exceeds the Stellar u64 range."),
    });
    expect(await summarizeKeeperJob(queue, "8")).toMatchObject({
      category: "invalid_payload",
      requeueEligible: false,
    });
  });

  it("rejects empty, oversized or control-character job IDs before any lookup", async () => {
    const queue = new FakeQueue({});
    for (const jobId of ["", "   ", "x".repeat(201), "1\n2"])
      await expect(summarizeKeeperJob(queue, jobId)).rejects.toThrow(/1 to 200 printable/);
    expect(queue.calls).toEqual([]);
  });

  it("parses the CLI arguments", () => {
    expect(parseKeeperSummaryArguments(["--job-id", "42"])).toEqual({ jobId: "42" });
    expect(parseKeeperSummaryArguments(["--help"])).toBeNull();
    expect(() => parseKeeperSummaryArguments([])).toThrow(/--job-id/);
    expect(() => parseKeeperSummaryArguments(["--job-id", "--help"])).toThrow(/requires a value/);
    expect(() => parseKeeperSummaryArguments(["--job-id", "1", "--force"])).toThrow(/exactly/);
  });

  it("refuses from a keeper worker whose queue is not running", async () => {
    const worker = new KeeperWorker(
      loadConfig({ env: completeEnv() }),
      new RecordingDb(),
      capturingLogger().logger,
    );
    await expect(worker.failedJobSummary("42")).rejects.toThrow(/not running/);
  });
});
