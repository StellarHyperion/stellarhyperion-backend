import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../../src/db/pool.js";
import { buildServer } from "../../src/http/server.js";
import { loadConfig } from "../../src/config/config.js";
import { completeEnv } from "../helpers.js";
import { capturingLogger } from "../stellar-fakes.js";

// Execute the repository SQL in a real embedded PostgreSQL engine, without query-string mocks.
const pg = new PGlite();
const db = {
  query: async (sql: string, params: readonly unknown[] = []) => {
    const result = await pg.query(sql, [...params]);
    const int8 = result.fields
      .filter((field) => field.dataTypeID === 20)
      .map((field) => field.name);
    const rows = result.rows.map((raw) => {
      const row = { ...(raw as Record<string, unknown>) };
      for (const column of int8) {
        const value = row[column];
        if (typeof value === "number" || typeof value === "bigint") row[column] = String(value);
      }
      return row;
    });
    return { rows, rowCount: result.affectedRows ?? result.rows.length };
  },
  ping: async () => {
    await pg.query("SELECT 1");
  },
};
const { logger } = capturingLogger();
const config = loadConfig({ env: completeEnv({ KEEPER_ENABLED: "false" }) });
const app = buildServer({
  config,
  logger,
  db: db as unknown as Database,
  readiness: [],
  redis: { ping: () => Promise.resolve("PONG") },
});
beforeAll(async () => {
  for (const name of [
    "1790900000000_initial-schema.sql",
    "1791000000000_cursor-block-hash.sql",
    "1791100000000_cursor-autovacuum-tuning.sql",
    "1791300000000_stellar-durable-scan-evidence.sql",
    "1791400000000_stellar-cursor-cas-leases-gaps.sql",
    "1791500000000_stellar-revisions-and-quarantine.sql",
    "1791800000000_outbound-router-identity.sql",
  ]) {
    const sql = readFileSync(new URL(`../../migrations/${name}`, import.meta.url), "utf8").split(
      "-- Down Migration",
    )[0]!;
    await pg.exec(sql);
  }
  await pg.exec(`
    INSERT INTO outbound_transfer (origin_chain,route,nonce,sender,token,gross_amount,fee,net_amount,destination_chain,destination,origin_block,origin_tx)
    VALUES ('stellar-testnet',1,42,'Gsender','USDC',10000000,30000,9970000,'sepolia','0x0000000000000000000000006ef8032ffe4943f27388172549f6700f18bb8b38',123,'source-hash');
    INSERT INTO pending_claim (chain,claim_id,recipient,token,amount,route,source_chain,source_nonce,created_at)
    VALUES ('stellar-testnet',7,'Grecipient','USDC',9970000,1,'sepolia',20,now());
    INSERT INTO route_health (origin_chain,destination_chain,route,token,available,flow_available)
    VALUES ('stellar-testnet','sepolia',1,'USDC',true,90000000);
    INSERT INTO indexer_cursor (chain_key,family,contract,last_processed,last_processed_hash)
    VALUES ('stellar-testnet','stellar','Crouter',123,NULL);
  `);
  await app.ready();
}, 30_000);
afterAll(async () => {
  await app.close();
  await pg.close();
});
describe("HTTP queries against the migrated PostgreSQL schema", () => {
  it("reads composite-key claims without inventing an id column", async () => {
    const response = await app.inject("/v1/claims/stellar-testnet/7");
    expect(response.statusCode).toBe(200);
    expect(response.json().id).toBe("stellar-testnet:7");
    expect(response.json().amount).toBe("9970000");
    const list = await app.inject("/v1/claims?chain=stellar-testnet");
    expect(list.statusCode).toBe(200);
    expect(list.json().claims).toHaveLength(1);
  });
  it("supports revalidation for detail claims and updates their revision after settlement", async () => {
    const detailUrl = "/v1/claims/stellar-testnet/7";
    const pending = await app.inject(detailUrl);
    expect(pending.statusCode).toBe(200);
    expect(pending.headers["cache-control"]).toBe("private, no-cache, max-age=0, must-revalidate");
    const etag = pending.headers.etag;
    expect(etag).toBeDefined();

    const unchanged = await app.inject({
      method: "GET",
      url: detailUrl,
      headers: { "if-none-match": `W/${etag}` },
    });
    expect(unchanged.statusCode).toBe(304);
    expect(unchanged.payload).toBe("");
    expect(unchanged.headers.etag).toBe(etag);

    await pg.query(
      `UPDATE pending_claim
          SET settled = true, settled_at = now(), settled_by = 'Gsettler', settled_tx = 'settlement-tx'
        WHERE chain = 'stellar-testnet' AND claim_id = 7`,
    );
    const settled = await app.inject({
      method: "GET",
      url: detailUrl,
      headers: { "if-none-match": etag },
    });
    expect(settled.statusCode).toBe(200);
    expect(settled.headers.etag).not.toBe(etag);
    expect(settled.json().settled).toBe(true);
  });
  it("reads sampled route health using the migration's timestamp", async () => {
    const response = await app.inject("/v1/routes/health");
    expect(response.statusCode).toBe(200);
    expect(response.json().routes[0].flowAvailable).toBe("90000000");
    expect(response.json().routes[0].observedAt).toMatch(/^\d{4}-/);
  });
  it("returns one complete route health sample when a newer sample is written", async () => {
    const identity = ["health-write-test", "destination", 1, "TOKEN"] as const;
    await pg.query(
      `INSERT INTO route_health
         (sampled_at, origin_chain, destination_chain, route, token, available, blocker, flow_available)
       VALUES ('2026-10-07T12:00:00Z', $1, $2, $3, $4, false, 1, 100)`,
      [...identity],
    );

    const firstRead = await app.inject("/v1/routes/health");
    expect(firstRead.statusCode).toBe(200);
    const first = firstRead.json().routes.find(
      (route: { originChain: string }) => route.originChain === identity[0],
    );
    expect(first).toMatchObject({
      blocker: { code: 1 },
      flowAvailable: "100",
      observedAt: "2026-10-07T12:00:00.000Z",
    });

    await pg.query(
      `INSERT INTO route_health
         (sampled_at, origin_chain, destination_chain, route, token, available, blocker, flow_available)
       VALUES ('2026-10-07T12:01:00Z', $1, $2, $3, $4, true, 2, 200)`,
      [...identity],
    );

    const secondRead = await app.inject("/v1/routes/health");
    expect(secondRead.statusCode).toBe(200);
    const second = secondRead.json().routes.find(
      (route: { originChain: string }) => route.originChain === identity[0],
    );
    expect(second).toMatchObject({
      blocker: { code: 2 },
      flowAvailable: "200",
      observedAt: "2026-10-07T12:01:00.000Z",
    });
  });
  it("reads actual cursor position/hash column names in metrics", async () => {
    const response = await app.inject("/v1/metrics");
    expect(response.statusCode).toBe(200);
    expect(response.json().cursors[0].block).toBe("123");
    expect(response.json().cursors[0].hash).toBeNull();
  });

  it("renders EVM recipient words as actual addresses for wallet and explorer links", async () => {
    const response = await app.inject("/v1/transfers/by-tx/source-hash");
    expect(response.statusCode).toBe(200);
    expect(response.json().destination.recipient).toBe(
      "0x6ef8032ffe4943f27388172549f6700f18bb8b38",
    );
  });
  it("searches real transfer rows with parameterized SQL", async () => {
    const found = await app.inject("/v1/transfers?search=source-hash");
    expect(found.statusCode).toBe(200);
    expect(found.json().transfers).toHaveLength(1);
    const missing = await app.inject("/v1/transfers?search=no-such-transfer");
    expect(missing.statusCode).toBe(200);
    expect(missing.json().transfers).toHaveLength(0);
    const quoted = await app.inject("/v1/transfers?search=%27%20OR%201%3D1%20--");
    expect(quoted.statusCode).toBe(200);
    expect(quoted.json().transfers).toHaveLength(0);
  });
  it("reports the actual native-USDC payout after Circle fees in destination precision", async () => {
    const source = config.deployments.networks["stellar-testnet"];
    if (source?.family !== "stellar" || !source.tokens.USDC)
      throw new Error("Missing test deployment.");
    await pg.query(
      `INSERT INTO outbound_transfer (origin_chain,route,nonce,sender,token,gross_amount,fee,net_amount,destination_chain,destination,origin_block,origin_tx)
      VALUES ('stellar-testnet',0,43,'Gsender',$1,10000000,30000,9970000,'sepolia','0x0000000000000000000000006ef8032ffe4943f27388172549f6700f18bb8b38',124,'cctp-source')`,
      [source.tokens.USDC.sacId],
    );
    await pg.query(`INSERT INTO inbound_delivery(destination_chain,route,source_chain,source_nonce,recipient,token,amount,delivered,destination_block,destination_tx)
      VALUES ('sepolia',0,'stellar-testnet',43,'0x6ef8032ffe4943f27388172549f6700f18bb8b38','0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',897000,true,400,'cctp-mint')`);
    const response = await app.inject("/v1/transfers/by-tx/cctp-source");
    expect(response.statusCode).toBe(200);
    expect(response.json().destination.amount).toBe("897000");
    expect(response.json().destination.decimals).toBe(6);
    expect(response.json().destination.symbol).toBe("USDC");
    expect(response.json().origin.netAmount).toBe("9970000");
  });
  it("revalidates equivalent transfer detail routes and invalidates on proof changes", async () => {
    const initial = await app.inject("/v1/transfers/by-tx/source-hash");
    expect(initial.statusCode).toBe(200);
    expect(initial.json().destination.delivered).toBe(false);
    expect(initial.headers["cache-control"]).toBe("private, no-cache, max-age=0, must-revalidate");
    expect(initial.headers["access-control-allow-headers"]).toContain("If-None-Match");
    expect(initial.headers["access-control-expose-headers"]).toContain("ETag");
    const transferId = initial.json().id as string;
    const etag = initial.headers.etag;
    expect(etag).toBeDefined();

    for (const url of [
      "/v1/transfers/stellar-testnet/42",
      "/v1/transfers/by-tx/source-hash",
      `/v1/transfers/${transferId}`,
      `/api/v1/transfers/${transferId}`,
    ]) {
      const unchanged = await app.inject({
        method: "GET",
        url,
        headers: { "if-none-match": etag },
      });
      expect(unchanged.statusCode).toBe(304);
      expect(unchanged.payload).toBe("");
      expect(unchanged.headers.etag).toBe(etag);
    }

    await pg.query(
      `INSERT INTO rail_attestation (transfer_id, route, status, rail_status, rail_reference, attested_at)
       VALUES ($1, 1, 'attested', 'complete', 'provider-proof', now())`,
      [transferId],
    );
    const providerStatusOnly = await app.inject({
      method: "GET",
      url: `/v1/transfers/${transferId}`,
      headers: { "if-none-match": etag },
    });
    expect(providerStatusOnly.statusCode).toBe(200);
    expect(providerStatusOnly.headers.etag).not.toBe(etag);
    expect(providerStatusOnly.json().destination.delivered).toBe(false);
    expect(providerStatusOnly.headers["cache-control"]).toBe(
      "private, no-cache, max-age=0, must-revalidate",
    );

    await pg.query(
      `UPDATE outbound_transfer SET origin_log_index = 3
        WHERE origin_chain = 'stellar-testnet' AND nonce = 42`,
    );
    const updatedProof = await app.inject({
      method: "GET",
      url: `/v1/transfers/${transferId}`,
      headers: { "if-none-match": providerStatusOnly.headers.etag },
    });
    expect(updatedProof.statusCode).toBe(200);
    expect(updatedProof.headers.etag).not.toBe(providerStatusOnly.headers.etag);
    expect(updatedProof.json().destination.delivered).toBe(false);
  });
});
