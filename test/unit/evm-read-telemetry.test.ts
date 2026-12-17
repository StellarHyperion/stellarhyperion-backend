import { describe, expect, it } from "vitest";

import type { EvmClient, LogQuery, RawEvmLog } from "../../src/chains/evm/client.js";
import { fetchEvmLogsAdaptive } from "../../src/chains/evm/logs.js";
import {
  EvmReadTelemetry,
  instrumentEvmClient,
  observeEvmRead,
} from "../../src/chains/evm/telemetry.js";

const ROUTER = "0x0000000000000000000000000000000000000001" as const;

describe("independent EVM checkpoint and log read timings (#436)", () => {
  it("records fast-path and retry timings independently with a deterministic clock", async () => {
    const clock = { value: 0 };
    const telemetry = new EvmReadTelemetry();
    const source: EvmClient = {
      chainId: () => Promise.resolve(1),
      blockNumber: () => {
        clock.value += 5;
        return Promise.resolve(100n);
      },
      logs: () => {
        clock.value += 7;
        return Promise.resolve([] as readonly RawEvmLog[]);
      },
      blocks: () => {
        clock.value += 3;
        return Promise.resolve(new Map<bigint, { hash: `0x${string}`; timestamp: bigint }>());
      },
    };
    const client = instrumentEvmClient(source, {
      telemetry,
      provider: "primary",
      now: () => clock.value,
    });

    // Checkpoint fast path: head read plus block metadata read, timed separately from logs.
    await client.blockNumber();
    await client.blocks([100n]);
    // Log fast path: one provider call with no retry.
    await client.logs({ address: ROUTER, fromBlock: 1n, toBlock: 2n });

    // Checkpoint retry path: a single timed operation containing two provider attempts.
    await observeEvmRead(
      {
        telemetry,
        kind: "checkpoint",
        provider: "fallback",
        attempts: 2,
        now: () => clock.value,
      },
      () => {
        clock.value += 13;
        return Promise.resolve(null);
      },
    );

    // Log retry path: the provider rejects the wide range, so adaptive retrieval splits it.
    const retryingLogs: Pick<EvmClient, "logs"> = {
      logs: (query: LogQuery) => {
        clock.value += query.toBlock - query.fromBlock > 1n ? 10 : 4;
        if (query.toBlock - query.fromBlock > 1n) {
          return Promise.reject(new Error("query returned more than 10000 results"));
        }
        return Promise.resolve([] as readonly RawEvmLog[]);
      },
    };
    await fetchEvmLogsAdaptive(
      retryingLogs,
      { address: ROUTER, fromBlock: 1n, toBlock: 4n },
      undefined,
      { telemetry, provider: "primary", now: () => clock.value },
    );

    const snapshot = telemetry.snapshot();
    const checkpointPrimary = snapshot.checkpoint.primary;
    expect(checkpointPrimary.count).toBe(2);
    expect(checkpointPrimary.fastPathCount).toBe(2);
    expect(checkpointPrimary.retryCount).toBe(0);
    expect(checkpointPrimary.fastPath.avgMs).toBe(4);

    const checkpointRetry = snapshot.checkpoint.fallback;
    expect(checkpointRetry.count).toBe(1);
    expect(checkpointRetry.fastPathCount).toBe(0);
    expect(checkpointRetry.retryCount).toBe(1);
    expect(checkpointRetry.retry.avgMs).toBe(13);

    const logsPrimary = snapshot.logs.primary;
    expect(logsPrimary.count).toBe(2);
    expect(logsPrimary.fastPathCount).toBe(1);
    expect(logsPrimary.fastPath.avgMs).toBe(7);
    expect(logsPrimary.retryCount).toBe(1);
    expect(logsPrimary.retry.avgMs).toBe(18);

    // Checkpoint and log buckets never leak into each other.
    expect(snapshot.checkpoint.primary.fastPath.avgMs).not.toBe(
      snapshot.logs.primary.fastPath.avgMs,
    );
    expect(snapshot.log).toBe(snapshot.logs);
  });

  it("keeps bounded samples per bucket and stores no provider URLs", () => {
    const telemetry = new EvmReadTelemetry(2);
    for (const durationMs of [1, 2, 3]) {
      telemetry.record({
        kind: "logs",
        provider: "primary",
        durationMs,
        ok: true,
      });
    }
    const stats = telemetry.snapshot().logs.primary;
    expect(stats.count).toBe(3);
    expect(stats.sampleCount).toBe(2);
    expect(stats.minMs).toBe(2);
    expect(stats.maxMs).toBe(3);
    expect(JSON.stringify(telemetry.snapshot())).not.toMatch(/https?:\/\//);
  });
});
