/**
 * Unit tests for the REST API surface.
 *
 * Verifies endpoint routing, JSON response formatting, 404 handlers,
 * and lifecycle stage derivation without requiring a live Postgres instance.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { loadConfig } from "../../src/config/config.js";
import type { Database } from "../../src/db/pool.js";
import {
  MAX_ROUTE_HEALTH_HISTORY_LIMIT,
  ROUTE_HEALTH_HISTORY_RETENTION,
  ROUTE_HEALTH_SAMPLE_AGE_POLICY,
} from "../../src/http/routes/routes.js";
import { buildServer } from "../../src/http/server.js";
import { completeEnv } from "../helpers.js";
import { capturingLogger } from "../stellar-fakes.js";

const transferListContract = JSON.parse(
  readFileSync(new URL("../fixtures/transfer-list-contract.json", import.meta.url), "utf8"),
) as {
  full: {
    transfers: unknown[];
    limit: number;
    offset: number;
    count: number;
  };
  summary: {
    transfers: unknown[];
    limit: number;
    offset: number;
    count: number;
  };
};

/** Mock database for HTTP unit testing. */
class MockDb {
  constructor(public queryMap: Record<string, readonly Record<string, unknown>[]>) {}

  query(
    text: string,
    params: readonly unknown[] = [],
  ): Promise<{ rows: readonly Record<string, unknown>[]; rowCount: number }> {
    if (text.includes("/* historical_coverage_snapshot */"))
      return Promise.resolve({
        rows: [
          {
            snapshot: {
              historyGaps: { open: "0", reconciling: "0", reconciled: "0" },
              sources: [],
            },
          },
        ],
        rowCount: 1,
      });
    if (text.includes("/* proof_rejection_metrics */"))
      return Promise.resolve({ rows: [], rowCount: 0 });
    if (text.includes("/* worker_run_history */"))
      return Promise.resolve({ rows: [], rowCount: 0 });
    for (const [key, rows] of Object.entries(this.queryMap)) {
      if (text.includes(key)) {
        if (text.includes("WHERE t.id = $1") && params.length > 0) {
          const id = String(params[0]);
          const filtered = rows.filter((r) => String(r.id) === id);
          return Promise.resolve({ rows: filtered, rowCount: filtered.length });
        }
        return Promise.resolve({ rows, rowCount: rows.length });
      }
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }
}

describe("REST API endpoints", () => {
  const config = loadConfig({ env: completeEnv() });
  const { logger } = capturingLogger();

  it.each([
    [400, "bad_request"],
    [404, "not_found"],
    [408, "timeout"],
    [503, "unavailable"],
    [504, "timeout"],
    [500, "internal_error"],
  ] as const)("normalizes HTTP %s without exposing database details", async (statusCode, code) => {
    const app = buildServer({
      config,
      logger,
      db: new MockDb({}) as unknown as Database,
      readiness: [],
    });
    app.get("/test/error", () => {
      throw Object.assign(
        new Error("SELECT private_table; postgres://user:password@database/private"),
        { statusCode },
      );
    });
    const response = await app.inject({ method: "GET", url: "/test/error" });
    expect(response.statusCode).toBe(statusCode);
    expect(response.json()).toMatchObject({ code });
    expect(response.body).not.toMatch(/private_table|password|postgres:/);
    await app.close();
  });

  it("exposes request IDs to cross-origin clients on success and errors", async () => {
    const app = buildServer({
      config,
      logger,
      db: new MockDb({}) as unknown as Database,
      readiness: [],
    });
    app.get("/test/request-id", (request) => ({ requestId: request.id }));

    const preflight = await app.inject({
      method: "OPTIONS",
      url: "/test/request-id",
      headers: {
        origin: "https://consumer.example",
        "access-control-request-method": "GET",
      },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers["access-control-expose-headers"]).toMatch(
      /(?:^|,\s*)X-Request-Id(?:,|$)/i,
    );

    const success = await app.inject({
      method: "GET",
      url: "/test/request-id",
      headers: { origin: "https://consumer.example" },
    });
    expect(success.headers["x-request-id"]).toBe(success.json().requestId);

    const error = await app.inject({
      method: "GET",
      url: "/no-such-route",
      headers: { origin: "https://consumer.example" },
    });
    expect(error.headers["x-request-id"]).toBe(error.json().requestId);

    await app.close();
  });

  it("#408 admits Last-Event-ID in cross-origin stream preflights so SSE clients can resume", async () => {
    const app = buildServer({
      config,
      logger,
      db: new MockDb({}) as unknown as Database,
      readiness: [],
    });

    const preflight = await app.inject({
      method: "OPTIONS",
      url: "/v1/transfers/1/stream",
      headers: {
        origin: "https://consumer.example",
        "access-control-request-method": "GET",
        "access-control-request-headers": "last-event-id",
      },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe("*");
    expect(preflight.headers["access-control-allow-headers"]).toMatch(
      /(?:^|,\s*)Last-Event-ID(?:,|$)/i,
    );

    await app.close();
  });

  it("preserves legacy route error and adds the stable validation category", async () => {
    const app = buildServer({
      config,
      logger,
      db: new MockDb({}) as unknown as Database,
      readiness: [],
    });
    const response = await app.inject({
      method: "GET",
      url: "/v1/transfers?cursor=invalid",
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: "bad_request", error: "invalid_cursor" });
    await app.close();
  });

  it("serves transfer status by origin chain and nonce", async () => {
    const db = new MockDb({
      outbound_transfer: [
        {
          id: "1",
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
          attestation_status: "attested",
          rail_status: "complete token=provider-secret",
          verification_failure: "recipient_mismatch",
          rail_reference: "iris-42",
          attested_at: new Date("2026-10-07T12:01:00Z"),
          last_error: null,
          inbound_delivered: false,
          destination_block: null,
          destination_tx: null,
          delivered_at: null,
          claim_id: null,
          claim_settled: false,
        },
      ],
    });

    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });

    const res = await app.inject({
      method: "GET",
      url: "/v1/transfers/sepolia/42",
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.id).toBe("1");
    expect(body.stage).toBe("delivering");
    expect(body.origin.chain).toBe("sepolia");
    expect(body.origin.nonce).toBe("42");
    expect(body.rail.status).toBe("attested");
    expect(body.rail.verificationFailure).toBe("recipient_mismatch");
    expect(body.rail.railStatus).not.toContain("provider-secret");
    expect(body.rail.reference).toBe("iris-42");
  });

  it.each([
    { label: "zero fee", budget: 500000n, deduction: 0n, payout: 99700000n },
    { label: "one-unit fee", budget: 500000n, deduction: 1n, payout: 99699999n },
    {
      label: "maximum valid fee",
      budget: 99699999n,
      deduction: 99699999n,
      payout: 1n,
    },
  ])(
    "publishes exact CCTP totals for the $label boundary",
    async ({ budget, deduction, payout }) => {
      const db = new MockDb({
        outbound_transfer: [
          {
            id: "7",
            origin_chain: "stellar-testnet",
            origin_router: "",
            route: 0,
            nonce: "8",
            sender: "GABC",
            token: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
            gross_amount: "1000000000",
            fee: "3000000",
            net_amount: "997000000",
            destination_chain: "sepolia",
            destination: `0x${"00".repeat(12)}${"11".repeat(20)}`,
            rail_ref: null,
            origin_block: "100",
            origin_tx: `0x${"22".repeat(32)}`,
            observed_at: new Date("2026-10-07T12:00:00Z"),
            attestation_status: "delivered",
            rail_status: "complete",
            verification_failure: null,
            rail_reference: null,
            attested_at: new Date("2026-10-07T12:01:00Z"),
            last_error: null,
            inbound_delivered: true,
            destination_block: "200",
            destination_tx: `0x${"33".repeat(32)}`,
            received_token: "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238",
            received_amount: payout.toString(),
            cctp_burned_amount_source_units: "997000000",
            cctp_forwarding_budget_destination_units: budget.toString(),
            cctp_executed_deduction_destination_units: deduction.toString(),
            cctp_actual_payout_destination_units: payout.toString(),
            delivered_at: new Date("2026-10-07T12:02:00Z"),
            claim_id: null,
            claim_settled: false,
          },
        ],
      });

      const app = buildServer({
        config,
        logger,
        db: db as unknown as Database,
        readiness: [],
      });

      const res = await app.inject({
        method: "GET",
        url: "/v1/transfers/stellar-testnet/8",
      });

      expect(res.statusCode).toBe(200);
      const destination = res.json().destination;
      expect(destination.amount).toBe(payout.toString());
      const evidence = destination.cctpFeeReconciliation;
      expect(evidence).toEqual({
        burnedAmount: { amount: "997000000", unit: "USDC", decimals: 7 },
        forwardingBudget: { amount: budget.toString(), unit: "USDC", decimals: 6 },
        executedDeduction: { amount: deduction.toString(), unit: "USDC", decimals: 6 },
        actualPayout: { amount: payout.toString(), unit: "USDC", decimals: 6 },
        plannedMinimum: { amount: (99700000n - budget).toString(), unit: "USDC", decimals: 6 },
      });
      expect(
        Object.values(evidence).every((item) => {
          return (
            typeof item === "object" &&
            item !== null &&
            "amount" in item &&
            typeof (item as Record<string, unknown>).amount === "string"
          );
        }),
      ).toBe(true);
      await app.close();
    },
  );

  it("returns 404 when transfer is not found", async () => {
    const db = new MockDb({});
    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });

    const res = await app.inject({
      method: "GET",
      url: "/v1/transfers/sepolia/999",
    });

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe("not_found");
    expect(res.json().code).toBe("not_found");
  });

  it("uses a stable error code without exposing route details", async () => {
    const app = buildServer({
      config,
      logger,
      db: new MockDb({}) as unknown as Database,
      readiness: [],
    });
    const res = await app.inject({ method: "GET", url: "/no-such-route?secret=not-for-response" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: "not_found", code: "not_found" });
    expect(res.body).not.toContain("secret");
  });

  it("lists transfers with pagination metadata", async () => {
    const db = new MockDb({
      outbound_transfer: [
        {
          id: "1",
          origin_chain: "sepolia",
          route: 0,
          nonce: "1",
          sender: "0x1111",
          token: "0x2222",
          gross_amount: "100",
          fee: "1",
          net_amount: "99",
          destination_chain: "stellar-testnet",
          destination: "GBB...",
          rail_ref: null,
          origin_block: "10",
          origin_tx: "0x1",
          observed_at: new Date("2026-10-07T12:00:00Z"),
          attestation_status: null,
          rail_status: null,
          rail_reference: null,
          attested_at: null,
          last_error: null,
          inbound_delivered: false,
          destination_block: null,
          destination_tx: null,
          delivered_at: null,
          claim_id: null,
          claim_settled: false,
        },
      ],
    });

    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });

    const res = await app.inject({
      method: "GET",
      url: "/v1/transfers?limit=10&offset=0",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(transferListContract.full);

    const summary = await app.inject({
      method: "GET",
      url: "/v1/transfers?limit=10&offset=0&projection=summary",
    });
    expect(summary.statusCode).toBe(200);
    expect(summary.json()).toEqual(transferListContract.summary);
  });

  it("serves parked claims list and by id", async () => {
    const db = new MockDb({
      pending_claim: [
        {
          id: "3",
          chain: "stellar-testnet",
          claim_id: "5",
          recipient: "GAA...",
          token: "CAS...",
          amount: "5000",
          route: 0,
          source_chain: "sepolia",
          source_nonce: "12",
          created_at: new Date("2026-10-07T10:00:00Z"),
          settled: false,
          observed_at: new Date("2026-10-07T10:00:00Z"),
        },
      ],
    });

    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });

    const byIdRes = await app.inject({
      method: "GET",
      url: "/v1/claims/stellar-testnet/5",
    });

    expect(byIdRes.statusCode).toBe(200);
    const claim = byIdRes.json();
    expect(claim.claimId).toBe("5");
    expect(claim.settled).toBe(false);

    const listRes = await app.inject({
      method: "GET",
      url: "/v1/claims?settled=false",
    });

    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().claims).toHaveLength(1);
  });

  it("serves route health with blocker labels", async () => {
    const db = new MockDb({
      route_health: [
        {
          origin_chain: "stellar-testnet",
          destination_chain: "sepolia",
          route: 0,
          token: "CAS...",
          available: true,
          blocker: 0,
          flow_available: "10000000",
          observed_at: new Date("2026-10-07T12:00:00Z"),
        },
      ],
    });

    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });

    const res = await app.inject({
      method: "GET",
      url: "/v1/routes/health",
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.routes).toHaveLength(1);
    expect(body.routes[0].available).toBe(true);
    expect(body.routes[0].blocker.code).toBe(0);
    expect(body.routes[0].blocker.label).toBe("Ready");
    expect(body.sampleAgePolicy).toEqual(ROUTE_HEALTH_SAMPLE_AGE_POLICY);
    expect(typeof body.routes[0].sampleAgeMs).toBe("number");
    expect(typeof body.routes[0].stale).toBe("boolean");
  });

  it("filters route health by exact destination and asset", async () => {
    const queries: { text: string; params: readonly unknown[] }[] = [];
    const asset = `0x${"aB".repeat(20)}`;
    const db = {
      query: (text: string, params: readonly unknown[] = []) => {
        queries.push({ text, params });
        return Promise.resolve({
          rows: [
            {
              origin_chain: "stellar-testnet",
              destination_chain: "sepolia",
              route: 0,
              token: asset.toLowerCase(),
              available: true,
              blocker: 0,
              flow_available: "10000000",
              observed_at: new Date("2026-10-07T12:00:00Z"),
            },
          ],
          rowCount: 1,
        });
      },
      ping: () => Promise.resolve(),
    };

    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });
    const res = await app.inject({
      method: "GET",
      url: `/v1/routes/health?destination=sepolia&asset=${asset}`,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ count: 1 });
    expect(res.json().routes[0].token).toBe(asset.toLowerCase());
    expect(queries[0]?.text).toContain("destination_chain = $1");
    expect(queries[0]?.text).toContain("lower(token) = lower($2)");
    expect(queries[0]?.params).toEqual(["sepolia", asset]);
  });

  it("returns an empty route health set for a valid filter with no matches", async () => {
    const db = {
      query: () => Promise.resolve({ rows: [], rowCount: 0 }),
      ping: () => Promise.resolve(),
    };
    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });

    const res = await app.inject({
      method: "GET",
      url: "/v1/routes/health?destination=sepolia&asset=USDC",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ routes: [], count: 0 });
  });

  it.each([
    ["unknown destination", "/v1/routes/health?destination=not-a-chain"],
    ["malformed asset", "/v1/routes/health?asset=0xnothex"],
    ["repeated asset", "/v1/routes/health?asset=USDC&asset=USDT"],
    ["repeated destination", "/v1/routes/health?destination=sepolia&destination=sepolia"],
    ["ambiguous destination", "/v1/routes/health?destination=sepolia&destinationChain=sepolia"],
    ["ambiguous asset", "/v1/routes/health?asset=USDC&token=USDT"],
    ["empty destination", "/v1/routes/health?destination="],
    ["oversized asset", `/v1/routes/health?asset=${"A".repeat(65)}`],
    ["empty asset", "/v1/routes/health?asset="],
  ])("rejects an invalid route health filter: %s", async (_name, url) => {
    const db = new MockDb({});
    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });

    const res = await app.inject({ method: "GET", url });

    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("bad_request");
  });

  it("#390 exposes sample-age policy and stale hint without rewriting route availability", async () => {
    vi.useFakeTimers();
    try {
      const now = new Date("2026-10-07T12:05:00.000Z");
      vi.setSystemTime(now);

      const staleObservedAt = new Date(
        now.getTime() - ROUTE_HEALTH_SAMPLE_AGE_POLICY.maxSampleAgeMs - 1_000,
      );
      const freshObservedAt = new Date(now.getTime() - 10_000);

      const db = new MockDb({
        route_health: [
          {
            origin_chain: "stellar-testnet",
            destination_chain: "sepolia",
            route: 0,
            token: "CAS_STALE_AVAILABLE",
            available: true,
            blocker: 0,
            flow_available: "10000000",
            observed_at: staleObservedAt,
          },
          {
            origin_chain: "stellar-testnet",
            destination_chain: "sepolia",
            route: 1,
            token: "CAS_FRESH_UNAVAILABLE",
            available: false,
            blocker: 1,
            flow_available: "0",
            observed_at: freshObservedAt,
          },
        ],
      });

      const app = buildServer({
        config,
        logger,
        db: db as unknown as Database,
        readiness: [],
      });

      const res = await app.inject({
        method: "GET",
        url: "/v1/routes/health",
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.sampleAgePolicy).toEqual(ROUTE_HEALTH_SAMPLE_AGE_POLICY);
      expect(body.routes).toHaveLength(2);

      // Stale sample keeps original available: true
      expect(body.routes[0]).toMatchObject({
        token: "CAS_STALE_AVAILABLE",
        available: true,
        sampleAgeMs: ROUTE_HEALTH_SAMPLE_AGE_POLICY.maxSampleAgeMs + 1_000,
        stale: true,
      });

      // Fresh sample does not claim route is usable when original available is false
      expect(body.routes[1]).toMatchObject({
        token: "CAS_FRESH_UNAVAILABLE",
        available: false,
        sampleAgeMs: 10_000,
        stale: false,
      });

      await app.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("#393 scopes route-health ETags to filters and schema version and returns 304 when unchanged", async () => {
    vi.useFakeTimers();
    try {
      const now = new Date("2026-10-07T12:05:00.000Z");
      vi.setSystemTime(now);
      const observedAt = new Date(now.getTime() - 10_000);

      const db = new MockDb({
        route_health: [
          {
            origin_chain: "stellar-testnet",
            destination_chain: "sepolia",
            route: 0,
            token: "USDC",
            available: true,
            blocker: 0,
            flow_available: "10000000",
            observed_at: observedAt,
          },
          {
            origin_chain: "stellar-testnet",
            destination_chain: "sepolia",
            route: 1,
            token: "USDC",
            available: false,
            blocker: 1,
            flow_available: "0",
            observed_at: observedAt,
          },
        ],
      });

      const app = buildServer({
        config,
        logger,
        db: db as unknown as Database,
        readiness: [],
      });

      const filteredV1 = await app.inject({
        method: "GET",
        url: "/v1/routes/health?route=0",
      });
      expect(filteredV1.statusCode).toBe(200);
      expect(filteredV1.json().routes).toHaveLength(1);
      expect(filteredV1.headers["cache-control"]).toBe(
        "private, no-cache, max-age=0, must-revalidate",
      );
      const etagV1 = filteredV1.headers.etag;
      expect(etagV1).toBeDefined();

      // Advance clock slightly (without crossing stale threshold): ETag stays valid -> 304
      vi.setSystemTime(new Date(now.getTime() + 5_000));
      const unchanged = await app.inject({
        method: "GET",
        url: "/v1/routes/health?route=0",
        headers: { "if-none-match": `W/${etagV1}` },
      });
      expect(unchanged.statusCode).toBe(304);
      expect(unchanged.payload).toBe("");
      expect(unchanged.headers.etag).toBe(etagV1);

      // Different filter produces a different ETag and does not 304
      const otherFilter = await app.inject({
        method: "GET",
        url: "/v1/routes/health?route=1",
        headers: { "if-none-match": etagV1 },
      });
      expect(otherFilter.statusCode).toBe(200);
      expect(otherFilter.json().routes).toHaveLength(1);
      expect(otherFilter.headers.etag).not.toBe(etagV1);

      // Different schema version produces a different ETag and does not 304
      const filteredV11 = await app.inject({
        method: "GET",
        url: "/v1/routes/health?route=0",
        headers: { "x-api-schema-version": "1.1", "if-none-match": etagV1 },
      });
      expect(filteredV11.statusCode).toBe(200);
      expect(filteredV11.headers.etag).not.toBe(etagV1);

      // Invalid filter returns 400
      const invalidRoute = await app.inject({
        method: "GET",
        url: "/v1/routes/health?route=9",
      });
      expect(invalidRoute.statusCode).toBe(400);

      await app.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("#394 returns bounded route-health history, documents retention, and distinguishes no_samples from unavailable", async () => {
    const db = new MockDb({
      route_health: [
        {
          origin_chain: "stellar-testnet",
          destination_chain: "sepolia",
          route: 0,
          token: "USDC",
          available: false,
          blocker: 1,
          flow_available: "0",
          observed_at: new Date("2026-10-07T12:02:00Z"),
        },
        {
          origin_chain: "stellar-testnet",
          destination_chain: "sepolia",
          route: 0,
          token: "USDC",
          available: true,
          blocker: 0,
          flow_available: "10000000",
          observed_at: new Date("2026-10-07T12:01:00Z"),
        },
        {
          origin_chain: "stellar-testnet",
          destination_chain: "sepolia",
          route: 0,
          token: "USDC",
          available: true,
          blocker: 0,
          flow_available: "20000000",
          observed_at: new Date("2026-10-07T12:00:00Z"),
        },
      ],
    });

    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });

    // Missing required tuple parameter -> 400
    const missingToken = await app.inject({
      method: "GET",
      url: "/v1/routes/health/history?originChain=stellar-testnet&destinationChain=sepolia&route=0",
    });
    expect(missingToken.statusCode).toBe(400);
    expect(missingToken.json().error).toBe("invalid_filter");

    // No stored samples for tuple -> sampleStatus: "no_samples", latestAvailable: null
    const empty = await app.inject({
      method: "GET",
      url: "/v1/routes/health/history?originChain=stellar-testnet&destinationChain=sepolia&route=1&token=USDC",
    });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({
      tuple: {
        originChain: "stellar-testnet",
        destinationChain: "sepolia",
        route: 1,
        token: "USDC",
      },
      sampleStatus: "no_samples",
      latestAvailable: null,
      count: 0,
      samples: [],
      truncated: false,
      maxLimit: MAX_ROUTE_HEALTH_HISTORY_LIMIT,
      retention: ROUTE_HEALTH_HISTORY_RETENTION,
    });

    // Recorded unavailable sample -> sampleStatus: "unavailable", latestAvailable: false, capped at limit=2
    const capped = await app.inject({
      method: "GET",
      url: "/v1/routes/health/history?originChain=stellar-testnet&destinationChain=sepolia&route=0&token=USDC&limit=2",
    });
    expect(capped.statusCode).toBe(200);
    expect(capped.json()).toMatchObject({
      sampleStatus: "unavailable",
      latestAvailable: false,
      count: 2,
      limit: 2,
      maxLimit: MAX_ROUTE_HEALTH_HISTORY_LIMIT,
      truncated: true,
      retention: ROUTE_HEALTH_HISTORY_RETENTION,
    });
    expect(capped.json().samples).toHaveLength(2);
    expect(capped.json().samples[0].available).toBe(false);

    // Explicit limit above maxLimit is capped
    const overMax = await app.inject({
      method: "GET",
      url: "/v1/routes/health/history?originChain=stellar-testnet&destinationChain=sepolia&route=0&token=USDC&limit=9999",
    });
    expect(overMax.statusCode).toBe(200);
    expect(overMax.json().limit).toBe(MAX_ROUTE_HEALTH_HISTORY_LIMIT);

    await app.close();
  });

  it("serves system aggregate metrics", async () => {
    const db = new MockDb({
      outbound_transfer: [{ count: 120 }],
      inbound_delivery: [{ count: 110 }],
      pending_claim: [{ total: 10, settled: 8, unsettled: 2 }],
      rail_attestation: [
        { status: "attested", count: 15 },
        { status: "delivered", count: 105 },
      ],
      indexer_cursor: [
        {
          chain_key: "sepolia",
          cursor_block: "7890",
          cursor_hash: "0xhash",
          updated_at: new Date("2026-10-07T12:00:00Z"),
        },
      ],
    });

    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });

    const res = await app.inject({
      method: "GET",
      url: "/v1/metrics",
    });

    expect(res.statusCode).toBe(200);
    const metrics = res.json();
    expect(metrics.transfers.totalOutbound).toBe(120);
    expect(metrics.transfers.totalInbound).toBe(110);
    expect(metrics.claims.unsettled).toBe(2);
    expect(metrics.railAttestations.attested).toBe(15);
    expect(metrics.cursors).toHaveLength(1);
  });

  it("serves transfer status by transfer id", async () => {
    const db = new MockDb({
      outbound_transfer: [
        {
          id: "10",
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
          attestation_status: "attested",
          rail_status: "complete",
          rail_reference: "iris-42",
          attested_at: new Date("2026-10-07T12:01:00Z"),
          last_error: null,
          inbound_delivered: false,
          destination_block: null,
          destination_tx: null,
          delivered_at: null,
          claim_id: null,
          claim_settled: false,
        },
      ],
    });

    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });

    const res = await app.inject({
      method: "GET",
      url: "/v1/transfers/10",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe("10");

    const apiRes = await app.inject({
      method: "GET",
      url: "/api/v1/transfers/10",
    });
    expect(apiRes.statusCode).toBe(200);
    expect(apiRes.json().id).toBe("10");
  });

  it("#405 evaluates multi-value If-None-Match on transfer details per the validator contract", async () => {
    const db = new MockDb({
      outbound_transfer: [
        {
          id: "10",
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
          attestation_status: "attested",
          rail_status: "complete",
          rail_reference: "iris-42",
          attested_at: new Date("2026-10-07T12:01:00Z"),
          last_error: null,
          inbound_delivered: false,
          destination_block: null,
          destination_tx: null,
          delivered_at: null,
          claim_id: null,
          claim_settled: false,
        },
      ],
    });
    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });
    const url = "/v1/transfers/10";

    const initial = await app.inject({ method: "GET", url });
    expect(initial.statusCode).toBe(200);
    const etag = initial.headers.etag!;
    expect(etag).toMatch(/^"transfer-v1(\.1)?-/);

    // Nonmatching entries only: the full representation is returned with its validators.
    const nonMatching = await app.inject({
      method: "GET",
      url,
      headers: { "if-none-match": `"stale-one", W/"stale-two"` },
    });
    expect(nonMatching.statusCode).toBe(200);
    expect(nonMatching.json().id).toBe("10");
    expect(nonMatching.headers.etag).toBe(etag);

    // A matching entry later in a multi-value list yields 304 with validators and no body.
    const matchingInList = await app.inject({
      method: "GET",
      url,
      headers: { "if-none-match": `"stale-one", ${etag}` },
    });
    expect(matchingInList.statusCode).toBe(304);
    expect(matchingInList.payload).toBe("");
    expect(matchingInList.headers.etag).toBe(etag);
    expect(matchingInList.headers["cache-control"]).toBe(
      "private, no-cache, max-age=0, must-revalidate",
    );

    // A weak-prefixed match in a list also counts as a match.
    const weakMatch = await app.inject({
      method: "GET",
      url,
      headers: { "if-none-match": `W/${etag}, "other"` },
    });
    expect(weakMatch.statusCode).toBe(304);
    expect(weakMatch.payload).toBe("");

    // The wildcard matches any current representation.
    const wildcard = await app.inject({
      method: "GET",
      url,
      headers: { "if-none-match": "*" },
    });
    expect(wildcard.statusCode).toBe(304);
    expect(wildcard.payload).toBe("");
    expect(wildcard.headers.etag).toBe(etag);

    await app.close();
  });

  it("serves standard SSE formatted stream and completes for finalized transfer", async () => {
    const db = new MockDb({
      outbound_transfer: [
        {
          id: "1",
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
          attestation_status: "delivered",
          rail_status: "complete",
          rail_reference: "iris-42",
          attested_at: new Date("2026-10-07T12:01:00Z"),
          last_error: null,
          inbound_delivered: true,
          destination_block: "500",
          destination_tx: "0xdef",
          delivered_at: new Date("2026-10-07T12:05:00Z"),
          claim_id: null,
          claim_settled: false,
        },
      ],
    });

    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/transfers/1/stream",
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/event-stream");
    expect(res.headers["cache-control"]).toBe("no-cache");
    expect(res.payload).toMatch(/^retry: 3000\n\nid: [A-Za-z0-9_-]+\nevent: transfer_update/);
    expect(res.payload).toContain("event: transfer_update\ndata: ");
    expect(res.payload).toContain("event: complete\ndata: ");
    expect(res.payload).toContain('"stage":"delivered"');
  });

  it("replays an accepted Last-Event-ID cursor", async () => {
    const db = new MockDb({
      outbound_transfer: [
        {
          id: "resume-1",
          origin_chain: "sepolia",
          route: 0,
          nonce: "45",
          sender: "0x1111",
          token: "0x2222",
          gross_amount: "1000",
          fee: "10",
          net_amount: "990",
          destination_chain: "stellar-testnet",
          destination: "GBB...",
          rail_ref: null,
          origin_block: "100",
          origin_tx: "0xresume",
          observed_at: new Date("2026-10-07T12:00:00Z"),
          attestation_status: "delivered",
          rail_status: "complete",
          rail_reference: "resume-45",
          attested_at: new Date("2026-10-07T12:01:00Z"),
          last_error: null,
          inbound_delivered: true,
          destination_block: "500",
          destination_tx: "0xdef",
          delivered_at: new Date("2026-10-07T12:05:00Z"),
          claim_id: null,
          claim_settled: false,
        },
      ],
    });
    const app = buildServer({ config, logger, db: db as unknown as Database, readiness: [] });

    const first = await app.inject("/v1/transfers/resume-1/stream");
    expect(first.statusCode).toBe(200);
    const cursor = /^id: (.+)$/m.exec(first.payload)?.[1] ?? "";
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);

    const resumed = await app.inject({
      method: "GET",
      url: "/v1/transfers/resume-1/stream",
      headers: { "last-event-id": cursor },
    });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.payload).toMatch(/^retry: 3000\n\nid: [A-Za-z0-9_-]+\nevent: transfer_update/);
  });

  it("rejects malformed SSE cursors with a client error", async () => {
    const db = new MockDb({
      outbound_transfer: [
        {
          id: "resume-invalid",
          origin_chain: "sepolia",
          route: 0,
          nonce: "46",
          sender: "0x1111",
          token: "0x2222",
          gross_amount: "1000",
          fee: "10",
          net_amount: "990",
          destination_chain: "stellar-testnet",
          destination: "GBB...",
          rail_ref: null,
          origin_block: "100",
          origin_tx: "0xinvalid",
          observed_at: new Date("2026-10-07T12:00:00Z"),
          attestation_status: "delivered",
          rail_status: "complete",
          rail_reference: "invalid-46",
          attested_at: new Date("2026-10-07T12:01:00Z"),
          last_error: null,
          inbound_delivered: true,
          destination_block: "500",
          destination_tx: "0xdef",
          delivered_at: new Date("2026-10-07T12:05:00Z"),
          claim_id: null,
          claim_settled: false,
        },
      ],
    });
    const app = buildServer({ config, logger, db: db as unknown as Database, readiness: [] });
    const response = await app.inject({
      method: "GET",
      url: "/v1/transfers/resume-invalid/stream",
      headers: { "last-event-id": "not-a-cursor" },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: "cursor_expired", resync: true });
  });

  it("emits transfer_update on status change and sends periodic ping comments", async () => {
    const transferRow: Record<string, unknown> = {
      id: "2",
      origin_chain: "sepolia",
      route: 0,
      nonce: "43",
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
      attestation_status: "pending",
      rail_status: null,
      rail_reference: null,
      attested_at: null,
      last_error: null,
      inbound_delivered: false,
      destination_block: null,
      destination_tx: null,
      delivered_at: null,
      claim_id: null,
      claim_settled: false,
    };

    const db = new MockDb({
      outbound_transfer: [transferRow],
    });

    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });

    const injectPromise = app.inject({
      method: "GET",
      url: "/api/v1/transfers/2/stream?pollIntervalMs=20&heartbeatIntervalMs=25",
    });

    setTimeout(() => {
      db.queryMap = {
        outbound_transfer: [
          {
            ...transferRow,
            attestation_status: "attested",
            rail_reference: "ref-43",
          },
        ],
      };
    }, 1400);

    setTimeout(() => {
      db.queryMap = {
        outbound_transfer: [
          {
            ...transferRow,
            attestation_status: "delivered",
            rail_reference: "ref-43",
            inbound_delivered: true,
          },
        ],
      };
    }, 6200);

    const res = await injectPromise;
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/event-stream");
    expect(res.payload).toContain(": ping\n\n");
    expect(res.payload).toContain("event: transfer_update");
    expect(res.payload).toContain("event: complete");
    expect(res.payload).toContain('"stage":"delivering"');
    expect(res.payload).toContain('"stage":"delivered"');
  }, 10_000);

  it("closes connection gracefully on client abort", async () => {
    const db = new MockDb({
      outbound_transfer: [
        {
          id: "3",
          origin_chain: "sepolia",
          route: 0,
          nonce: "44",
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
          attestation_status: "pending",
          rail_status: null,
          rail_reference: null,
          attested_at: null,
          last_error: null,
          inbound_delivered: false,
          destination_block: null,
          destination_tx: null,
          delivered_at: null,
          claim_id: null,
          claim_settled: false,
        },
      ],
    });

    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });

    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address() as { port: number };
    const abortController = new AbortController();

    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/v1/transfers/3/stream?pollIntervalMs=20&heartbeatIntervalMs=20`,
      { signal: abortController.signal },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");

    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    if (reader) {
      const { value } = await reader.read();
      const text = new TextDecoder().decode(value);
      expect(text).toContain("event: transfer_update");
    }

    abortController.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await app.close();
  });

  it("returns 404 when stream or lookup requested for non-existent transfer", async () => {
    const db = new MockDb({});
    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });

    const streamRes = await app.inject({
      method: "GET",
      url: "/api/v1/transfers/999/stream",
    });
    expect(streamRes.statusCode).toBe(404);
    expect(streamRes.json().error).toBe("not_found");

    const lookupRes = await app.inject({
      method: "GET",
      url: "/api/v1/transfers/999",
    });
    expect(lookupRes.statusCode).toBe(404);
    expect(lookupRes.json().error).toBe("not_found");
  });
});

describe("Readiness and health probes", () => {
  const config = loadConfig({ env: completeEnv({ RAILS_ENABLED: "false" }) });
  const { logger } = capturingLogger();

  it("returns 200 when all components (Postgres, Redis, Watchers) are healthy", async () => {
    const db = new MockDb({
      indexer_worker_heartbeat: ["stellar-testnet", "sepolia"].map((chain) => ({
        worker_name: chain,
        worker_kind: "chain",
        chain_key: chain,
        state: "ready",
        detail: "current",
        last_heartbeat_at: new Date(),
        last_completed_at: new Date(),
        last_cursor_block: "123",
        consecutive_failures: 0,
        last_error: null,
        metadata: {},
      })),
    });
    const mockRedis = {
      ping: () => Promise.resolve("PONG"),
    };
    const mockWatcher = {
      readiness: () => ({
        name: "stellar",
        state: "ready" as const,
        detail: "watching ledger 1287400",
      }),
    };

    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      redis: mockRedis,
      readiness: [mockWatcher],
    });

    const res = await app.inject({
      method: "GET",
      url: "/ready",
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("ready");
    expect(body.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "postgres", state: "ready" }),
        expect.objectContaining({ name: "redis", state: "ready" }),
        expect.objectContaining({ name: "stellar", state: "ready" }),
      ]),
    );
  });

  it("returns 503 if Redis is unreachable", async () => {
    const db = new MockDb({});
    const mockRedis = {
      ping: () => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:6379")),
    };

    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      redis: mockRedis,
      readiness: [],
    });

    const res = await app.inject({
      method: "GET",
      url: "/ready",
    });

    expect(res.statusCode).toBe(503);
    const body = res.json();
    expect(body.status).toBe("down");
    const redisCheck = body.checks.find((c: { name: string }) => c.name === "redis");
    expect(redisCheck).toBeDefined();
    expect(redisCheck.state).toBe("down");
    expect(redisCheck.detail).toContain("unreachable");
  });

  it("returns 503 if Redis is timing out", async () => {
    const db = new MockDb({});
    const hangingRedis = {
      ping: () =>
        new Promise<string>((resolve) => {
          setTimeout(() => {
            resolve("PONG");
          }, 5000);
        }),
    };

    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      redis: hangingRedis,
      readiness: [],
    });

    const res = await app.inject({
      method: "GET",
      url: "/ready",
    });

    expect(res.statusCode).toBe(503);
    const body = res.json();
    expect(body.status).toBe("down");
    const redisCheck = body.checks.find((c: { name: string }) => c.name === "redis");
    expect(redisCheck).toBeDefined();
    expect(redisCheck.state).toBe("down");
    expect(redisCheck.detail).toContain("timed out");
  }, 10_000);

  it("returns degraded if BullMQ worker is in paused state", async () => {
    const db = new MockDb({});
    const mockRedis = {
      ping: () => Promise.resolve("PONG"),
    };
    const mockWorker = {
      name: "hyperion-keeper",
      isPaused: () => true,
      isRunning: () => true,
    };

    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      redis: mockRedis,
      bullmqWorkers: [mockWorker],
      readiness: [],
    });

    const res = await app.inject({
      method: "GET",
      url: "/ready",
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("degraded");
    const redisCheck = body.checks.find((c: { name: string }) => c.name === "redis");
    expect(redisCheck).toBeDefined();
    expect(redisCheck.state).toBe("degraded");
    expect(redisCheck.detail).toContain("paused");
  });

  it("returns 503 if Redis client is missing", async () => {
    const db = new MockDb({});
    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });

    const res = await app.inject({
      method: "GET",
      url: "/ready",
    });

    expect(res.statusCode).toBe(503);
    const body = res.json();
    expect(body.status).toBe("down");
    const redisCheck = body.checks.find((c: { name: string }) => c.name === "redis");
    expect(redisCheck).toBeDefined();
    expect(redisCheck.state).toBe("down");
  });

  it("serves liveness /health without touching dependencies", async () => {
    const db = new MockDb({});
    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [],
    });

    const res = await app.inject({
      method: "GET",
      url: "/health",
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("ok");
    expect(body.service).toBe("hyperion-backend");
  });
});
