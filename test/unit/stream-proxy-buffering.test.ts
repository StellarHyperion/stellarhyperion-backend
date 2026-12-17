import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";

import { loadConfig } from "../../src/config/config.js";
import type { Database, Queryable, QueryResultRows } from "../../src/db/pool.js";
import { buildServer } from "../../src/http/server.js";
import { completeEnv } from "../helpers.js";
import { capturingLogger } from "../stellar-fakes.js";

function pendingTransferRow(): Record<string, unknown> {
  return {
    id: "1",
    origin_chain: "sepolia",
    origin_router: null,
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
    origin_log_index: null,
    observed_at: new Date("2026-10-07T12:00:00Z"),
    attestation_status: "pending",
    rail_status: null,
    verification_failure: null,
    rail_reference: null,
    attested_at: null,
    last_error: null,
    inbound_delivered: false,
    destination_block: null,
    destination_tx: null,
    destination_log_index: null,
    received_token: null,
    received_amount: null,
    delivered_at: null,
    claim_id: null,
    claim_settled: false,
    claim_settled_at: null,
    claim_settled_by: null,
    claim_settled_tx: null,
  };
}

function createDb(): Queryable {
  return {
    query(sql: string): Promise<QueryResultRows> {
      if (sql.includes("FROM outbound_transfer t")) {
        return Promise.resolve({ rows: [pendingTransferRow()], rowCount: 1 });
      }
      if (
        sql.includes("FROM rail_attestation_history WHERE transfer_id=$1 ORDER BY id DESC LIMIT 1")
      ) {
        return Promise.resolve({ rows: [{ id: "7" }], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
  };
}

/**
 * Headers that must reach the browser/client when the SSE stream is served behind
 * a buffering reverse proxy (nginx-style). X-Accel-Buffering disables proxy response
 * buffering so the initial event frame is delivered immediately.
 */
const REQUIRED_STREAM_HEADERS = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache",
  connection: "keep-alive",
  "x-accel-buffering": "no",
} as const;

async function startBufferingProxy(upstreamOrigin: string): Promise<{
  readonly origin: string;
  close(): Promise<void>;
}> {
  const upstream = new URL(upstreamOrigin);
  const server = http.createServer((clientReq, clientRes) => {
    const proxyReq = http.request(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port,
        method: clientReq.method,
        path: clientReq.url,
        headers: clientReq.headers,
      },
      (upstreamRes) => {
        const bufferingDisabled =
          String(upstreamRes.headers["x-accel-buffering"] ?? "").toLowerCase() === "no";
        clientRes.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);

        if (bufferingDisabled) {
          // Supported host configuration: proxy honors X-Accel-Buffering and streams through.
          upstreamRes.pipe(clientRes);
          upstreamRes.on("error", () => clientRes.destroy());
          return;
        }

        // Default buffering-proxy behavior: hold the body until upstream ends.
        // This makes delayed initial framing observable to the client.
        const chunks: Buffer[] = [];
        upstreamRes.on("data", (chunk: Buffer) => {
          chunks.push(Buffer.from(chunk));
        });
        upstreamRes.on("end", () => {
          for (const chunk of chunks) clientRes.write(chunk);
          clientRes.end();
        });
        upstreamRes.on("error", () => clientRes.destroy());
      },
    );
    proxyReq.on("error", () => {
      if (!clientRes.headersSent) clientRes.statusCode = 502;
      clientRes.destroy();
    });
    clientRes.on("close", () => proxyReq.destroy());
    clientReq.pipe(proxyReq);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        }),
      ),
  };
}

describe("transfer SSE stream behind a buffering reverse proxy (#411)", () => {
  const config = loadConfig({
    env: completeEnv({
      RAILS_ENABLED: "false",
      KEEPER_ENABLED: "false",
    }),
  });
  const { logger } = capturingLogger();
  const apps: FastifyInstance[] = [];
  const proxies: { close(): Promise<void> }[] = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close().catch(() => undefined)));
    await Promise.all(proxies.splice(0).map((proxy) => proxy.close().catch(() => undefined)));
  });

  it("delivers the initial SSE frame immediately and preserves required anti-buffering headers", async () => {
    const app = buildServer({
      config,
      logger,
      db: createDb() as unknown as Database,
      readiness: [],
    });
    apps.push(app);
    const upstream = await app.listen({ host: "127.0.0.1", port: 0 });

    const proxy = await startBufferingProxy(upstream);
    proxies.push(proxy);

    const controller = new AbortController();
    const response = await fetch(
      `${proxy.origin}/v1/transfers/1/stream?pollIntervalMs=5000&heartbeatIntervalMs=60000`,
      {
        signal: controller.signal,
        headers: { accept: "text/event-stream" },
      },
    );

    expect(response.status).toBe(200);
    for (const [name, value] of Object.entries(REQUIRED_STREAM_HEADERS)) {
      expect(response.headers.get(name)).toBe(value);
    }
    expect(response.headers.get("x-api-schema-version")).toBe("1.0");

    const reader = response.body!.getReader();
    const deadline = Date.now() + 750;
    let text = "";
    while (Date.now() < deadline && !text.includes("event: transfer_update")) {
      const remaining = Math.max(1, deadline - Date.now());
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => {
            reject(new Error("initial SSE frame was delayed behind buffering proxy"));
          }, remaining),
        ),
      ]);
      if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }

    // A buffering proxy would hold these bytes until upstream end/threshold; receiving them now
    // proves the server emitted the initial frame without waiting for later poll ticks.
    expect(text).toContain("event: transfer_update");
    expect(text).toContain('"id":"1"');

    controller.abort();
    await reader.cancel().catch(() => undefined);
  });
});
