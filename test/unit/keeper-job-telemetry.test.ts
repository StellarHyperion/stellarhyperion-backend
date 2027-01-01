import { describe, expect, it } from "vitest";

import {
  KEEPER_EXECUTION_BUCKETS_MS,
  KEEPER_JOB_TELEMETRY_LABELS,
  KEEPER_QUEUE_DELAY_BUCKETS_MS,
  KeeperJobTelemetry,
  measureKeeperJob,
} from "../../src/keeper/telemetry.js";

describe("keeper job telemetry", () => {
  it("publishes stable labels for TTL and claims with separate bounded histograms", async () => {
    const telemetry = new KeeperJobTelemetry();
    const startedAt = Date.now() - 100;

    await measureKeeperJob("ttl-bump", startedAt, () => Promise.resolve("ttl"), telemetry);
    await measureKeeperJob(
      "claim-settlement",
      startedAt,
      () => Promise.resolve("claims"),
      telemetry,
    );

    const snapshot = telemetry.snapshot();
    expect(Object.keys(snapshot.queueDelayMs)).toEqual([...KEEPER_JOB_TELEMETRY_LABELS]);
    expect(Object.keys(snapshot.executionMs)).toEqual([...KEEPER_JOB_TELEMETRY_LABELS]);
    expect(snapshot.queueDelayMs["ttl-bump"].count).toBe(1);
    expect(snapshot.queueDelayMs["claim-settlement"].count).toBe(1);
    expect(snapshot.executionMs["ttl-bump"].count).toBe(1);
    expect(snapshot.executionMs["claim-settlement"].count).toBe(1);
    expect(snapshot.queueDelayMs["ttl-bump"].buckets.map((bucket) => bucket.le)).toEqual([
      ...KEEPER_QUEUE_DELAY_BUCKETS_MS,
    ]);
    expect(snapshot.executionMs["claim-settlement"].buckets.map((bucket) => bucket.le)).toEqual([
      ...KEEPER_EXECUTION_BUCKETS_MS,
    ]);
  });

  it("ignores unknown labels and never carries signer or transaction identifiers", async () => {
    const telemetry = new KeeperJobTelemetry();

    await measureKeeperJob(
      "ttl-bump",
      undefined,
      () => Promise.reject(new Error("secret signer GABC123 and tx deadbeef")),
      telemetry,
    ).catch(() => undefined);
    await measureKeeperJob("GABC123", Date.now(), () => Promise.resolve("ignored"), telemetry);
    telemetry.observeExecution("deadbeef", 10);

    const snapshot = telemetry.snapshot();
    expect(Object.keys(snapshot.executionMs)).toEqual([...KEEPER_JOB_TELEMETRY_LABELS]);
    expect(snapshot.queueDelayMs["ttl-bump"].count).toBe(0);
    expect(snapshot.executionMs["ttl-bump"].count).toBe(1);
    expect(JSON.stringify(snapshot)).not.toContain("GABC123");
    expect(JSON.stringify(snapshot)).not.toContain("deadbeef");
  });
});
