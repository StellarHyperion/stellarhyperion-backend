import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

const pg = vi.hoisted(() => ({
  connect: vi.fn(),
  end: vi.fn(),
  on: vi.fn(),
  clientQuery: vi.fn(),
  clientConnect: vi.fn(),
  clientEnd: vi.fn(),
  clientOn: vi.fn(),
}));

vi.mock("pg", () => ({
  Pool: class {
    connect = pg.connect;
    end = pg.end;
    on = pg.on;
    totalCount = 0;
    idleCount = 0;
    waitingCount = 0;
  },
  Client: class {
    connect = pg.clientConnect;
    query = pg.clientQuery;
    end = pg.clientEnd;
    on = pg.clientOn;
  },
}));

import { loadConfig } from "../../src/config/config.js";
import { Database, type Queryable, type QueryResultRows } from "../../src/db/pool.js";
import type { QueryOptions } from "../../src/db/telemetry.js";
import { buildServer } from "../../src/http/server.js";
import { encodeStreamCursor } from "../../src/http/stream-cursor.js";
import { readStreamDisconnectMetrics } from "../../src/http/stream-disconnect-metrics.js";
import { PUBLIC_READ_BUDGET_MS } from "../../src/http/request-budget.js";
import { completeEnv } from "../helpers.js";
import { capturingLogger } from "../stellar-fakes.js";

const DRAIN_BUDGET_MS = 500;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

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

function createBlockingReplayDb(): {
  readonly db: Queryable;
  readonly state: { signal: AbortSignal | undefined; settled: boolean };
} {
  const state: { signal: AbortSignal | undefined; settled: boolean } = {
    signal: undefined,
    settled: false,
  };
  const db: Queryable = {
    query(
      sql: string,
      _params: readonly unknown[] = [],
      options?: QueryOptions,
    ): Promise<QueryResultRows> {
      if (sql.includes("FROM outbound_transfer t")) {
        return Promise.resolve({ rows: [pendingTransferRow()], rowCount: 1 });
      }
      if (sql.includes("FROM rail_attestation_history WHERE transfer_id=$1 AND id>$2::bigint")) {
        state.signal = options?.signal;
        return new Promise<QueryResultRows>((_resolve, reject) => {
          const fail = () => {
            state.settled = true;
            reject(
              options?.signal?.reason instanceof Error
                ? options.signal.reason
                : new Error("aborted"),
            );
          };
          if (options?.signal?.aborted) {
            fail();
            return;
          }
          options?.signal?.addEventListener("abort", fail, { once: true });
        });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
  };
  return { db, state };
}

async function withoutUnhandledRejections(work: () => Promise<void>): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    await work();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}

async function drainReaderToEof(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) return;
        }
      })(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`stream did not close within ${String(timeoutMs)}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

describe("transfer-stream shutdown during queued and blocked database reads (#416)", () => {
  const config = loadConfig({
    env: completeEnv({
      RAILS_ENABLED: "false",
      KEEPER_ENABLED: "false",
      SHUTDOWN_TIMEOUT_MS: String(DRAIN_BUDGET_MS),
    }),
  });
  const { logger } = capturingLogger();
  const apps: FastifyInstance[] = [];
  const databases: Database[] = [];

  beforeEach(() => {
    pg.connect.mockReset();
    pg.end.mockReset().mockResolvedValue(undefined);
    pg.on.mockReset();
    pg.clientConnect.mockReset().mockResolvedValue(undefined);
    pg.clientQuery.mockReset().mockResolvedValue({ rows: [], rowCount: 0 });
    pg.clientEnd.mockReset().mockResolvedValue(undefined);
    pg.clientOn.mockReset();
  });

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close().catch(() => undefined)));
    await Promise.all(databases.splice(0).map((db) => db.close().catch(() => undefined)));
  });

  it("cancels an active SSE stream and queued pool read within the drain budget", async () => {
    await withoutUnhandledRejections(async () => {
      const heldQuery = deferred<{ rows: Record<string, unknown>[]; rowCount: number }>();
      let blockerEntered = false;
      const client = {
        query: vi.fn((sql: string) => {
          if (sql.includes("SELECT pg_backend_pid()")) {
            return Promise.resolve({ rows: [{ pid: 416 }], rowCount: 1 });
          }
          if (sql.includes("SELECT pg_sleep(5)")) {
            blockerEntered = true;
            return heldQuery.promise;
          }
          if (sql.includes("FROM outbound_transfer t")) {
            return Promise.resolve({ rows: [pendingTransferRow()], rowCount: 1 });
          }
          return Promise.resolve({ rows: [], rowCount: 0 });
        }),
        release: vi.fn(),
      };
      pg.connect.mockResolvedValue(client);

      const db = Database.open("postgres://fixture", {
        maxConnections: 1,
        acquireTimeoutMs: 5_000,
      });
      databases.push(db);

      const app = buildServer({ config, logger, db, readiness: [] });
      apps.push(app);
      const address = await app.listen({ host: "127.0.0.1", port: 0 });

      const response = await fetch(`${address}/v1/transfers/1/stream?pollIntervalMs=1000`);
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      expect(new TextDecoder().decode(firstChunk.value)).toContain("event: transfer_update");

      const blocker = db.query("SELECT pg_sleep(5)");
      await vi.waitFor(() => {
        expect(blockerEntered).toBe(true);
      });

      await vi.waitFor(
        () => {
          expect(db.poolSnapshot().queuedRequests).toBe(1);
        },
        { timeout: 3_000, interval: 10 },
      );

      const startedAt = performance.now();
      await app.close();
      expect(performance.now() - startedAt).toBeLessThan(DRAIN_BUDGET_MS);

      expect(db.poolSnapshot().queuedRequests).toBe(0);
      await drainReaderToEof(reader, DRAIN_BUDGET_MS);

      heldQuery.resolve({ rows: [], rowCount: 0 });
      await blocker;
    });
  });

  it("counts rejected cursors without storing their values", async () => {
    const { db } = createBlockingReplayDb();
    const app = buildServer({ config, logger, db: db as Database, readiness: [] });
    apps.push(app);
    const before = readStreamDisconnectMetrics();
    const response = await app.inject({
      url: "/v1/transfers/1/stream",
      headers: { "last-event-id": "not-a-cursor" },
    });
    expect(response.statusCode).toBe(409);
    expect(readStreamDisconnectMetrics()).toEqual({
      ...before,
      invalid_cursor: before.invalid_cursor + 1,
    });
  });

  it("counts a stalled write once, not again when the stream closes", async () => {
    const { db } = createBlockingReplayDb();
    const app = buildServer({ config, logger, db: db as Database, readiness: [] });
    apps.push(app);
    const before = readStreamDisconnectMetrics();
    const blocked = deferred<void>();
    app.addHook("onRequest", async (_request, reply) => {
      vi.spyOn(reply.raw, "write").mockImplementationOnce(() => {
        blocked.resolve();
        return false;
      });
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const response = app.inject("/v1/transfers/1/stream").then((result) => result.statusCode);
      await blocked.promise;
      await vi.advanceTimersByTimeAsync(PUBLIC_READ_BUDGET_MS);
      expect(await response).toBe(200);
      expect(readStreamDisconnectMetrics()).toEqual({
        ...before,
        backpressure_timeout: before.backpressure_timeout + 1,
      });
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("cancels a blocked injected poll read and closes the live stream on shutdown", async () => {
    await withoutUnhandledRejections(async () => {
      const { db, state } = createBlockingReplayDb();
      const app = buildServer({
        config,
        logger,
        db: db as unknown as Database,
        readiness: [],
      });
      apps.push(app);
      const address = await app.listen({ host: "127.0.0.1", port: 0 });

      const response = await fetch(`${address}/v1/transfers/1/stream?pollIntervalMs=1000`);
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      expect(new TextDecoder().decode(firstChunk.value)).toContain("event: transfer_update");

      await vi.waitFor(
        () => {
          expect(state.signal).toBeDefined();
        },
        { timeout: 3_000, interval: 10 },
      );

      const before = readStreamDisconnectMetrics();
      const startedAt = performance.now();
      await app.close();
      expect(performance.now() - startedAt).toBeLessThan(DRAIN_BUDGET_MS);
      expect(readStreamDisconnectMetrics()).toEqual({
        ...before,
        planned_shutdown: before.planned_shutdown + 1,
      });

      expect(state.signal?.aborted).toBe(true);
      expect(state.settled).toBe(true);
      await drainReaderToEof(reader, DRAIN_BUDGET_MS);
    });
  });

  it("cancels a blocked injected cursor replay read during shutdown", async () => {
    await withoutUnhandledRejections(async () => {
      const { db, state } = createBlockingReplayDb();
      const app = buildServer({
        config,
        logger,
        db: db as unknown as Database,
        readiness: [],
      });
      apps.push(app);

      const responsePromise = app.inject({
        method: "GET",
        url: "/v1/transfers/1/stream",
        headers: { "last-event-id": encodeStreamCursor("1", "0") },
      });

      await vi.waitFor(() => {
        expect(state.signal).toBeDefined();
      });

      const startedAt = performance.now();
      await app.close();
      expect(performance.now() - startedAt).toBeLessThan(DRAIN_BUDGET_MS);

      const response = await responsePromise;
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ code: "unavailable" });
      expect(state.signal?.aborted).toBe(true);
      expect(state.settled).toBe(true);
    });
  });
});
