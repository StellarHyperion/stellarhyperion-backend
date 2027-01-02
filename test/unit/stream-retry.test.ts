/**
 * The live transfer stream advertises a bounded, spec-compliant `retry` directive before its first
 * event and again on its error paths, without changing any event ID.
 */
import { describe, expect, it } from "vitest";

import { loadConfig } from "../../src/config/config.js";
import type { Database } from "../../src/db/pool.js";
import {
  decodeStreamCursor,
  STREAM_CURSOR_TTL_MS,
  STREAM_REPLAY_LIMIT,
  STREAM_RETRY_DEFAULT_MS,
  STREAM_RETRY_MAX_MS,
  streamRetryDelayMs,
  streamRetryDirective,
} from "../../src/http/stream-cursor.js";
import { transferStreamIntervals } from "../../src/http/stream-intervals.js";
import { readStreamDisconnectMetrics } from "../../src/http/stream-disconnect-metrics.js";
import { buildServer } from "../../src/http/server.js";
import { completeEnv } from "../helpers.js";
import { capturingLogger } from "../stellar-fakes.js";
import { parseEventStream } from "../tooling/sse-parser.js";

function transferRow(id: string, delivered: boolean): Record<string, unknown> {
  return {
    id,
    origin_chain: "sepolia",
    route: 0,
    nonce: "42",
    sender: "0x1111",
    token: "0x2222",
    gross_amount: "1000",
    fee: "10",
    net_amount: "990",
    destination_chain: "stellar-testnet",
    destination: "GBB...",
    rail_ref: null,
    origin_block: "100",
    origin_tx: "0xabc",
    observed_at: new Date("2026-10-07T12:00:00Z"),
    attestation_status: delivered ? "delivered" : "attested",
    rail_status: "complete",
    rail_reference: "iris-42",
    attested_at: new Date("2026-10-07T12:01:00Z"),
    last_error: null,
    inbound_delivered: delivered,
    destination_block: delivered ? "500" : null,
    destination_tx: delivered ? "0xdef" : null,
    delivered_at: delivered ? new Date("2026-10-07T12:05:00Z") : null,
    claim_id: null,
    claim_settled: false,
  };
}

/** Serves one transfer; `transitions` decides what a replay/poll read of its history returns. */
class StreamDb {
  constructor(
    private readonly transfer: Record<string, unknown>,
    private readonly transitions: () => readonly Record<string, unknown>[] = () => [],
  ) {}

  query(text: string): Promise<{ rows: readonly Record<string, unknown>[]; rowCount: number }> {
    if (text.includes("rail_attestation_history")) {
      if (text.includes("ORDER BY id DESC")) return Promise.resolve({ rows: [], rowCount: 0 });
      const rows = this.transitions();
      return Promise.resolve({ rows, rowCount: rows.length });
    }
    if (text.includes("outbound_transfer"))
      return Promise.resolve({ rows: [this.transfer], rowCount: 1 });
    return Promise.resolve({ rows: [], rowCount: 0 });
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }
}

function server(db: StreamDb) {
  return buildServer({
    config: loadConfig({ env: completeEnv() }),
    logger: capturingLogger().logger,
    db: db as unknown as Database,
    readiness: [],
  });
}

describe("stream retry policy", () => {
  it("never reconnects sooner than the default or the poll interval, and caps the delay", () => {
    expect(streamRetryDelayMs(transferStreamIntervals({}).poll)).toBe(STREAM_RETRY_DEFAULT_MS);
    expect(streamRetryDelayMs(transferStreamIntervals({ pollIntervalMs: "10000" }).poll)).toBe(
      10_000,
    );
    expect(streamRetryDelayMs(transferStreamIntervals({ pollIntervalMs: "999999" }).poll)).toBe(
      STREAM_RETRY_MAX_MS,
    );
    expect(streamRetryDelayMs(Number.NaN)).toBe(STREAM_RETRY_DEFAULT_MS);
    expect(streamRetryDelayMs(Number.POSITIVE_INFINITY)).toBe(STREAM_RETRY_DEFAULT_MS);
    expect(STREAM_RETRY_MAX_MS * 2).toBeLessThanOrEqual(STREAM_CURSOR_TTL_MS);
  });

  it("formats a digits-only, id-less retry block and refuses out-of-policy values", () => {
    expect(streamRetryDirective(3000)).toBe("retry: 3000\n\n");
    for (const value of [0, 999, 30_001, 1500.5, Number.NaN])
      expect(() => streamRetryDirective(value)).toThrow(RangeError);
  });
});

describe("event-stream parser fixtures", () => {
  it("accepts the directive without dispatching an event or touching the last event ID", () => {
    const parsed = parseEventStream(
      'id: cursor-1\nevent: transfer_update\ndata: {"a":1}\n\n' + streamRetryDirective(5000),
    );
    expect(parsed.reconnectionTime).toBe(5000);
    expect(parsed.events).toEqual([
      { type: "transfer_update", data: '{"a":1}', lastEventId: "cursor-1" },
    ]);
    expect(parsed.lastEventId).toBe("cursor-1");
  });

  it.each(["retry: 3s\n\n", "retry: -1\n\n", "retry: 1e3\n\n", "retry:\n\n", "retry: 3000"])(
    "ignores the non-compliant or unterminated fixture %j",
    (fixture) => {
      expect(parseEventStream(fixture).reconnectionTime).toBeNull();
    },
  );
});

describe("live transfer stream retry directive", () => {
  it("advertises the retry delay before the first event, leaving event IDs unchanged", async () => {
    const app = server(new StreamDb(transferRow("1", true)));
    try {
      const before = readStreamDisconnectMetrics();
      const response = await app.inject("/v1/transfers/1/stream");
      expect(readStreamDisconnectMetrics()).toEqual({
        ...before,
        ordinary_close: before.ordinary_close + 1,
      });
      expect(response.statusCode).toBe(200);
      expect(response.payload.startsWith(`retry: ${String(STREAM_RETRY_DEFAULT_MS)}\n\n`)).toBe(
        true,
      );
      // The rest of the stream keeps its existing id/event/data framing.
      expect(response.payload.slice("retry: 3000\n\n".length)).toMatch(
        /^id: [A-Za-z0-9_-]+\nevent: transfer_update\ndata: /,
      );

      const parsed = parseEventStream(response.payload);
      expect(parsed.retries).toEqual([STREAM_RETRY_DEFAULT_MS]);
      expect(parsed.events.map((event) => event.type)).toEqual(["transfer_update", "complete"]);
      for (const event of parsed.events)
        expect(decodeStreamCursor(event.lastEventId, "1")).toBe("0");
    } finally {
      await app.close();
    }
  });

  it("bounds a client-selected poll interval in the advertised delay", async () => {
    const app = server(new StreamDb(transferRow("1", true)));
    try {
      const slow = await app.inject("/v1/transfers/1/stream?pollIntervalMs=12000");
      expect(parseEventStream(slow.payload).retries).toEqual([12_000]);
      const excessive = await app.inject("/v1/transfers/1/stream?pollIntervalMs=86400000");
      expect(parseEventStream(excessive.payload).retries).toEqual([STREAM_RETRY_MAX_MS]);
    } finally {
      await app.close();
    }
  });

  it("re-advertises the delay before a resync event when the replay window overflows", async () => {
    const overflow = Array.from({ length: STREAM_REPLAY_LIMIT + 1 }, (_, index) => ({
      id: String(index + 1),
    }));
    const app = server(new StreamDb(transferRow("2", false), () => overflow));
    try {
      const response = await app.inject("/v1/transfers/2/stream");
      const parsed = parseEventStream(response.payload);

      expect(parsed.retries).toEqual([STREAM_RETRY_DEFAULT_MS, STREAM_RETRY_DEFAULT_MS]);
      expect(response.payload).toMatch(/retry: 3000\n\nid: [A-Za-z0-9_-]+\nevent: resync\n/);
      expect(parsed.events.map((event) => event.type)).toEqual(["transfer_update", "resync"]);
      expect(JSON.parse(parsed.events[1]?.data ?? "null")).toMatchObject({
        error: "cursor_expired",
        resync: true,
      });
      for (const event of parsed.events)
        expect(decodeStreamCursor(event.lastEventId, "2")).toBe("0");
    } finally {
      await app.close();
    }
  });

  it("re-advertises the delay before closing on a failed poll", async () => {
    const app = server(
      new StreamDb(transferRow("3", false), () => {
        throw new Error("database unavailable");
      }),
    );
    try {
      const response = await app.inject("/v1/transfers/3/stream");
      const parsed = parseEventStream(response.payload);

      expect(parsed.retries).toEqual([STREAM_RETRY_DEFAULT_MS, STREAM_RETRY_DEFAULT_MS]);
      expect(parsed.events.map((event) => event.type)).toEqual(["transfer_update"]);
      expect(response.payload).not.toContain("database unavailable");
    } finally {
      await app.close();
    }
  });
});
