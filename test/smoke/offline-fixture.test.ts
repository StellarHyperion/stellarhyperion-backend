/**
 * Offline fixture smoke: one read API request and one mocked watcher scan, with no PostgreSQL,
 * Redis or public network. Every socket connection and `fetch` is refused, so a regression that
 * quietly starts dialling a dependency fails here instead of hanging or passing by luck.
 *
 * This is a fast confidence check, not a replacement for the integration gate: it never runs
 * migrations, SQL, lease contention or real RPC pagination. See "Offline fixture smoke" in README.
 */
import { Socket } from "node:net";

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";

import { StellarWatcher } from "../../src/chains/stellar/watcher.js";
import { loadConfig } from "../../src/config/config.js";
import type { Database } from "../../src/db/pool.js";
import { buildServer } from "../../src/http/server.js";
import { completeEnv } from "../helpers.js";
import {
  FakeRpc,
  LIVE_ROUTER,
  ROUTER_HISTORY,
  RecordingDb,
  capturingLogger,
} from "../stellar-fakes.js";

/** The ledger the live router's first event landed in. */
const FIRST_EVENT_LEDGER = 4_965_951;

const TRANSFER_ROW = {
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
};

/** Answers the transfer lookup from a fixture row and everything else with no rows. */
class FixtureReadDb {
  readonly queries: string[] = [];

  query(text: string): Promise<{ rows: readonly Record<string, unknown>[]; rowCount: number }> {
    this.queries.push(text);
    if (text.includes("outbound_transfer") && text.includes("WHERE t.id = $1"))
      return Promise.resolve({ rows: [TRANSFER_ROW], rowCount: 1 });
    return Promise.resolve({ rows: [], rowCount: 0 });
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }
}

describe("offline fixture smoke", () => {
  let connect: MockInstance;
  let fetchSpy: MockInstance;

  beforeAll(() => {
    connect = vi.spyOn(Socket.prototype, "connect").mockImplementation(() => {
      throw new Error("offline smoke: a socket connection was attempted");
    });
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("offline smoke: a network fetch was attempted");
    });
  });

  afterEach(() => {
    expect(connect).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it("serves a transfer from the read API using fixture rows", async () => {
    const db = new FixtureReadDb();
    const app = buildServer({
      config: loadConfig({ env: completeEnv() }),
      logger: capturingLogger().logger,
      db: db as unknown as Database,
      readiness: [],
    });
    try {
      const response = await app.inject({ method: "GET", url: "/v1/transfers/10" });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        id: "10",
        origin: { chain: "sepolia", nonce: "42" },
      });
      expect(db.queries.length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });

  it("runs one Stellar watcher scan against a mocked RPC and database", async () => {
    const db = new RecordingDb();
    const rpc = new FakeRpc({ events: ROUTER_HISTORY, latestLedger: FIRST_EVENT_LEDGER + 20_000 });
    const watcher = new StellarWatcher({
      chainKey: "stellar-testnet",
      router: LIVE_ROUTER,
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 200,
      rpc,
      db,
      logger: capturingLogger().logger,
    });

    await watcher.tick(AbortSignal.timeout(5_000));

    expect(rpc.requests.length).toBeGreaterThan(0);
    expect(db.matching("INSERT INTO source_event").length).toBeGreaterThan(0);
    expect(
      db.queries.some(
        (entry) =>
          entry.text.includes("INSERT INTO indexer_cursor") ||
          entry.text.includes("UPDATE indexer_cursor"),
      ),
    ).toBe(true);
    expect(db.commits).toEqual([1]);
  });
});
