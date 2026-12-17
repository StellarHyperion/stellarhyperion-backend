import { RouteKind } from "@hyperion/protocol";
import { describe, expect, it } from "vitest";

import type { Queryable } from "../../src/db/pool.js";
import {
  CCTP_OUTCOME_LATENCY_SAMPLE_CAPACITY,
  CctpOutcomeLatency,
  MAX_CCTP_OUTCOME_OBSERVATIONS,
  readCctpOutcomeLatency,
  type CctpOutcomeObservation,
} from "../../src/rails/cctp/outcome-latency.js";

/** Fixed, stored observations: no test depends on the wall clock. */
const at = (iso: string) => new Date(iso);
const observed = (source: string, attested: string, verified: string): CctpOutcomeObservation => ({
  sourceFinalAt: at(source),
  attestedAt: at(attested),
  destinationVerifiedAt: at(verified),
});

describe("CCTP outcome latency", () => {
  it("records source-final-to-attestation separately from destination verification", () => {
    const telemetry = new CctpOutcomeLatency();
    telemetry.recordAll([
      observed("2026-12-01T00:00:00Z", "2026-12-01T00:00:10Z", "2026-12-01T00:02:10Z"),
      observed("2026-12-01T01:00:00Z", "2026-12-01T01:00:30Z", "2026-12-01T01:01:30Z"),
    ]);

    const snapshot = telemetry.snapshot();
    expect(snapshot.sourceFinalToAttestation.count).toBe(2);
    expect(snapshot.sourceFinalToAttestation.minMs).toBe(10_000);
    expect(snapshot.sourceFinalToAttestation.maxMs).toBe(30_000);
    expect(snapshot.sourceFinalToAttestation.p95Ms).toBe(30_000);
    expect(snapshot.destinationVerification.count).toBe(2);
    expect(snapshot.destinationVerification.minMs).toBe(60_000);
    expect(snapshot.destinationVerification.maxMs).toBe(120_000);
    expect(snapshot.unpairedObservations).toBe(0);
  });

  it("does not conflate a pending transfer or a reversed clock with a fast outcome", () => {
    const telemetry = new CctpOutcomeLatency();
    telemetry.record({
      sourceFinalAt: at("2026-12-01T00:00:00Z"),
      attestedAt: null,
      destinationVerifiedAt: null,
    });
    telemetry.record(
      observed("2026-12-01T00:00:10Z", "2026-12-01T00:00:00Z", "2026-12-01T00:00:20Z"),
    );
    const snapshot = telemetry.snapshot();
    expect(snapshot.sourceFinalToAttestation.count).toBe(0);
    expect(snapshot.destinationVerification.count).toBe(1);
    expect(snapshot.destinationVerification.p50Ms).toBe(20_000);
    expect(snapshot.unpairedObservations).toBe(1);
  });

  it("keeps percentile samples bounded and never emits identifiers", () => {
    const telemetry = new CctpOutcomeLatency();
    const secret = "private-transfer-id-440";
    const observations = Array.from({ length: CCTP_OUTCOME_LATENCY_SAMPLE_CAPACITY + 10 }, (_, i) =>
      observed(
        "2026-12-01T00:00:00Z",
        new Date(Date.parse("2026-12-01T00:00:00Z") + i * 1000).toISOString(),
        new Date(Date.parse("2026-12-01T00:00:00Z") + i * 1000 + 5000).toISOString(),
      ),
    );
    // The stored observation also carries an id; the telemetry never reads or retains it.
    const stored = observations.map((observation, index) => ({
      ...observation,
      ...(index === 0 ? { transferId: secret } : {}),
    }));
    telemetry.recordAll(stored);

    const snapshot = telemetry.snapshot();
    expect(snapshot.sourceFinalToAttestation.count).toBe(observations.length);
    expect(snapshot.sourceFinalToAttestation.samples).toBe(CCTP_OUTCOME_LATENCY_SAMPLE_CAPACITY);
    expect(snapshot.destinationVerification.samples).toBe(CCTP_OUTCOME_LATENCY_SAMPLE_CAPACITY);
    expect(JSON.stringify(snapshot)).not.toContain(secret);
    expect(Object.keys(snapshot)).toEqual([
      "sourceFinalToAttestation",
      "destinationVerification",
      "unpairedObservations",
    ]);
  });

  it("summarizes stored observation rows without selecting or exposing transfer ids", async () => {
    let statement = "";
    let parameters: readonly unknown[] = [];
    const db: Queryable = {
      query(sql, values = []) {
        statement = sql;
        parameters = values;
        return Promise.resolve({
          rows: [
            {
              transfer_id: "987654321",
              message_nonce: "private-nonce-440",
              tx_hash: "0xprivate-tx-hash",
              source_final_at: at("2026-12-02T00:00:00Z"),
              attested_at: at("2026-12-02T00:00:20Z"),
              destination_verified_at: at("2026-12-02T00:05:20Z"),
            },
            {
              transfer_id: "987654322",
              source_final_at: at("2026-12-02T01:00:00Z"),
              attested_at: at("2026-12-02T01:00:40Z"),
              destination_verified_at: null,
            },
          ],
          rowCount: 2,
        });
      },
    };

    const snapshot = await readCctpOutcomeLatency(db);
    expect(parameters).toEqual([RouteKind.Cctp, MAX_CCTP_OUTCOME_OBSERVATIONS]);
    expect(statement).toContain("t.observed_at");
    expect(statement).toContain("a.attested_at");
    expect(statement).toContain("e.verified_at");
    expect(snapshot.sourceFinalToAttestation.p50Ms).toBe(30_000);
    expect(snapshot.destinationVerification.p50Ms).toBe(300_000);
    expect(snapshot.destinationVerification.count).toBe(1);
    expect(JSON.stringify(snapshot)).not.toContain("987654321");
    expect(JSON.stringify(snapshot)).not.toContain("private-nonce-440");
    expect(JSON.stringify(snapshot)).not.toContain("private-tx-hash");
  });
});
