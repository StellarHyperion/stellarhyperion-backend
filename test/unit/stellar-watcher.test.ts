import {
  StellarRpc,
  StellarRpcError,
  type EventSource,
  type EventsPage,
  type EventsQuery,
} from "../../src/chains/stellar/rpc.js";
import { EventCompletenessError, SCAN_WINDOW_LEDGERS } from "../../src/chains/stellar/cursor.js";
/**
 * The watcher's pass, driven by a fake RPC that reproduces the real one's window behaviour.
 *
 * These tests are about the cursor and the transaction, not about decoding, which has its own
 * suite. The three claims being checked are the three a restart depends on: a pass makes progress
 * even when it finds nothing, a page and the cursor advance commit together, and a cursor is never
 * reused across routers.
 */
import { describe, expect, it } from "vitest";

import { endOfLedgerCursor } from "../../src/chains/stellar/cursor.js";
import type { RawStellarEvent } from "../../src/chains/stellar/events.js";
import {
  planCursorRepair,
  LeaseLostError,
  StaleCursorError,
} from "../../src/chains/stellar/store.js";
import { StellarWatcher } from "../../src/chains/stellar/watcher.js";
import {
  FakeRpc,
  LIVE_ROUTER,
  ROUTER_HISTORY,
  RecordingDb,
  capturingLogger,
  syntheticEvent,
  toid,
} from "../stellar-fakes.js";

const CHAIN = "stellar-testnet";
/** The ledger the live router's first event actually landed in. */
const FIRST_EVENT_LEDGER = 4_965_951;

interface Harness {
  readonly watcher: StellarWatcher;
  readonly db: RecordingDb;
  readonly rpc: FakeRpc;
  readonly lines: { readonly level: string; readonly message: string }[];
}

function harness(
  options: {
    readonly events?: readonly RawStellarEvent[];
    readonly startLedger?: number;
    readonly pageSize?: number;
    readonly maxPagesPerTick?: number;
    readonly latestLedger?: number;
    readonly oldestLedger?: number;
  } = {},
): Harness {
  const db = new RecordingDb();
  const startLedger = options.startLedger ?? FIRST_EVENT_LEDGER;
  const rpc = new FakeRpc({
    events: options.events ?? [],
    // A head far enough ahead to be plausible unless a test says otherwise, so no test is
    // accidentally about a chain whose head is behind its own router.
    latestLedger: options.latestLedger ?? startLedger + 20_000,
    ...(options.oldestLedger === undefined ? {} : { oldestLedger: options.oldestLedger }),
  });
  const { logger, lines } = capturingLogger();
  const watcher = new StellarWatcher({
    chainKey: CHAIN,
    router: LIVE_ROUTER,
    startLedger,
    pageSize: options.pageSize ?? 200,
    ...(options.maxPagesPerTick === undefined ? {} : { maxPagesPerTick: options.maxPagesPerTick }),
    rpc,
    db,
    logger,
    ...(options.maxPagesPerTick === undefined ? {} : { maxPagesPerTick: options.maxPagesPerTick }),
  });
  return { watcher, db, rpc, lines };
}

/** The cursor row `readCursor` expects, as pg would hand it back. */
function cursorRow(
  ledger: number,
  contract = LIVE_ROUTER,
  revision = "1",
): Record<string, unknown> {
  return {
    last_processed: String(ledger),
    contract,
    last_processed_at: new Date("2026-10-01T12:00:00.000Z"),
    revision,
  };
}

/** Cursor writes, read back from the parameters rather than from the watcher's own cache. */
function cursorWrites(db: RecordingDb): { ledger: number; contract: string }[] {
  // writeCursor takes (chain_key, family, contract, last_processed, last_processed_at, hash).
  return db.queries
    .filter(
      (entry) =>
        entry.text.includes("INSERT INTO indexer_cursor") ||
        entry.text.includes("UPDATE indexer_cursor"),
    )
    .map((entry) => ({
      ledger: Number(entry.params[3]),
      contract: String(entry.params[2]),
    }));
}

describe("where a pass starts", () => {
  it("asks by start ledger when there is no cursor", async () => {
    const { watcher, rpc } = harness({ startLedger: FIRST_EVENT_LEDGER });
    await watcher.tick(AbortSignal.timeout(5_000));

    expect(rpc.requests[0]?.startLedger).toBe(FIRST_EVENT_LEDGER);
    expect(rpc.requests[0]?.cursor).toBeUndefined();
  });

  it("resumes from the boundary cursor for the stored ledger, never by start ledger again", async () => {
    // By cursor rather than by `startLedger: stored + 1`, because a cursor-resumed request and a
    // ledger-started one scan ranges that differ by one, and the returned cursor is the only
    // account of where the previous scan actually stopped.
    const { watcher, db, rpc } = harness();
    db.cursorRow = cursorRow(4_970_000);
    await watcher.tick(AbortSignal.timeout(5_000));

    expect(rpc.requests[0]?.cursor).toBe(endOfLedgerCursor(4_970_000));
    expect(rpc.requests[0]?.startLedger).toBeUndefined();
  });

  it("starts a new watched deployment revision instead of reusing an old router's cursor", async () => {
    const previousRouter = "CDIFFERENTROUTERADDRESSTHATSHARESNOHISTORYWITHOURSXXXXXXX";
    const { watcher, db, rpc, lines } = harness({
      startLedger: FIRST_EVENT_LEDGER,
      latestLedger: FIRST_EVENT_LEDGER + 20_000,
    });
    db.cursorRow = { ...cursorRow(4_970_000, previousRouter), deployment_revision: 1 };

    const progressed = await watcher.tick(AbortSignal.timeout(5_000));

    expect(progressed).toBe(true);
    expect(rpc.requests[0]?.startLedger).toBe(FIRST_EVENT_LEDGER);
    expect(rpc.requests[0]?.cursor).toBeUndefined();
    expect(cursorWrites(db)).toEqual([
      { ledger: FIRST_EVENT_LEDGER + 9_999, contract: LIVE_ROUTER },
    ]);
    const revisions = db.matching("INSERT INTO stellar_deployment_revision");
    expect(revisions).toHaveLength(1);
    expect(revisions[0]?.params).toEqual([
      CHAIN,
      2,
      LIVE_ROUTER,
      String(FIRST_EVENT_LEDGER),
      previousRouter,
      "4970000",
    ]);
    expect(
      lines.some((line) => line.message.includes("starting new watched deployment revision")),
    ).toBe(true);
  });

  it("refuses a configured deployment revision older than the stored revision", async () => {
    const db = new RecordingDb();
    db.cursorRow = { ...cursorRow(4_970_000, LIVE_ROUTER), deployment_revision: 3 };
    const { logger } = capturingLogger();
    const watcher = new StellarWatcher({
      chainKey: CHAIN,
      router: LIVE_ROUTER,
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 200,
      deploymentRevision: 2,
      rpc: new FakeRpc({ latestLedger: FIRST_EVENT_LEDGER + 20_000 }),
      db,
      logger,
    });

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(
      /older than stored revision 3/,
    );
    expect(cursorWrites(db)).toEqual([]);
  });
});

describe("a window with nothing in it", () => {
  it("still advances the cursor by the window, because empty is not the same as caught up", async () => {
    // The failure this prevents: a router deployed twenty seven thousand ledgers back whose first
    // events are outside the first window. A watcher that treats an empty page as "caught up"
    // re-reads that one window forever and never arrives.
    const { watcher, db } = harness({ startLedger: 4_900_000, latestLedger: 4_994_000 });

    const progressed = await watcher.tick(AbortSignal.timeout(5_000));

    expect(progressed).toBe(true);
    expect(cursorWrites(db)).toEqual([{ ledger: 4_909_999, contract: LIVE_ROUTER }]);
  });

  it("reports caught up once the window reaches the head", async () => {
    const { watcher, db, rpc } = harness({ startLedger: 4_990_000, latestLedger: 4_994_000 });

    expect(await watcher.tick(AbortSignal.timeout(5_000))).toBe(false);
    expect(cursorWrites(db)).toEqual([{ ledger: rpc.latest, contract: LIVE_ROUTER }]);
    expect(watcher.progress?.behind).toBe(0);
  });

  it("writes no event rows for a window that held none", async () => {
    const { watcher, db } = harness({ startLedger: 4_900_000, latestLedger: 4_994_000 });
    await watcher.tick(AbortSignal.timeout(5_000));

    expect(db.matching("INSERT INTO outbound_transfer")).toEqual([]);
    expect(db.matching("INSERT INTO admin_action")).toEqual([]);
  });
});

describe("the page and the cursor as one commit", () => {
  it("writes every row and the cursor inside the same transaction", async () => {
    // The restart guarantee. Splitting these would turn every crash into either a lost page or a
    // duplicated one, and no later query could tell which.
    const { watcher, db } = harness({ events: ROUTER_HISTORY, startLedger: FIRST_EVENT_LEDGER });
    await watcher.tick(AbortSignal.timeout(5_000));

    const inserts = db.queries.filter(
      (entry) => entry.text.includes("INSERT INTO") && !entry.text.includes("indexer_lease"),
    );
    expect(inserts.length).toBeGreaterThan(1);
    const transactions = new Set(inserts.map((entry) => entry.transaction));
    expect(transactions.size).toBe(1);
    expect([...transactions][0]).not.toBeNull();
    expect(db.commits).toEqual([1]);
  });

  it("advances no cursor when a row in the page fails to write", async () => {
    const { watcher, db } = harness({ events: ROUTER_HISTORY, startLedger: FIRST_EVENT_LEDGER });
    db.failInTransaction = new Error("deadlock detected");

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow("deadlock detected");
    expect(db.rollbacks).toEqual([1]);
    expect(cursorWrites(db)).toEqual([]);
    // And nothing cached, so readiness does not start claiming a position the database never took.
    expect(watcher.progress).toBeNull();
  });

  it("indexes current RPC events without the removed success flag", async () => {
    const queued = ROUTER_HISTORY.find((event) => event.topicJson[1]?.symbol === "queued");
    if (!queued) throw new Error("Missing captured queued event");
    const unflagged = { ...queued };
    delete unflagged.inSuccessfulContractCall;
    const { watcher, db } = harness({ events: [unflagged], startLedger: FIRST_EVENT_LEDGER });
    await watcher.tick(AbortSignal.timeout(5_000));
    expect(watcher.progress?.decoded).toBe(1);
    expect(db.matching("INSERT INTO admin_action")).toHaveLength(1);
  });

  it("never indexes diagnostic events even when a legacy flag is true", async () => {
    const queued = ROUTER_HISTORY.find((event) => event.topicJson[1]?.symbol === "queued");
    if (!queued) throw new Error("Missing captured queued event");
    const { watcher, db } = harness({
      events: [{ ...queued, type: "diagnostic" }],
      startLedger: FIRST_EVENT_LEDGER,
    });
    await watcher.tick(AbortSignal.timeout(5_000));
    expect(watcher.progress?.decoded).toBe(0);
    expect(db.matching("INSERT INTO admin_action")).toHaveLength(0);
  });

  it("skips an event from a reverted call rather than recording a transfer that never happened", async () => {
    const reverted = {
      ...syntheticEvent({ ledger: FIRST_EVENT_LEDGER + 1 }),
      inSuccessfulContractCall: false,
    };
    const { watcher } = harness({ events: [reverted], startLedger: FIRST_EVENT_LEDGER });

    await watcher.tick(AbortSignal.timeout(5_000));

    expect(watcher.progress?.decoded).toBe(0);
    expect(watcher.progress?.skipped).toBe(1);
  });
});

describe("a ledger a page cannot hold", () => {
  it("keeps paging inside one ledger until it has crossed it", async () => {
    // The one case a ledger based cursor cannot describe on its own. Stopping here would set the
    // cursor to the ledger before and read the same page again forever.
    const crowded = [0, 1, 2, 3].map((index) =>
      syntheticEvent({
        ledger: FIRST_EVENT_LEDGER,
        id: `${toid(FIRST_EVENT_LEDGER, 0, index).toString().padStart(19, "0")}-0000000000`,
        txHash: `tx-crowded-${String(index)}`,
      }),
    );
    const next = syntheticEvent({ ledger: FIRST_EVENT_LEDGER + 1 });
    const { watcher, db, rpc } = harness({
      events: [...crowded, next],
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 2,
      latestLedger: FIRST_EVENT_LEDGER + 1,
    });

    await watcher.tick(AbortSignal.timeout(5_000));

    // More than one request, because one page could not cross the ledger on its own.
    expect(rpc.requests.length).toBeGreaterThan(1);
    // Past the crowded ledger rather than stuck on the one before it. 4965950 is the value the
    // stalling version writes, over and over, having read the same two events every time.
    const [write] = cursorWrites(db);
    expect(write?.ledger).toBeGreaterThanOrEqual(FIRST_EVENT_LEDGER);
    // And every event in that ledger was read, which is the thing a cursor stopping short of a
    // drained ledger would have skipped on the next pass.
    expect(watcher.progress?.decoded ?? 0).toBe(0);
    expect(watcher.progress?.skipped).toBe(5);
  });

  it("says so loudly rather than stalling when the ceiling is reached", async () => {
    const crowded = Array.from({ length: 8 }, (_, index) =>
      syntheticEvent({
        ledger: FIRST_EVENT_LEDGER,
        id: `${toid(FIRST_EVENT_LEDGER, 0, index).toString().padStart(19, "0")}-0000000000`,
        txHash: `tx-${String(index)}`,
      }),
    );
    const { watcher, lines } = harness({
      events: crowded,
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 1,
      maxPagesPerTick: 2,
      latestLedger: FIRST_EVENT_LEDGER,
    });

    await watcher.tick(AbortSignal.timeout(5_000));

    expect(lines.some((line) => line.message.includes("more router events than"))).toBe(true);
  });
});

describe("what the watcher says about itself", () => {
  it("is degraded before its first pass, because nothing is indexed yet", () => {
    const { watcher } = harness();
    const report = watcher.readiness();
    expect(report.state).toBe("degraded");
    expect(report.name).toBe(CHAIN);
  });

  it("is degraded while it is behind, and says by how much", async () => {
    const { watcher } = harness({ startLedger: 4_900_000, latestLedger: 4_994_000 });
    await watcher.tick(AbortSignal.timeout(5_000));

    const report = watcher.readiness();
    expect(report.state).toBe("degraded");
    expect(report.detail).toMatch(/\d+ ledgers behind/);
  });

  it("is ready once it is current", async () => {
    const { watcher } = harness({ startLedger: 4_990_000, latestLedger: 4_994_000 });
    await watcher.tick(AbortSignal.timeout(5_000));

    expect(watcher.readiness().state).toBe("ready");
  });

  it("never reports down, because one unreachable chain is not a reason to leave rotation", async () => {
    // The ceiling is deliberate. `/ready` takes the worst report in the process, and a 503 here
    // would stop this replica answering about the chains that are fine.
    const { watcher } = harness({ startLedger: 1, latestLedger: 4_994_000 });
    await watcher.tick(AbortSignal.timeout(5_000)).catch(() => undefined);

    expect(watcher.readiness().state).not.toBe("down");
  });
});

describe("gaps it cannot close", () => {
  it("reports a gap when the window moved past the cursor mid request", async () => {
    // The window really does move between a response and the next request: testnet reported
    // oldestLedger 4872997 and then refused that exact ledger as outside "4873028 - 4993987" on
    // the following call. When the node serves the request anyway, the ledgers between the cursor
    // and the window edge were never read, and saying nothing would leave a hole nobody hears
    // about again.
    const { watcher, db, lines } = harness({
      startLedger: 4_900_000,
      latestLedger: 4_994_000,
      oldestLedger: 4_980_000,
    });
    db.cursorRow = cursorRow(4_970_000);

    await watcher.tick(AbortSignal.timeout(5_000));

    expect(lines.some((line) => line.message.includes("retention window"))).toBe(true);
  });

  it("says a refused range cannot be closed from here rather than retrying it forever", async () => {
    // The commoner half of the same problem: the cursor is below the window and the node refuses
    // outright. Retrying is pointless, so the log names the situation instead of the request.
    const { watcher, db, lines } = harness({ startLedger: 4_990_000, latestLedger: 4_994_000 });
    db.cursorRow = cursorRow(4_000_000);

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(/ledger range/);
    expect(lines.some((line) => line.message.includes("cannot close this gap"))).toBe(true);
  });

  it("logs an unfamiliar event tag once rather than once per event", async () => {
    const ahead = [1, 2, 3].map((offset) =>
      syntheticEvent({
        ledger: FIRST_EVENT_LEDGER + offset,
        topicJson: [{ symbol: "hyperion" }, { symbol: "teleported" }],
      }),
    );
    const { watcher, lines } = harness({ events: ahead, startLedger: FIRST_EVENT_LEDGER });

    await watcher.tick(AbortSignal.timeout(5_000));

    const warnings = lines.filter((line) => line.message.includes("running ahead of the indexer"));
    expect(warnings).toHaveLength(1);
  });
});

describe("compare-and-swap cursor updates (#32)", () => {
  it("rejects stale concurrent cursor writes inside the event transaction and rolls back", async () => {
    const db = new RecordingDb();
    db.cursorRow = cursorRow(FIRST_EVENT_LEDGER - 1, LIVE_ROUTER, "3");
    const innerRpc = new FakeRpc({
      events: ROUTER_HISTORY,
      latestLedger: FIRST_EVENT_LEDGER + 20_000,
    });
    const concurrentRpc = {
      events: async (query: Parameters<FakeRpc["events"]>[0]) => {
        // Simulate another worker advancing the cursor revision while this scan is in flight.
        db.cursorRow = cursorRow(FIRST_EVENT_LEDGER + 100, LIVE_ROUTER, "4");
        return innerRpc.events(query);
      },
    };
    const { logger } = capturingLogger();
    const watcher = new StellarWatcher({
      chainKey: CHAIN,
      router: LIVE_ROUTER,
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 200,
      rpc: concurrentRpc,
      db,
      logger,
    });

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(StaleCursorError);
    expect(db.rollbacks).toEqual([1]);
    expect(db.commits).toEqual([]);
    expect(watcher.progress).toBeNull();
  });

  it("rejects concurrent initial cursor insert when another worker already created it", async () => {
    const db = new RecordingDb();
    const innerRpc = new FakeRpc({
      events: ROUTER_HISTORY,
      latestLedger: FIRST_EVENT_LEDGER + 20_000,
    });
    const concurrentRpc = {
      events: async (query: Parameters<FakeRpc["events"]>[0]) => {
        // Simulate another worker creating the initial cursor row mid-scan.
        db.cursorRow = cursorRow(FIRST_EVENT_LEDGER, LIVE_ROUTER, "1");
        return innerRpc.events(query);
      },
    };
    const { logger } = capturingLogger();
    const watcher = new StellarWatcher({
      chainKey: CHAIN,
      router: LIVE_ROUTER,
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 200,
      rpc: concurrentRpc,
      db,
      logger,
    });

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(StaleCursorError);
    expect(db.rollbacks).toEqual([1]);
    expect(db.commits).toEqual([]);
  });
});

describe("database leases for watcher ownership (#31)", () => {
  it("prevents a scheduled worker from overlapping an active continuous worker", async () => {
    const db = new RecordingDb();
    const rpc = new FakeRpc({ latestLedger: FIRST_EVENT_LEDGER + 20_000 });
    const { logger } = capturingLogger();

    const continuous = new StellarWatcher({
      chainKey: CHAIN,
      router: LIVE_ROUTER,
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 200,
      rpc,
      db,
      logger,
      ownerId: "continuous-1",
      leaseTtlMs: 30_000,
    });
    const scheduled = new StellarWatcher({
      chainKey: CHAIN,
      router: LIVE_ROUTER,
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 200,
      rpc,
      db,
      logger,
      ownerId: "scheduled-1",
      leaseTtlMs: 30_000,
      releaseLeaseOnTick: true,
    });

    await continuous.tick(AbortSignal.timeout(5_000));
    expect(rpc.requests).toHaveLength(1);

    // Scheduled worker sees active lease and skips without hitting RPC or writing cursor.
    const ran = await scheduled.tick(AbortSignal.timeout(5_000));
    expect(ran).toBe(false);
    expect(rpc.requests).toHaveLength(1);
    expect(cursorWrites(db)).toHaveLength(1);

    // Once continuous worker releases (or lease expires), scheduled worker can take over.
    await continuous.release();
    await scheduled.tick(AbortSignal.timeout(5_000));
    expect(rpc.requests).toHaveLength(2);
    expect(cursorWrites(db)).toHaveLength(2);
  });

  it("aborts the transaction if the lease was lost before commit", async () => {
    const db = new RecordingDb();
    const innerRpc = new FakeRpc({
      events: ROUTER_HISTORY,
      latestLedger: FIRST_EVENT_LEDGER + 20_000,
    });
    const stolenRpc = {
      events: async (query: Parameters<FakeRpc["events"]>[0]) => {
        db.leaseRow = {
          owner_id: "other-worker",
          lease_until: new Date(Date.now() + 30_000),
        };
        return innerRpc.events(query);
      },
    };
    const { logger } = capturingLogger();
    const watcher = new StellarWatcher({
      chainKey: CHAIN,
      router: LIVE_ROUTER,
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 200,
      rpc: stolenRpc,
      db,
      logger,
      ownerId: "worker-1",
    });

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(LeaseLostError);
    expect(db.rollbacks).toEqual([1]);
    expect(db.commits).toEqual([]);
  });
});

describe("durable history-gap tracking and historical backfill (#29, #30)", () => {
  it("leaves unavailable archive ranges unresolved instead of trusting a later terminal marker", async () => {
    const db = new RecordingDb();
    const rpc = new FakeRpc({ latestLedger: FIRST_EVENT_LEDGER + 100 });
    const watcher = new StellarWatcher({
      chainKey: CHAIN,
      router: LIVE_ROUTER,
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 200,
      rpc,
      db,
      logger: capturingLogger().logger,
      historicalRpc: new FakeRpc({
        latestLedger: FIRST_EVENT_LEDGER + 100,
        oldestLedger: FIRST_EVENT_LEDGER + 10,
      }),
    });
    await expect(
      watcher.backfillTick(AbortSignal.timeout(5_000), {
        startLedger: FIRST_EVENT_LEDGER,
        endLedger: FIRST_EVENT_LEDGER + 100,
      }),
    ).rejects.toThrow("requested retained range");
    expect(db.backfillRow).toBeNull();
    expect(db.matching("INSERT INTO stellar_event_identity")).toHaveLength(0);
  });

  it("does not apply events after an interrupted backfill's completed boundary", async () => {
    const events = [0, 1].map((index) =>
      syntheticEvent({
        ledger: FIRST_EVENT_LEDGER,
        id: `${toid(FIRST_EVENT_LEDGER, 0, index).toString().padStart(19, "0")}-0000000000`,
      }),
    );
    const db = new RecordingDb();
    const watcher = new StellarWatcher({
      chainKey: CHAIN,
      router: LIVE_ROUTER,
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 1,
      rpc: new FakeRpc(),
      db,
      logger: capturingLogger().logger,
      historicalRpc: new FakeRpc({ events, latestLedger: FIRST_EVENT_LEDGER + 1 }),
      backfillMaxPagesPerTick: 1,
    });
    expect(
      await watcher.backfillTick(AbortSignal.timeout(5_000), {
        startLedger: FIRST_EVENT_LEDGER,
        endLedger: FIRST_EVENT_LEDGER + 1,
      }),
    ).toBe(true);
    expect(db.backfillRow?.next_ledger).toBe(String(FIRST_EVENT_LEDGER));
    expect(db.matching("INSERT INTO stellar_event_identity")).toHaveLength(0);
  });

  it("persists unavailable ledger intervals and marks readiness degraded until reconciled", async () => {
    const db = new RecordingDb();
    db.cursorRow = cursorRow(4_970_000);
    const liveRpc = new FakeRpc({
      latestLedger: 4_980_002,
      oldestLedger: 4_980_000,
    });
    const historicalRpc = new FakeRpc({
      events: [syntheticEvent({ ledger: 4_972_000 }), syntheticEvent({ ledger: 4_978_000 })],
      latestLedger: 4_980_002,
      oldestLedger: 1,
    });
    const { logger } = capturingLogger();
    const watcher = new StellarWatcher({
      chainKey: CHAIN,
      router: LIVE_ROUTER,
      startLedger: 4_900_000,
      pageSize: 200,
      rpc: liveRpc,
      historicalRpc,
      backfillMaxLedgersPerTick: 5_000,
      db,
      logger,
    });

    await watcher.tick(AbortSignal.timeout(5_000));

    expect(db.gaps).toHaveLength(1);
    expect(db.gaps[0]?.start_ledger).toBe("4970001");
    expect(db.gaps[0]?.end_ledger).toBe("4979999");
    expect(db.gaps[0]?.status).toBe("open");
    // Must not claim ready while history is incomplete.
    expect(watcher.readiness().state).toBe("degraded");
    expect(watcher.readiness().detail).toMatch(/unreconciled Stellar history gap/);

    // Bounded backfill pass 1: 4970001..4975000 (5000 ledgers) -> reconciling.
    const more = await watcher.backfillTick(AbortSignal.timeout(5_000));
    expect(more).toBe(true);
    expect(db.gaps[0]?.status).toBe("reconciling");
    expect(db.gaps[0]?.replayed_through).toBe("4975000");

    // Bounded backfill pass 2: 4975001..4979999 -> reconciled.
    const doneMore = await watcher.backfillTick(AbortSignal.timeout(5_000));
    expect(doneMore).toBe(false);
    expect(db.gaps[0]?.status).toBe("reconciled");
    expect(db.gaps[0]?.replayed_through).toBe("4979999");
    expect(watcher.readiness().state).toBe("ready");
  });

  it("persists a gap even when the live RPC refuses the range permanently", async () => {
    const db = new RecordingDb();
    db.cursorRow = cursorRow(4_000_000);
    const rpc = new FakeRpc({ latestLedger: 4_994_000 });
    const { logger } = capturingLogger();
    const watcher = new StellarWatcher({
      chainKey: CHAIN,
      router: LIVE_ROUTER,
      startLedger: 4_990_000,
      pageSize: 200,
      rpc,
      db,
      logger,
    });

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(/ledger range/);
    expect(db.gaps).toHaveLength(1);
    expect(db.gaps[0]?.start_ledger).toBe("4000001");
    expect(db.gaps[0]?.reason).toBe("rpc_range_refused");
  });

  it("tracks bounded explicit-range backfill separately from the live cursor", async () => {
    const db = new RecordingDb();
    db.cursorRow = cursorRow(4_990_000, LIVE_ROUTER, "7");
    const historicalRpc = new FakeRpc({
      events: ROUTER_HISTORY,
      latestLedger: 4_994_000,
      oldestLedger: 1,
    });
    const { logger } = capturingLogger();
    const watcher = new StellarWatcher({
      chainKey: CHAIN,
      router: LIVE_ROUTER,
      startLedger: 4_990_000,
      pageSize: 200,
      rpc: new FakeRpc({ latestLedger: 4_994_000 }),
      historicalRpc,
      backfillMaxLedgersPerTick: 500,
      db,
      logger,
    });

    const more = await watcher.backfillTick(AbortSignal.timeout(5_000), {
      startLedger: FIRST_EVENT_LEDGER,
      endLedger: FIRST_EVENT_LEDGER + 800,
      jobKey: "manual-replay",
    });

    expect(more).toBe(true);
    expect(db.backfillRow?.next_ledger).toBe(String(FIRST_EVENT_LEDGER + 500));
    expect(db.backfillRow?.status).toBe("running");
    // Live cursor was never touched by historical backfill.
    expect(db.cursorRow.last_processed).toBe("4990000");
    expect(db.cursorRow.revision).toBe("7");

    const more2 = await watcher.backfillTick(AbortSignal.timeout(5_000), {
      startLedger: FIRST_EVENT_LEDGER,
      endLedger: FIRST_EVENT_LEDGER + 800,
      jobKey: "manual-replay",
    });
    expect(more2).toBe(false);
    expect(db.backfillRow?.status).toBe("completed");
    expect(db.cursorRow.last_processed).toBe("4990000");
  });

  it("requires an explicitly configured historical provider for backfill", async () => {
    const { watcher } = harness();
    await expect(watcher.backfillTick(AbortSignal.timeout(5_000))).rejects.toThrow(
      /historical event provider is not configured/,
    );
  });
});

describe("scan progress journals (#37)", () => {
  it("records requested range, committed range, event counts, and null interruption on success", async () => {
    const { watcher } = harness({
      events: ROUTER_HISTORY,
      startLedger: FIRST_EVENT_LEDGER,
      latestLedger: FIRST_EVENT_LEDGER + 20_000,
    });

    await watcher.tick(AbortSignal.timeout(5_000));

    const journal = watcher.lastJournal;
    expect(journal).not.toBeNull();
    expect(journal?.chainKey).toBe(CHAIN);
    expect(journal?.requestedRange).toEqual({
      from: FIRST_EVENT_LEDGER,
      to: FIRST_EVENT_LEDGER + 9_999,
    });
    expect(journal?.committedRange).toEqual({
      from: FIRST_EVENT_LEDGER,
      to: FIRST_EVENT_LEDGER + 9_999,
    });
    const expectedInWindow = ROUTER_HISTORY.filter(
      (event) => event.ledger <= FIRST_EVENT_LEDGER + 9_999,
    ).length;
    expect(journal?.eventCounts.fetched).toBe(expectedInWindow);
    expect(journal?.eventCounts.decoded).toBeGreaterThan(0);
    expect(journal?.eventCounts.conflicts).toBe(0);
    expect(journal?.pages).toBe(1);
    expect(journal?.interruptionReason).toBeNull();
  });

  it("records interruptionReason and null committedRange when a transaction rolls back", async () => {
    const { watcher, db } = harness({
      events: ROUTER_HISTORY,
      startLedger: FIRST_EVENT_LEDGER,
    });
    db.failInTransaction = new Error("deadlock detected");

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow("deadlock detected");

    const journal = watcher.lastJournal;
    expect(journal?.committedRange).toBeNull();
    expect(journal?.interruptionReason).toBe("deadlock detected");
  });

  it("records max_pages_reached when a crowded ledger hits the page ceiling", async () => {
    const crowded = Array.from({ length: 4 }, (_, index) =>
      syntheticEvent({
        ledger: FIRST_EVENT_LEDGER,
        id: `${toid(FIRST_EVENT_LEDGER, 0, index).toString().padStart(19, "0")}-0000000000`,
        txHash: `tx-cap-${String(index)}`,
      }),
    );
    const { watcher } = harness({
      events: crowded,
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 1,
      maxPagesPerTick: 2,
      latestLedger: FIRST_EVENT_LEDGER,
    });

    await watcher.tick(AbortSignal.timeout(5_000));

    expect(watcher.lastJournal?.interruptionReason).toBe("max_pages_reached");
    expect(watcher.lastJournal?.pages).toBe(2);
  });
});

describe("graceful watcher draining (#38)", () => {
  it("stops new RPC requests when cancelled before or during scan", async () => {
    const { watcher, rpc } = harness({ startLedger: FIRST_EVENT_LEDGER });
    const controller = new AbortController();
    controller.abort();

    const progressed = await watcher.tick(controller.signal);

    expect(progressed).toBe(false);
    expect(rpc.requests).toHaveLength(0);
    expect(watcher.lastJournal?.interruptionReason).toBe("cancelled");
    expect(watcher.lastJournal?.committedRange).toBeNull();
  });

  it("waits for an in-flight event transaction to finish committing before drain() resolves", async () => {
    const { watcher, db, rpc } = harness({
      events: ROUTER_HISTORY,
      startLedger: FIRST_EVENT_LEDGER,
    });

    let releaseTx!: () => void;
    const txEntered = new Promise<void>((resolve) => {
      const originalTransaction = db.transaction.bind(db);
      db.transaction = async (work) => {
        return originalTransaction(async (tx) => {
          resolve();
          await new Promise<void>((done) => {
            releaseTx = done;
          });
          return work(tx);
        });
      };
    });

    const tickPromise = watcher.tick(AbortSignal.timeout(5_000));
    await txEntered;

    let drainResolved = false;
    const drainPromise = watcher.drain().then(() => {
      drainResolved = true;
    });

    await Promise.resolve();
    expect(drainResolved).toBe(false);
    expect(watcher.isDraining).toBe(true);

    releaseTx();
    await drainPromise;
    await tickPromise;

    expect(drainResolved).toBe(true);
    expect(db.commits).toEqual([1]);
    expect(cursorWrites(db)).toHaveLength(1);

    // Subsequent ticks must not issue new RPC requests once drained.
    const requestsBefore = rpc.requests.length;
    expect(await watcher.tick(AbortSignal.timeout(5_000))).toBe(false);
    expect(rpc.requests.length).toBe(requestsBefore);
  });
});

describe("event identity conflict detection (#39)", () => {
  it("treats identical replays as idempotent and detects distinct payloads for the same canonical identity", async () => {
    const queued = ROUTER_HISTORY.find((event) => event.topicJson[1]?.symbol === "queued");
    if (!queued) throw new Error("Missing captured queued event");

    const conflicting: RawStellarEvent = {
      ...queued,
      id: `${toid(queued.ledger + 1, 0, 0)
        .toString()
        .padStart(19, "0")}-0000000000`,
      ledger: queued.ledger + 1,
      txHash: "0xconflictingtxhash",
    };

    const { watcher, db, lines } = harness({
      events: [queued, conflicting],
      startLedger: queued.ledger,
      latestLedger: queued.ledger + 5,
    });

    await watcher.tick(AbortSignal.timeout(5_000));

    // Only the first payload should have been written; the conflicting one is quarantined.
    expect(db.matching("INSERT INTO admin_action")).toHaveLength(1);
    expect(watcher.conflicts).toHaveLength(1);
    expect(watcher.conflicts[0]?.identity).toMatch(/^actionQueued:/);
    expect(watcher.conflicts[0]?.differingFields).toContain("txHash");
    expect(watcher.lastJournal?.eventCounts.conflicts).toBe(1);
    expect(lines.some((line) => line.message.includes("conflicting payload detected"))).toBe(true);
  });

  it("allows identical replay of the same event without recording a conflict", async () => {
    const queued = ROUTER_HISTORY.find((event) => event.topicJson[1]?.symbol === "queued");
    if (!queued) throw new Error("Missing captured queued event");

    const { watcher, db } = harness({
      events: [queued],
      startLedger: queued.ledger,
      latestLedger: queued.ledger + 5,
    });

    await watcher.tick(AbortSignal.timeout(5_000));
    // Rewind cursor to re-read the exact same ledger and event.
    db.cursorRow = cursorRow(queued.ledger - 1);
    await watcher.tick(AbortSignal.timeout(5_000));

    expect(watcher.conflicts).toHaveLength(0);
  });
});

describe("read-only cursor repair planner (#40)", () => {
  it("generates an unsigned advance_cursor proposal from verified journal boundaries without writing to DB", async () => {
    const { watcher, db } = harness({
      events: ROUTER_HISTORY,
      startLedger: FIRST_EVENT_LEDGER,
      latestLedger: FIRST_EVENT_LEDGER + 20_000,
    });

    await watcher.tick(AbortSignal.timeout(5_000));
    const queriesBefore = db.queries.length;

    // Simulate a stale cursor row behind the verified journal boundary.
    const staleLedger = FIRST_EVENT_LEDGER + 100;
    db.cursorRow = cursorRow(staleLedger);

    const proposal = await watcher.planRepair();

    expect(proposal.unsigned).toBe(true);
    expect(proposal.readOnly).toBe(true);
    expect(proposal.action).toBe("advance_cursor");
    expect(proposal.currentPosition).toBe(String(staleLedger));
    expect(proposal.proposedPosition).toBe(String(FIRST_EVENT_LEDGER + 9_999));
    expect(proposal.proposedRpcCursor).toBe(endOfLedgerCursor(FIRST_EVENT_LEDGER + 9_999));
    expect(proposal.sql).toContain("UPDATE indexer_cursor");
    // Read durable journals, conflicts and cursor; no repair writes.
    expect(db.queries.length).toBe(queriesBefore + 3);
    expect(db.queries[db.queries.length - 1]?.text).toContain("SELECT last_processed");
  });

  it("proposes backfill_required with gap bounds when cursor fell behind retention with no verified boundary", () => {
    const proposal = planCursorRepair({
      chainKey: CHAIN,
      expectedContract: LIVE_ROUTER,
      startLedger: 4_900_000,
      currentCursor: {
        position: 4_800_000n,
        revision: 1n,
        deploymentRevision: 1,
        contract: LIVE_ROUTER,
        observedAt: null,
        hash: null,
      },
      retainedHistory: {
        oldestLedger: 4_950_000,
        latestLedger: 4_994_000,
        observedAt: new Date(),
      },
      verifiedBoundaries: [],
      conflicts: [],
    });

    expect(proposal.unsigned).toBe(true);
    expect(proposal.readOnly).toBe(true);
    expect(proposal.action).toBe("backfill_required");
    expect(proposal.gap).toEqual({ from: 4_800_001, to: 4_949_999 });
    expect(proposal.sql).toBeNull();
  });

  it("proposes reset_cursor on contract mismatch and flags conflicts when present", async () => {
    const queued = ROUTER_HISTORY.find((event) => event.topicJson[1]?.symbol === "queued");
    if (!queued) throw new Error("Missing captured queued event");

    const conflicting: RawStellarEvent = {
      ...queued,
      id: `${toid(queued.ledger + 1, 0, 0)
        .toString()
        .padStart(19, "0")}-0000000000`,
      ledger: queued.ledger + 1,
      txHash: "0xconflictingtxhash",
    };

    const { watcher, db } = harness({
      events: [queued, conflicting],
      startLedger: queued.ledger,
      latestLedger: queued.ledger + 5,
    });
    await watcher.tick(AbortSignal.timeout(5_000));

    db.cursorRow = cursorRow(
      queued.ledger,
      "CDIFFERENTROUTERADDRESSTHATSHARESNOHISTORYWITHOURSXXXXXXX",
    );
    const proposal = await watcher.planRepair();

    expect(proposal.action).toBe("reset_cursor");
    expect(proposal.blockedByConflicts).toBe(true);
    expect(proposal.conflictCount).toBe(1);
    expect(proposal.sql).toContain("DELETE FROM indexer_cursor");
  });
});

describe("quarantine for unknown and undecodable events", () => {
  it("persists unknown events in the quarantine table with their exact source position", async () => {
    const unknown = syntheticEvent({
      ledger: FIRST_EVENT_LEDGER + 2,
      id: `${toid(FIRST_EVENT_LEDGER + 2, 3, 1)
        .toString()
        .padStart(19, "0")}-0000000004`,
      txHash: "tx-unknown-pos",
      transactionIndex: 3,
      operationIndex: 1,
      topicJson: [{ symbol: "hyperion" }, { symbol: "future_event" }],
      valueJson: { map: [{ key: { symbol: "foo" }, val: { u32: 42 } }] },
    });
    const { watcher, db } = harness({
      events: [unknown],
      startLedger: FIRST_EVENT_LEDGER,
      latestLedger: FIRST_EVENT_LEDGER + 5,
    });

    await watcher.tick(AbortSignal.timeout(5_000));

    const quarantined = db.matching("INSERT INTO stellar_event_quarantine");
    expect(quarantined).toHaveLength(1);
    expect(quarantined[0]?.transaction).not.toBeNull();
    expect(quarantined[0]?.params.slice(0, 11)).toEqual([
      CHAIN,
      LIVE_ROUTER,
      1,
      unknown.id,
      String(unknown.ledger),
      "tx-unknown-pos",
      3,
      1,
      new Date(unknown.ledgerClosedAt),
      "unknown_tag",
      "future_event",
    ]);
    expect(quarantined[0]?.params[11]).toBeNull();
    expect(watcher.progress?.quarantined).toBe(1);
    expect(cursorWrites(db)).toEqual([{ ledger: FIRST_EVENT_LEDGER + 5, contract: LIVE_ROUTER }]);
  });

  it("quarantines decode errors and bounds oversized payloads without stalling the ledger", async () => {
    const hugePadding = "x".repeat(20_000);
    const malformed = syntheticEvent({
      ledger: FIRST_EVENT_LEDGER + 1,
      id: `${toid(FIRST_EVENT_LEDGER + 1, 1, 0)
        .toString()
        .padStart(19, "0")}-0000000000`,
      txHash: "tx-malformed",
      transactionIndex: 1,
      operationIndex: 0,
      topicJson: [{ symbol: "hyperion" }, { symbol: "out" }],
      // Missing `transfer` map triggers ScValError, while padding exceeds 16 KiB raw limit.
      valueJson: { map: [{ key: { symbol: "junk" }, val: { string: hugePadding } }] },
    });
    const { watcher, db, lines } = harness({
      events: [malformed],
      startLedger: FIRST_EVENT_LEDGER,
      latestLedger: FIRST_EVENT_LEDGER + 2,
    });

    await watcher.tick(AbortSignal.timeout(5_000));

    const quarantined = db.matching("INSERT INTO stellar_event_quarantine");
    expect(quarantined).toHaveLength(1);
    expect(quarantined[0]?.params[9]).toBe("decode_error");
    expect(typeof quarantined[0]?.params[11]).toBe("string");
    expect(String(quarantined[0]?.params[11]).length).toBeLessThanOrEqual(1_024);

    const storedRaw = JSON.parse(String(quarantined[0]?.params[12])) as {
      truncated?: boolean;
      id?: string;
      ledger?: number;
      txHash?: string;
    };
    expect(storedRaw.truncated).toBe(true);
    expect(storedRaw.id).toBe(malformed.id);
    expect(storedRaw.ledger).toBe(malformed.ledger);
    expect(storedRaw.txHash).toBe("tx-malformed");
    expect(lines.some((line) => line.message.includes("failed to decode"))).toBe(true);
    expect(cursorWrites(db)).toEqual([{ ledger: FIRST_EVENT_LEDGER + 2, contract: LIVE_ROUTER }]);
  });
});

describe("event-source completeness checks", () => {
  function singlePageWatcher(page: EventsPage): {
    watcher: StellarWatcher;
    db: RecordingDb;
  } {
    const db = new RecordingDb();
    const { logger } = capturingLogger();
    const rpc: EventSource = {
      events: (_query: EventsQuery) => Promise.resolve(page),
    };
    const watcher = new StellarWatcher({
      chainKey: CHAIN,
      router: LIVE_ROUTER,
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 50,
      rpc,
      db,
      logger,
    });
    return { watcher, db };
  }

  it("refuses an invalid provider ledger range before declaring a boundary complete", async () => {
    const { watcher, db } = singlePageWatcher({
      events: [],
      cursor: endOfLedgerCursor(FIRST_EVENT_LEDGER + 10),
      oldestLedger: FIRST_EVENT_LEDGER + 20,
      latestLedger: FIRST_EVENT_LEDGER + 10,
    });

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(EventCompletenessError);
    expect(cursorWrites(db)).toEqual([]);
  });

  it("refuses out-of-order events within a page", async () => {
    const first = syntheticEvent({ ledger: FIRST_EVENT_LEDGER + 1 });
    const second = syntheticEvent({ ledger: FIRST_EVENT_LEDGER + 2 });
    const { watcher, db } = singlePageWatcher({
      events: [second, first],
      cursor: endOfLedgerCursor(FIRST_EVENT_LEDGER + 10),
      oldestLedger: FIRST_EVENT_LEDGER,
      latestLedger: FIRST_EVENT_LEDGER + 10,
    });

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(/out of order/);
    expect(cursorWrites(db)).toEqual([]);
  });

  it("refuses an empty page that carries a mid-ledger cursor instead of an end marker", async () => {
    const midLedger = `${toid(FIRST_EVENT_LEDGER + 5, 0, 0)
      .toString()
      .padStart(19, "0")}-0000000001`;
    const { watcher, db } = singlePageWatcher({
      events: [],
      cursor: midLedger,
      oldestLedger: FIRST_EVENT_LEDGER,
      latestLedger: FIRST_EVENT_LEDGER + 10,
    });

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(/end-of-window marker/);
    expect(cursorWrites(db)).toEqual([]);
  });

  it("refuses an end marker that claims completion past latestLedger", async () => {
    const { watcher, db } = singlePageWatcher({
      events: [],
      cursor: endOfLedgerCursor(FIRST_EVENT_LEDGER + 20),
      oldestLedger: FIRST_EVENT_LEDGER,
      latestLedger: FIRST_EVENT_LEDGER + 10,
    });

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(/past latestLedger/);
    expect(cursorWrites(db)).toEqual([]);
  });

  it("#421 advances across a valid empty range followed by a populated range only through explicitly covered ledgers", async () => {
    const emptyEnd = FIRST_EVENT_LEDGER + 999;
    const populatedEnd = emptyEnd + 500;
    const head1 = FIRST_EVENT_LEDGER + 5_000;
    const head2 = FIRST_EVENT_LEDGER + 6_000;

    const firstEvent = syntheticEvent({
      ledger: emptyEnd + 50,
      id: `${toid(emptyEnd + 50, 0, 0)
        .toString()
        .padStart(19, "0")}-0000000000`,
      txHash: "tx-populated-1",
    });
    const secondEvent = syntheticEvent({
      ledger: emptyEnd + 200,
      id: `${toid(emptyEnd + 200, 0, 0)
        .toString()
        .padStart(19, "0")}-0000000000`,
      txHash: "tx-populated-2",
    });

    const requests: EventsQuery[] = [];
    const pages: EventsPage[] = [
      {
        events: [],
        cursor: endOfLedgerCursor(emptyEnd),
        oldestLedger: FIRST_EVENT_LEDGER,
        latestLedger: head1,
      },
      {
        events: [firstEvent, secondEvent],
        cursor: endOfLedgerCursor(populatedEnd),
        oldestLedger: FIRST_EVENT_LEDGER,
        latestLedger: head2,
      },
    ];

    const db = new RecordingDb();
    const { logger } = capturingLogger();
    const rpc: EventSource = {
      events: (query: EventsQuery) => {
        requests.push(query);
        const next = pages.shift();
        if (next === undefined) throw new Error("unexpected extra RPC request");
        return Promise.resolve(next);
      },
    };
    const watcher = new StellarWatcher({
      chainKey: CHAIN,
      router: LIVE_ROUTER,
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 50,
      rpc,
      db,
      logger,
    });

    const progressed1 = await watcher.tick(AbortSignal.timeout(5_000));
    expect(progressed1).toBe(true);
    expect(requests[0]?.startLedger).toBe(FIRST_EVENT_LEDGER);
    expect(cursorWrites(db)).toEqual([{ ledger: emptyEnd, contract: LIVE_ROUTER }]);
    expect(watcher.progress).toMatchObject({
      ledger: emptyEnd,
      decoded: 0,
      skipped: 0,
      behind: head1 - emptyEnd,
    });

    db.cursorRow = cursorRow(emptyEnd, LIVE_ROUTER);
    const progressed2 = await watcher.tick(AbortSignal.timeout(5_000));
    expect(progressed2).toBe(true);
    expect(requests[1]?.startLedger).toBeUndefined();
    expect(requests[1]?.cursor).toBe(endOfLedgerCursor(emptyEnd));
    expect(cursorWrites(db)).toEqual([
      { ledger: emptyEnd, contract: LIVE_ROUTER },
      { ledger: populatedEnd, contract: LIVE_ROUTER },
    ]);
    expect(watcher.progress).toMatchObject({
      ledger: populatedEnd,
      decoded: 0,
      skipped: 2,
      behind: head2 - populatedEnd,
    });
  });
});

describe("adaptive scan-window sizing", () => {
  it("shrinks and grows the requested ledger range while preserving complete-through semantics", async () => {
    const denseLedger = FIRST_EVENT_LEDGER + 10;
    const denseEvents = [0, 1, 2].map((idx) =>
      syntheticEvent({
        ledger: denseLedger + idx,
        id: `${toid(denseLedger + idx, 0, 0)
          .toString()
          .padStart(19, "0")}-0000000000`,
        txHash: `tx-dense-${String(idx)}`,
      }),
    );
    const rpc = new FakeRpc({
      events: denseEvents,
      latestLedger: FIRST_EVENT_LEDGER + 30_000,
    });
    const db = new RecordingDb();
    const { logger } = capturingLogger();
    const watcher = new StellarWatcher({
      chainKey: CHAIN,
      router: LIVE_ROUTER,
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 2,
      rpc,
      db,
      logger,
      adaptiveWindow: {
        minLedgers: 1_000,
        maxLedgers: SCAN_WINDOW_LEDGERS,
        targetDurationMs: 2_000,
        fastDurationMs: 500,
      },
    });

    // Tick 1: saturated page (2 events === pageSize 2, more in window) stops mid-window at
    // denseLedger + 1, so completeThrough is denseLedger, and shrinks window from 10_000 to 5_000.
    await watcher.tick(AbortSignal.timeout(5_000));
    expect(watcher.windowLedgers).toBe(5_000);
    const firstWrite = cursorWrites(db)[0];
    expect(firstWrite?.ledger).toBe(denseLedger);

    // Tick 2: resumes from cursor with endLedger bounding the shrunk 5_000-ledger window,
    // hits the remaining 2 events (saturated again), and shrinks to 2_500.
    db.cursorRow = cursorRow(firstWrite!.ledger, LIVE_ROUTER);
    await watcher.tick(AbortSignal.timeout(5_000));
    expect(rpc.requests[1]?.cursor).toBe(endOfLedgerCursor(firstWrite!.ledger));
    expect(rpc.requests[1]?.endLedger).toBe(firstWrite!.ledger + 1 + 5_000);
    const secondWrite = cursorWrites(db)[1];
    expect(secondWrite?.ledger).toBe(firstWrite!.ledger + 5_000);
    expect(watcher.windowLedgers).toBe(2_500);

    // Tick 3: empty fast page in the 2_500-ledger window grows back to 5_000.
    db.cursorRow = cursorRow(secondWrite!.ledger, LIVE_ROUTER);
    await watcher.tick(AbortSignal.timeout(5_000));
    expect(rpc.requests[2]?.endLedger).toBe(secondWrite!.ledger + 1 + 2_500);
    expect(cursorWrites(db)[2]?.ledger).toBe(secondWrite!.ledger + 2_500);
    expect(watcher.windowLedgers).toBe(5_000);
  });

  it("records bounded window adjustment reasons without event IDs or provider URLs (#422)", async () => {
    const denseLedger = FIRST_EVENT_LEDGER + 1;
    const denseEvents = [0, 1].map((idx) =>
      syntheticEvent({
        ledger: denseLedger,
        id: `${toid(denseLedger).toString().padStart(19, "0")}-${String(idx).padStart(10, "0")}`,
      }),
    );
    const providerUrl = "https://rpc-secret-host.example/soroban?token=secret-123";
    const fakeRpc = new FakeRpc({
      events: denseEvents,
      latestLedger: FIRST_EVENT_LEDGER + 30_000,
    });
    let failWithTimeout = false;
    const rpc: EventSource = {
      events: async (query) => {
        if (failWithTimeout) {
          throw new StellarRpcError("getEvents", `request timeout against ${providerUrl}`, true);
        }
        return fakeRpc.events(query);
      },
    };
    const db = new RecordingDb();
    const { logger, lines } = capturingLogger();
    const watcher = new StellarWatcher({
      chainKey: CHAIN,
      router: LIVE_ROUTER,
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 2,
      rpc,
      db,
      logger,
      adaptiveWindow: {
        minLedgers: 1_000,
        maxLedgers: SCAN_WINDOW_LEDGERS,
        targetDurationMs: 2_000,
        fastDurationMs: 500,
      },
    });

    // 1. Saturated page -> shrink due to density_pressure.
    await watcher.tick(AbortSignal.timeout(5_000));
    expect(watcher.windowMetrics.adjustments.shrink.density_pressure).toBe(1);
    expect(watcher.windowMetrics.adjustments.shrink.provider_timeout).toBe(0);
    expect(watcher.windowMetrics.lastAdjustment).toEqual({
      direction: "shrink",
      reason: "density_pressure",
      fromLedgers: SCAN_WINDOW_LEDGERS,
      toLedgers: 5_000,
    });

    // 2. Provider timeout -> shrink due to provider_timeout.
    failWithTimeout = true;
    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(StellarRpcError);
    expect(watcher.windowMetrics.adjustments.shrink.provider_timeout).toBe(1);
    expect(watcher.windowMetrics.lastAdjustment).toEqual({
      direction: "shrink",
      reason: "provider_timeout",
      fromLedgers: 5_000,
      toLedgers: 2_500,
    });

    // 3. Fast sparse page -> grow due to sparse_fast.
    failWithTimeout = false;
    db.cursorRow = cursorRow(denseLedger, LIVE_ROUTER);
    await watcher.tick(AbortSignal.timeout(5_000));
    expect(watcher.windowMetrics.adjustments.grow.sparse_fast).toBe(1);

    const serializedMetrics = JSON.stringify(watcher.windowMetrics);
    expect(serializedMetrics).not.toContain(providerUrl);
    expect(serializedMetrics).not.toContain("rpc-secret-host.example");
    for (const ev of denseEvents) {
      expect(serializedMetrics).not.toContain(ev.id);
    }
    const adjustmentLogs = lines.filter(
      (line) => line.message === "adjusted stellar catch-up scan window",
    );
    expect(adjustmentLogs.length).toBe(3);
  });
});

describe("provider continuity separate from watcher readiness (#426)", () => {
  it("distinguishes unavailable historical ledgers from a head read timeout while preserving readiness policy", async () => {
    const db = new RecordingDb();
    const { logger } = capturingLogger();
    let mode: "timeout" | "range_refused" | "healthy" = "timeout";
    const fakeRpc = new FakeRpc({ latestLedger: FIRST_EVENT_LEDGER + 5 });
    const rpc: EventSource = {
      events: async (query) => {
        if (mode === "timeout") {
          throw new StellarRpcError("getEvents", "request timed out", true);
        }
        if (mode === "range_refused") {
          throw new StellarRpcError(
            "getEvents",
            `startLedger must be within ledger range ${String(FIRST_EVENT_LEDGER + 100)} - ${String(FIRST_EVENT_LEDGER + 500)}`,
            false,
          );
        }
        return fakeRpc.events(query);
      },
    };
    const watcher = new StellarWatcher({
      chainKey: CHAIN,
      router: LIVE_ROUTER,
      startLedger: FIRST_EVENT_LEDGER,
      pageSize: 200,
      rpc,
      db,
      logger,
    });

    expect(watcher.providerContinuity().state).toBe("unknown");
    expect(watcher.readiness().state).toBe("degraded");

    // 1. Timeout reading current head.
    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(StellarRpcError);
    expect(watcher.providerContinuity()).toMatchObject({
      state: "head_read_timeout",
      headReadTimedOut: true,
      historicalLedgersUnavailable: false,
    });
    // Readiness policy preserved: still degraded because no pass has completed yet.
    expect(watcher.readiness()).toMatchObject({
      state: "degraded",
      detail: "has not completed a pass yet, so nothing it could be asked about is indexed",
    });

    // 2. Unavailable historical ledgers (range refused).
    mode = "range_refused";
    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(StellarRpcError);
    expect(watcher.providerContinuity()).toMatchObject({
      state: "historical_ledgers_unavailable",
      historicalLedgersUnavailable: true,
    });

    // 3. Healthy pass clears head timeout, while open gaps keep historical_ledgers_unavailable until reconciled.
    mode = "healthy";
    db.gaps.splice(0, db.gaps.length);
    await watcher.tick(AbortSignal.timeout(5_000));
    expect(watcher.providerContinuity()).toMatchObject({
      state: "continuous",
      headReadTimedOut: false,
      historicalLedgersUnavailable: false,
    });
    expect(watcher.readiness().state).toBe("ready");
  });
});

describe("ledger record normalization at the JavaScript integer boundary (#424)", () => {
  it("rejects oversized and fractional sequence fields from StellarRpc without rounding", async () => {
    const originalFetch = globalThis.fetch;
    try {
      const badPayloads: unknown[] = [
        { sequence: Number.MAX_SAFE_INTEGER + 1 }, // 9007199254740992
        { sequence: "9007199254740993" }, // string that Number() would round to 9007199254740992
        { sequence: 4_966_659.5 }, // fractional
        { sequence: "4966659.5" }, // fractional string
      ];
      for (const result of badPayloads) {
        globalThis.fetch = () =>
          Promise.resolve(
            new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        const client = new StellarRpc("https://provider.invalid");
        await expect(client.latestLedger()).rejects.toThrow(StellarRpcError);
      }

      const badEventsPayloads: unknown[] = [
        { events: [], cursor: null, latestLedger: Number.MAX_SAFE_INTEGER + 1, oldestLedger: 1 },
        { events: [], cursor: null, latestLedger: "9007199254740993", oldestLedger: 1 },
        { events: [], cursor: null, latestLedger: 4_966_659.5, oldestLedger: 1 },
        { events: [], cursor: null, latestLedger: 4_966_659, oldestLedger: 1.25 },
      ];
      for (const result of badEventsPayloads) {
        globalThis.fetch = () =>
          Promise.resolve(
            new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        const client = new StellarRpc("https://provider.invalid");
        await expect(
          client.events({ contractIds: [LIVE_ROUTER], startLedger: 1, limit: 10 }),
        ).rejects.toThrow(StellarRpcError);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects oversized and fractional event ledger fields without advancing the cursor", async () => {
    const baseEvent = syntheticEvent({ ledger: FIRST_EVENT_LEDGER });
    const badPages: EventsPage[] = [
      {
        events: [{ ...baseEvent, ledger: Number.MAX_SAFE_INTEGER + 1 }],
        cursor: endOfLedgerCursor(FIRST_EVENT_LEDGER),
        latestLedger: FIRST_EVENT_LEDGER + 10,
        oldestLedger: FIRST_EVENT_LEDGER,
      },
      {
        events: [{ ...baseEvent, ledger: FIRST_EVENT_LEDGER + 0.5 }],
        cursor: endOfLedgerCursor(FIRST_EVENT_LEDGER),
        latestLedger: FIRST_EVENT_LEDGER + 10,
        oldestLedger: FIRST_EVENT_LEDGER,
      },
      {
        events: [{ ...baseEvent, ledger: "9007199254740993" as unknown as number }],
        cursor: endOfLedgerCursor(FIRST_EVENT_LEDGER),
        latestLedger: FIRST_EVENT_LEDGER + 10,
        oldestLedger: FIRST_EVENT_LEDGER,
      },
    ];

    for (const page of badPages) {
      const db = new RecordingDb();
      const { logger } = capturingLogger();
      const rpc: EventSource = {
        events: () => Promise.resolve(page),
      };
      const watcher = new StellarWatcher({
        chainKey: CHAIN,
        router: LIVE_ROUTER,
        startLedger: FIRST_EVENT_LEDGER,
        pageSize: 200,
        rpc,
        db,
        logger,
      });

      await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(
        EventCompletenessError,
      );
      expect(cursorWrites(db)).toEqual([]);
      expect(watcher.progress).toBeNull();
    }
  });
});
