/**
 * The EVM watcher's pass, on a chain that can change its mind.
 *
 * The Stellar suite checks a cursor that only ever moves forward. This one checks the two things
 * that have no Stellar equivalent: the confirmation line the watcher refuses to read past, and
 * what happens when the chain reorganises past it anyway. The second is why the client is faked
 * rather than pointed at anvil, which will mine on demand but will not rewrite history underneath
 * a running watcher.
 */
import { describe, expect, it } from "vitest";

import { EvmWatcher } from "../../src/chains/evm/watcher.js";
import { MAX_OPEN_INGESTION_REJECTIONS } from "../../src/chains/writers.js";
import { viemClient, type EvmClient, type RawEvmLog } from "../../src/chains/evm/client.js";
import { fetchEvmLogsAdaptive } from "../../src/chains/evm/logs.js";
import type { EvmLogRangeLimitError } from "../../src/chains/evm/logs.js";
import {
  ANVIL_HISTORY,
  ANVIL_CHAIN_ID,
  ANVIL_ROUTER,
  ANVIL_START_BLOCK,
  FakeEvmClient,
  encodedLog,
  evmLog,
} from "../evm-fakes.js";
import { RecordingDb, capturingLogger } from "../stellar-fakes.js";

const CHAIN = "sepolia";

interface Harness {
  readonly watcher: EvmWatcher;
  readonly db: RecordingDb;
  readonly client: FakeEvmClient;
  readonly lines: { readonly level: string; readonly message: string }[];
}

function harness(
  options: {
    readonly head?: bigint;
    readonly confirmations?: number;
    readonly reorgDepth?: number;
    readonly logRange?: number;
    readonly client?: FakeEvmClient;
    readonly finalityMode?: "confirmations" | "finalized";
    readonly allowFinalityFallback?: boolean;
    readonly deploymentRevision?: number;
    readonly db?: RecordingDb;
  } = {},
): Harness {
  const db = options.db ?? new RecordingDb();
  const client =
    options.client ?? new FakeEvmClient(options.head === undefined ? {} : { head: options.head });
  const { logger, lines } = capturingLogger();
  const watcher = new EvmWatcher({
    chainKey: CHAIN,
    router: ANVIL_ROUTER,
    chainId: ANVIL_CHAIN_ID,
    startBlock: ANVIL_START_BLOCK,
    confirmations: options.confirmations ?? 3,
    finalityMode: options.finalityMode ?? "confirmations",
    allowFinalityFallback: options.allowFinalityFallback ?? false,
    reorgDepth: options.reorgDepth ?? 5,
    logRange: options.logRange ?? 2_000,
    ...(options.deploymentRevision === undefined
      ? {}
      : { deploymentRevision: options.deploymentRevision }),
    client,
    db,
    logger,
  });
  return { watcher, db, client, lines };
}

/** The cursor row `readCursor` expects, as pg would hand it back. */
function cursorRow(
  block: bigint,
  hash: string | null,
  contract = ANVIL_ROUTER,
  observedAt = new Date("2026-10-01T12:00:00.000Z"),
): Record<string, unknown> {
  return {
    last_processed: block.toString(),
    contract,
    last_processed_at: observedAt,
    last_processed_hash: hash,
  };
}

function retainCheckpoint(db: RecordingDb, client: FakeEvmClient, block: bigint): void {
  db.evmBlockCheckpoints.push({
    chain_key: CHAIN,
    contract: ANVIL_ROUTER.toLowerCase(),
    deployment_revision: 1,
    block_number: block.toString(),
    block_hash: client.stampFor(block).hash,
  });
}

/** Cursor writes, read back from the parameters rather than from the watcher's own cache. */
function rawCursorWrites(db: RecordingDb) {
  return db.queries.filter(
    (entry) =>
      entry.text.includes("INSERT INTO indexer_cursor") ||
      entry.text.includes("UPDATE indexer_cursor"),
  );
}

function cursorWrites(db: RecordingDb): { block: bigint; family: string; hash: string | null }[] {
  // writeCursor takes (chain_key, family, contract, last_processed, last_processed_at, hash).
  return db.queries
    .filter(
      (entry) =>
        entry.text.includes("INSERT INTO indexer_cursor") ||
        entry.text.includes("UPDATE indexer_cursor"),
    )
    .map((entry) => ({
      block: BigInt(String(entry.params[3])),
      family: String(entry.params[1]),
      hash: typeof entry.params[5] === "string" ? entry.params[5] : null,
    }));
}

describe("the line it will not read past", () => {
  it("splits provider-limited ranges, returns deterministic unique logs, and reports minimum failures", async () => {
    const sample = ANVIL_HISTORY[0];
    if (!sample) throw new Error("Expected captured EVM log fixture.");
    const queries: { fromBlock: bigint; toBlock: bigint }[] = [];
    const client = {
      logs: (query: { fromBlock: bigint; toBlock: bigint }): Promise<readonly RawEvmLog[]> => {
        queries.push(query);
        if (query.toBlock - query.fromBlock + 1n > 1n)
          return Promise.reject(
            new Error("query returned more than the allowed number of results"),
          );
        const log = { ...sample, blockNumber: query.fromBlock, logIndex: 1 };
        return Promise.resolve([log, log]);
      },
    };

    const logs = await fetchEvmLogsAdaptive(client, {
      address: ANVIL_ROUTER,
      fromBlock: 10n,
      toBlock: 13n,
    });

    expect(logs.map((log) => log.blockNumber)).toEqual([10n, 11n, 12n, 13n]);
    expect(logs).toHaveLength(4);
    expect(queries.filter((query) => query.fromBlock !== query.toBlock)).toHaveLength(3);

    await expect(
      fetchEvmLogsAdaptive(
        { logs: () => Promise.reject(new Error("block range too wide")) },
        { address: ANVIL_ROUTER, fromBlock: 7n, toBlock: 7n },
      ),
    ).rejects.toMatchObject({
      name: "EvmLogRangeLimitError",
      fromBlock: 7n,
      toBlock: 7n,
      message: "EVM provider rejected the minimum log range 7-7.",
    } satisfies Partial<EvmLogRangeLimitError>);
  });

  it("records finalized-block evidence and stops at its boundary", async () => {
    class FinalizedClient extends FakeEvmClient {
      finalizedBlock() {
        return Promise.resolve({ number: 20n, hash: this.stampFor(20n).hash });
      }
    }
    const { watcher, db, client } = harness({
      client: new FinalizedClient({ head: 100n }),
      finalityMode: "finalized",
    });
    await watcher.tick(AbortSignal.timeout(5_000));
    expect(client.logQueries[0]?.toBlock).toBe(20n);
    const record = db.matching("INSERT INTO evm_scan_provenance")[0];
    expect(record?.params.slice(13)).toEqual([
      "finalized",
      false,
      "finalized",
      "20",
      client.stampFor(20n).hash,
    ]);
  });

  it("requires explicit fallback when finalized tags are unsupported", async () => {
    const strict = harness({ head: 100n, finalityMode: "finalized" });
    await expect(strict.watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(
      "fallback is disabled",
    );
    expect(cursorWrites(strict.db)).toEqual([]);
    const fallback = harness({
      head: 100n,
      finalityMode: "finalized",
      allowFinalityFallback: true,
    });
    await fallback.watcher.tick(AbortSignal.timeout(5_000));
    expect(fallback.client.logQueries[0]?.toBlock).toBe(97n);
    expect(fallback.db.matching("INSERT INTO evm_scan_provenance")[0]?.params.slice(13)).toEqual([
      "finalized",
      true,
      "confirmations",
      null,
      null,
    ]);
  });

  it("rejects impossible finalized evidence even if unsupported-tag fallback is enabled", async () => {
    class InvalidClient extends FakeEvmClient {
      finalizedBlock() {
        return Promise.resolve({ number: 101n, hash: this.stampFor(101n).hash });
      }
    }
    const { watcher, db } = harness({
      client: new InvalidClient({ head: 100n }),
      finalityMode: "finalized",
      allowFinalityFallback: true,
    });
    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(
      "invalid finalized block evidence",
    );
    expect(cursorWrites(db)).toEqual([]);
  });

  it("aborts the cursor transaction if ownership is lost during provider reads", async () => {
    const { watcher, db, client } = harness({ head: 100n });
    const original = client.logs.bind(client);
    client.logs = (query) => {
      db.leaseRow = { owner_id: "replacement-worker", lease_until: new Date(Date.now() + 60_000) };
      return original(query);
    };
    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow("watcher lease lost");
    expect(cursorWrites(db)).toEqual([]);
    expect(db.rollbacks).toEqual([1]);
  });

  it("stops at the head minus this chain's confirmations", async () => {
    // One block on Arc and twelve on Ethereum are the same kind of fact, which is why the number
    // comes from the registry per chain rather than from one constant here.
    const { watcher, db } = harness({ head: 100n, confirmations: 12 });

    await watcher.tick(AbortSignal.timeout(5_000));

    expect(cursorWrites(db)).toEqual([{ block: 88n, family: "evm", hash: expect.any(String) }]);
  });

  it("asks for logs only up to the confirmed block, never to the head", async () => {
    const { watcher, client } = harness({ head: 100n, confirmations: 12 });
    await watcher.tick(AbortSignal.timeout(5_000));

    expect(client.logQueries[0]?.toBlock).toBe(88n);
    expect(client.logQueries[0]?.fromBlock).toBe(ANVIL_START_BLOCK);
  });

  it("does nothing at all when the whole chain is still inside the confirmation window", async () => {
    // A fresh chain shorter than its own confirmation depth. Reading it would mean writing rows
    // the chain has not committed to.
    const { watcher, db, client } = harness({ head: 5n, confirmations: 12 });

    expect(await watcher.tick(AbortSignal.timeout(5_000))).toBe(false);
    expect(client.logQueries).toEqual([]);
    expect(cursorWrites(db)).toEqual([]);
  });

  it("walks forward one log range at a time and says it has more to do", async () => {
    const { watcher, db } = harness({ head: 100n, confirmations: 0, logRange: 10 });

    const progressed = await watcher.tick(AbortSignal.timeout(5_000));

    expect(progressed).toBe(true);
    expect(cursorWrites(db)[0]?.block).toBe(ANVIL_START_BLOCK + 9n);
  });
});

describe("when the chain changes its mind", () => {
  it("rewinds to the latest retained checkpoint that remains canonical", async () => {
    const client = new FakeEvmClient({ head: 60n });
    const { watcher, db, lines } = harness({ client, confirmations: 3, reorgDepth: 5 });
    // A cursor written for a hash the chain no longer agrees with.
    db.cursorRow = cursorRow(40n, "0xdeadbeef");
    retainCheckpoint(db, client, 35n);

    await watcher.tick(AbortSignal.timeout(5_000));

    // The verified block 35 survives; the watcher replays from the next block.
    expect(client.logQueries[0]?.fromBlock).toBe(36n);
    expect(
      lines.some((line) => line.level === "50" && line.message.includes("bounded range")),
    ).toBe(true);
  });

  it("recovers past the configured reorg depth using a deeper canonical checkpoint", async () => {
    const client = new FakeEvmClient({ head: 60n });
    const { watcher, db } = harness({ client, confirmations: 3, reorgDepth: 5 });
    db.cursorRow = cursorRow(40n, "0xdeadbeef");
    retainCheckpoint(db, client, 10n);
    client.reorg(20n, []);

    await watcher.tick(AbortSignal.timeout(5_000));

    expect(client.logQueries[0]?.fromBlock).toBe(11n);
    expect(db.matching("block_number >= $4")[0]?.params[3]).toBe("11");
    expect(watcher.progress?.block).toBe(40n);
    await watcher.tick(AbortSignal.timeout(5_000));
    expect(watcher.readiness().state).toBe("ready");
  });

  it("keeps readiness down when the reorg range exceeds the automatic recovery limit", async () => {
    const position = ANVIL_START_BLOCK + 10_001n;
    const { watcher, db } = harness({ head: position + 3n });
    db.cursorRow = cursorRow(position, "0xdeadbeef");

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(
      "operator recovery required",
    );

    expect(watcher.recoveryPending).toBe(true);
    expect(watcher.readiness()).toMatchObject({ state: "down" });
    expect(cursorWrites(db)).toEqual([]);
  });

  it("treats a block the node has forgotten as a reorg rather than as an error", async () => {
    // The other way a node reports the same event: not a different hash, but no block at all.
    // Reading that as a failure would back the poller off and leave the cursor sitting on a block
    // that no longer exists.
    const client = new FakeEvmClient({ head: 60n });
    client.forget(40n);
    const { watcher, db, lines } = harness({ client, confirmations: 3, reorgDepth: 5 });
    db.cursorRow = cursorRow(40n, "0x1234");
    retainCheckpoint(db, client, 35n);

    await watcher.tick(AbortSignal.timeout(5_000));

    expect(client.logQueries[0]?.fromBlock).toBe(36n);
    expect(lines.some((line) => line.message.includes("bounded range"))).toBe(true);
    expect(watcher.recoveryPending).toBe(true);
    expect(cursorWrites(db)).toEqual([]);
  });

  it("keeps a failed reorg pending until the replacement range commits", async () => {
    const { watcher, db } = harness({ head: 60n });
    db.cursorRow = cursorRow(40n, "0xdeadbeef");
    db.failInTransaction = new Error("replacement write failed");
    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(
      "replacement write failed",
    );
    expect(watcher.recoveryPending).toBe(true);
    expect(watcher.readiness()).toMatchObject({ state: "down" });
    expect(db.commits).toHaveLength(0);
    expect(db.cursorRow.last_processed).toBe("40");
    db.failInTransaction = null;
    await watcher.tick(AbortSignal.timeout(5_000));
    expect(watcher.recoveryPending).toBe(false);
    expect(watcher.progress?.reorgs).toBe(1);
    expect(watcher.progress?.block).toBe(40n);
    await watcher.tick(AbortSignal.timeout(5_000));
    expect(watcher.readiness()).toMatchObject({ state: "ready" });
  });

  it("permits explicit newer router activation and refuses stale workers switching back", async () => {
    const { watcher, db } = harness({ head: 60n, deploymentRevision: 2 });
    const retired = "0x0000000000000000000000000000000000000001";
    db.cursorRow = { ...cursorRow(40n, "0xabc", retired), deployment_revision: 1 };
    await watcher.tick(AbortSignal.timeout(5_000));
    expect(db.cursorRow.contract).toBe(ANVIL_ROUTER);
    expect(db.cursorRow.deployment_revision).toBe(2);
    const { logger } = capturingLogger();
    const stale = new EvmWatcher({
      chainKey: CHAIN,
      router: retired,
      chainId: ANVIL_CHAIN_ID,
      startBlock: ANVIL_START_BLOCK,
      deploymentRevision: 1,
      confirmations: 3,
      reorgDepth: 5,
      logRange: 2000,
      client: new FakeEvmClient({ head: 60n }),
      db,
      logger,
    });
    if (db.leaseRow !== null) db.leaseRow.lease_until = new Date(0);
    await expect(stale.tick(AbortSignal.timeout(5_000))).rejects.toThrow(
      "explicit newer deployment revision",
    );
    expect(db.cursorRow.deployment_revision).toBe(2);
  });

  it("carries on quietly when the hash still matches", async () => {
    const client = new FakeEvmClient({ head: 60n });
    const { watcher, db, lines } = harness({ client, confirmations: 3 });
    const stamp = client.stampFor(40n);
    db.cursorRow = cursorRow(
      40n,
      stamp.hash,
      ANVIL_ROUTER,
      new Date(Number(stamp.timestamp) * 1000),
    );

    await watcher.tick(AbortSignal.timeout(5_000));

    // Straight on from the next block, with no rewind and nothing logged about a reorg.
    expect(client.logQueries[0]?.fromBlock).toBe(41n);
    expect(lines.some((line) => line.message.includes("reorg"))).toBe(false);
  });

  it("rejects a provider that moves block timestamps backwards", async () => {
    const client = new FakeEvmClient({
      head: 60n,
      logs: [evmLog({ blockNumber: 10n, logIndex: 0 }), evmLog({ blockNumber: 20n, logIndex: 0 })],
    });
    const readBlocks = client.blocks.bind(client);
    client.blocks = async (numbers) => {
      const found = await readBlocks(numbers);
      const earlier = found.get(10n);
      const later = found.get(20n);
      if (earlier) found.set(10n, { ...earlier, timestamp: 2_000_000_000n });
      if (later) found.set(20n, { ...later, timestamp: 1_000_000_000n });
      return found;
    };
    const { watcher, db } = harness({ client, confirmations: 0 });

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow("is earlier than block");
    expect(cursorWrites(db)).toEqual([]);
  });

  it("rejects an empty range ending before the prior cursor timestamp", async () => {
    const client = new FakeEvmClient({ head: 60n, logs: [] });
    const stamp = client.stampFor(40n);
    const { watcher, db } = harness({ client, confirmations: 3 });
    db.cursorRow = cursorRow(
      40n,
      stamp.hash,
      ANVIL_ROUTER,
      new Date(Number(stamp.timestamp) * 1000),
    );
    const readBlocks = client.blocks.bind(client);
    client.blocks = async (numbers) => {
      const found = await readBlocks(numbers);
      const end = found.get(57n);
      if (end) found.set(57n, { ...end, timestamp: stamp.timestamp - 1n });
      return found;
    };
    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow("is earlier than block");
    expect(cursorWrites(db)).toEqual([]);
  });

  it("rejects a cursor timestamp that contradicts its own committed hash", async () => {
    const client = new FakeEvmClient({ head: 60n });
    const stamp = client.stampFor(40n);
    const { watcher, db } = harness({ client, confirmations: 3 });
    db.cursorRow = cursorRow(
      40n,
      stamp.hash,
      ANVIL_ROUTER,
      new Date((Number(stamp.timestamp) + 1) * 1000),
    );

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(
      "timestamp conflicts with the committed cursor timestamp",
    );
    expect(cursorWrites(db)).toEqual([]);
  });

  it("never rewinds past the block the router was deployed in", async () => {
    // Winding back five from block two would ask for a negative block, and asking a node for one
    // is a different error from the one actually happening.
    const client = new FakeEvmClient({ head: 60n });
    const { watcher, db } = harness({ client, reorgDepth: 50 });
    db.cursorRow = cursorRow(ANVIL_START_BLOCK + 1n, "0xdeadbeef");

    await watcher.tick(AbortSignal.timeout(5_000));

    expect(client.logQueries[0]?.fromBlock).toBe(ANVIL_START_BLOCK);
  });

  it("writes nothing when the end of the range vanishes mid pass", async () => {
    const client = new FakeEvmClient({ head: 60n });
    const { watcher, db } = harness({ client, confirmations: 3, logRange: 2_000 });
    client.forget(57n);

    expect(await watcher.tick(AbortSignal.timeout(5_000))).toBe(false);
    expect(cursorWrites(db)).toEqual([]);
  });

  it("skips a log the node has marked as removed", async () => {
    // A log from a block that is no longer canonical. Indexing one records a transfer that is not
    // on the chain any more.
    const orphaned = ANVIL_HISTORY.map((log) => ({ ...log, removed: true }));
    const client = new FakeEvmClient({ logs: orphaned, head: 60n });
    const { watcher } = harness({ client, confirmations: 3 });

    await watcher.tick(AbortSignal.timeout(5_000));

    expect(watcher.progress?.written).toBe(0);
    expect(watcher.progress?.ignored).toBe(orphaned.length);
  });
});

describe("the range and the cursor as one commit", () => {
  it("can replay a bounded range without moving the live cursor", async () => {
    const client = new FakeEvmClient({ head: 60n });
    const { watcher, db } = harness({ client, confirmations: 3 });

    const result = await watcher.backfillRange(ANVIL_START_BLOCK, 57n, AbortSignal.timeout(5_000));

    expect(result.written).toBeGreaterThan(0);
    expect(cursorWrites(db)).toEqual([]);
    expect(db.commits).toEqual([1]);
  });

  it("does not commit a historical range after cancellation", async () => {
    const client = new FakeEvmClient({ head: 60n });
    const { watcher, db } = harness({ client, confirmations: 3 });
    const controller = new AbortController();
    controller.abort();

    await expect(watcher.backfillRange(ANVIL_START_BLOCK, 57n, controller.signal)).rejects.toThrow(
      "backfill cancelled",
    );
    expect(db.commits).toEqual([]);
    expect(cursorWrites(db)).toEqual([]);
  });

  it("writes every row and the cursor inside the same transaction", async () => {
    const { watcher, db } = harness({ head: 60n, confirmations: 3 });

    await watcher.tick(AbortSignal.timeout(5_000));

    const inserts = db.queries.filter(
      (entry) => entry.text.includes("INSERT INTO") && !entry.text.includes("indexer_lease"),
    );
    expect(inserts.length).toBeGreaterThan(1);
    expect(new Set(inserts.map((entry) => entry.transaction)).size).toBe(1);
    expect(db.commits).toEqual([1]);
  });

  it("advances no cursor when a row in the range fails to write", async () => {
    const { watcher, db } = harness({ head: 60n, confirmations: 3 });
    db.failInTransaction = new Error("deadlock detected");

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow("deadlock detected");
    expect(db.rollbacks).toEqual([1]);
    expect(cursorWrites(db)).toEqual([]);
    expect(watcher.progress).toBeNull();
  });

  it("records the cursor as an evm row carrying a block hash", async () => {
    // The hash is the whole reason the column was added. Without it the next pass cannot tell
    // advancing from being handed a different history.
    const { watcher, db, client } = harness({ head: 60n, confirmations: 3 });

    await watcher.tick(AbortSignal.timeout(5_000));

    const [write] = cursorWrites(db);
    expect(write?.family).toBe("evm");
    expect(write?.hash).toBe(client.stampFor(57n).hash);
  });

  it("refuses an endpoint that is not the chain the record claims", async () => {
    // The EVM half of the guard the Stellar side already has on the network passphrase. A testnet
    // config pointed at a mainnet endpoint indexes real transfers into a database that says
    // testnet, and every number downstream is then confidently wrong. Thrown rather than degraded,
    // because there is no useful partial behaviour when the rows would be filed under the wrong
    // chain.
    const client = new FakeEvmClient({ head: 60n, chainId: 1 });
    const { watcher, db } = harness({ client });

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(
      /reports chain id 1 and the deployment record says/,
    );
    expect(cursorWrites(db)).toEqual([]);
  });

  it("asks the node what chain it is once, not once per pass", async () => {
    // An endpoint does not change its mind about which chain it is, so a call per poll would be a
    // request a second for an answer that never moves.
    const client = new FakeEvmClient({ head: 60n });
    const { watcher } = harness({ client, confirmations: 3 });

    await watcher.tick(AbortSignal.timeout(5_000));
    await watcher.tick(AbortSignal.timeout(5_000));

    expect(client.chainIdCalls).toBe(1);
  });

  it("refuses a cursor written for a router at another address", async () => {
    const { watcher, db } = harness({ head: 60n });
    db.cursorRow = cursorRow(40n, "0xabc", "0x000000000000000000000000000000000000dead");

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(
      /needs its cursor reset rather than reused/,
    );
  });
});

describe("what the watcher says about itself", () => {
  it("is degraded before its first pass", () => {
    const { watcher } = harness();
    expect(watcher.readiness()).toMatchObject({ name: CHAIN, state: "degraded" });
  });

  it("is ready when it is sitting at the confirmation line", async () => {
    // Being `confirmations` blocks behind the head is the design, so reporting it as lag would
    // leave a healthy watcher permanently degraded.
    const { watcher } = harness({ head: 60n, confirmations: 12 });
    await watcher.tick(AbortSignal.timeout(5_000));

    const report = watcher.readiness();
    expect(report.state).toBe("ready");
    expect(report.detail).toContain("12 confirmations behind");
  });

  it("is degraded while it is still catching up, and says by how much", async () => {
    const { watcher } = harness({ head: 1_000n, confirmations: 0, logRange: 10 });
    await watcher.tick(AbortSignal.timeout(5_000));

    const report = watcher.readiness();
    expect(report.state).toBe("degraded");
    expect(report.detail).toMatch(/\d+ blocks behind/);
  });

  it("does not report down merely because a provider is unreachable", async () => {
    const { watcher } = harness({ head: 60n, confirmations: 3 });
    await watcher.tick(AbortSignal.timeout(5_000)).catch(() => undefined);
    expect(watcher.readiness().state).not.toBe("down");
  });
});

describe("unknown router logs", () => {
  it("quarantines the raw payload instead of materializing a transfer", async () => {
    const unknown: RawEvmLog = {
      address: ANVIL_ROUTER,
      blockNumber: 20n,
      transactionHash: `0x${"12".repeat(32)}`,
      logIndex: 0,
      data: "0xdeadbeef",
      topics: [`0x${"34".repeat(32)}`],
      removed: false,
    };
    const { watcher, db } = harness({
      client: new FakeEvmClient({ logs: [unknown], head: 60n }),
      confirmations: 3,
    });

    await watcher.tick(AbortSignal.timeout(5_000));

    expect(db.matching("INSERT INTO evm_log_quarantine")).toHaveLength(1);
    expect(db.matching("INSERT INTO outbound_transfer")).toHaveLength(0);
    expect(db.matching("INSERT INTO inbound_delivery")).toHaveLength(0);
    expect(db.matching("DELETE FROM evm_log_quarantine")).toHaveLength(1);
    expect(db.matching("INSERT INTO evm_log_quarantine")[0]?.params).toEqual(
      expect.arrayContaining(["unsupported_signature_or_payload", unknown.data]),
    );
  });
});

describe("an arrival, which the capture has none of", () => {
  const RECIPIENT = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
  const TOKEN = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
  const MESSAGE = `0x${"ab".repeat(32)}` as const;
  const TX = `0x${"cd".repeat(32)}` as const;

  /** The two logs the router emits for a parked delivery, in the order it emits them. */
  function parkedDelivery(block: bigint) {
    return [
      encodedLog(
        "ClaimParked",
        {
          id: 7n,
          recipient: RECIPIENT,
          token: TOKEN,
          amount: 500_000n,
          route: 0,
          sourceChain: "stellar-testnet",
          sourceNonce: 42n,
        },
        { blockNumber: block, logIndex: 0, txHash: TX },
      ),
      encodedLog(
        "BridgeIn",
        {
          route: 0,
          recipient: RECIPIENT,
          token: TOKEN,
          amount: 500_000n,
          sourceChain: "stellar-testnet",
          sourceNonce: 42n,
          messageId: MESSAGE,
        },
        { blockNumber: block, logIndex: 1, txHash: TX },
      ),
    ];
  }

  /** Parameters of the one insert into a table, so a test can read what was written. */
  function inserted(db: RecordingDb, table: string): readonly unknown[] {
    const rows = db.matching(`INSERT INTO ${table}`);
    expect(rows).toHaveLength(1);
    return rows[0]?.params ?? [];
  }

  it("excludes every reversed pair after the diagnostic budget is exhausted", async () => {
    const logs = Array.from({ length: 60 }, (_, index) => {
      const [parked, inbound] = parkedDelivery(60n);
      const transactionHash: `0x${string}` = `0x${index.toString(16).padStart(64, "0")}`;
      if (!parked || !inbound) throw new Error("missing pair");
      return [
        { ...inbound, logIndex: index * 2, transactionHash },
        { ...parked, logIndex: index * 2 + 1, transactionHash },
      ];
    }).flat();
    const { watcher, db } = harness({
      client: new FakeEvmClient({ head: 100n, logs }),
      confirmations: 0,
    });
    await watcher.tick(AbortSignal.timeout(5_000));
    expect(db.matching("INSERT INTO inbound_delivery")).toHaveLength(0);
    expect(db.matching("INSERT INTO pending_claim")).toHaveLength(0);
    expect(db.matching("INSERT INTO evm_log_quarantine")).toHaveLength(100);
    // The raw diagnostic is capped, but every excluded log keeps a durable rejection in the
    // transaction that advances the cursor, so none is passed silently.
    const rejections = db.matching("INSERT INTO ingestion_rejection");
    expect(rejections).toHaveLength(120);
    const cursorTx = rawCursorWrites(db)[0]?.transaction;
    expect(cursorTx).not.toBeNull();
    expect(rejections.every((entry) => entry.transaction === cursorTx)).toBe(true);
    expect(rejections[0]?.params).toEqual(
      expect.arrayContaining(["evm", "ordering_conflict", false]),
    );
    expect(cursorWrites(db)).toHaveLength(1);
  });

  it("advances no cursor past a rejection when the open rejection bound is reached", async () => {
    const [parked, inbound] = parkedDelivery(60n);
    if (!parked || !inbound) throw new Error("missing pair");
    const { watcher, db } = harness({
      client: new FakeEvmClient({
        head: 100n,
        logs: [
          { ...inbound, logIndex: 0 },
          { ...parked, logIndex: 1 },
        ],
      }),
      confirmations: 0,
    });
    db.openRejections = MAX_OPEN_INGESTION_REJECTIONS;
    await watcher.tick(AbortSignal.timeout(5_000)).catch(() => undefined);
    expect(db.matching("INSERT INTO ingestion_rejection")).toHaveLength(0);
    expect(
      rawCursorWrites(db).filter(
        (entry) => entry.transaction !== null && db.commits.includes(entry.transaction),
      ),
    ).toHaveLength(0);
  });

  it("orders several logs that share a block by log index, not provider order", async () => {
    const first = encodedLog(
      "BridgeIn",
      {
        route: 0,
        recipient: RECIPIENT,
        token: TOKEN,
        amount: 500_000n,
        sourceChain: "stellar-testnet",
        sourceNonce: 1n,
        messageId: MESSAGE,
      },
      { blockNumber: 20n, logIndex: 0, txHash: `0x${"11".repeat(32)}` },
    );
    const second = encodedLog(
      "BridgeIn",
      {
        route: 0,
        recipient: RECIPIENT,
        token: TOKEN,
        amount: 500_000n,
        sourceChain: "stellar-testnet",
        sourceNonce: 2n,
        messageId: MESSAGE,
      },
      { blockNumber: 20n, logIndex: 1, txHash: `0x${"22".repeat(32)}` },
    );
    const client = new FakeEvmClient({ logs: [second, first], head: 60n });
    const { watcher, db } = harness({ client, confirmations: 3 });

    await watcher.tick(AbortSignal.timeout(5_000));

    expect(db.matching("INSERT INTO inbound_delivery").map((entry) => entry.params[3])).toEqual([
      "1",
      "2",
    ]);
  });

  it("rejects two logs that claim the same block and log index", async () => {
    const first = encodedLog(
      "BridgeIn",
      {
        route: 0,
        recipient: RECIPIENT,
        token: TOKEN,
        amount: 500_000n,
        sourceChain: "stellar-testnet",
        sourceNonce: 1n,
        messageId: MESSAGE,
      },
      { blockNumber: 20n, logIndex: 0, txHash: `0x${"11".repeat(32)}` },
    );
    const second = { ...first, transactionHash: `0x${"22".repeat(32)}` as const };
    const client = new FakeEvmClient({ logs: [first, second], head: 60n });
    const { watcher, db } = harness({ client, confirmations: 3 });

    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(
      "conflicting logs share block",
    );
    expect(cursorWrites(db)).toEqual([]);
  });

  it("does not mark an arrival delivered when the provider omits its parked claim", async () => {
    const client = new FakeEvmClient({ head: 100n, logs: parkedDelivery(60n) });
    const getLogs = client.logs.bind(client);
    client.logs = async (query) => (await getLogs(query)).slice(1);
    const { watcher, db } = harness({ client, confirmations: 0 });
    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(
      "omitted a router receipt log",
    );
    expect(cursorWrites(db)).toEqual([]);
    expect(db.matching("INSERT INTO inbound_delivery")).toHaveLength(0);
  });

  it("normalizes provider enumeration order before pairing a valid arrival", async () => {
    const client = new FakeEvmClient({ head: 100n, logs: parkedDelivery(60n) });
    const getLogs = client.logs.bind(client);
    client.logs = async (query) => [...(await getLogs(query))].reverse();
    const { watcher, db } = harness({ client, confirmations: 0 });
    await watcher.tick(AbortSignal.timeout(5_000));
    expect(db.matching("INSERT INTO evm_log_quarantine")).toHaveLength(0);
    expect(db.matching("INSERT INTO inbound_delivery")[0]?.params[8]).toBe(false);
  });

  it("records a delivery that landed as delivered, with no claim", async () => {
    // A BridgeIn on its own. The log carries no flag saying it succeeded, so "no ClaimParked in
    // this transaction" is the only evidence there is.
    const landed = encodedLog(
      "BridgeIn",
      {
        route: 0,
        recipient: RECIPIENT,
        token: TOKEN,
        amount: 500_000n,
        sourceChain: "stellar-testnet",
        sourceNonce: 42n,
        messageId: MESSAGE,
      },
      { blockNumber: 20n, logIndex: 0, txHash: TX },
    );
    const client = new FakeEvmClient({ logs: [landed], head: 60n });
    const { watcher, db } = harness({ client, confirmations: 3 });

    await watcher.tick(AbortSignal.timeout(5_000));

    // (destination_chain, route, source_chain, source_nonce, rail_message_id, recipient, token,
    //  amount, delivered, claim_id, ...)
    const params = inserted(db, "inbound_delivery");
    expect(params[8]).toBe(true);
    expect(params[9]).toBeNull();
    // The rail's own id, which the Soroban event does not carry even though its router guards
    // replay on exactly that value.
    expect(params[4]).toBe(MESSAGE);
  });

  it("pairs a parked claim with the arrival emitted after it in the same transaction", async () => {
    // The whole reason this pairing exists. Without it every parked delivery records as delivered,
    // which is wrong and also violates inbound_delivery_claim the moment a recipient is frozen.
    const client = new FakeEvmClient({ logs: parkedDelivery(20n), head: 60n });
    const { watcher, db } = harness({ client, confirmations: 3 });

    await watcher.tick(AbortSignal.timeout(5_000));

    const params = inserted(db, "inbound_delivery");
    expect(params[8]).toBe(false);
    expect(params[9]).toBe("7");

    // And the claim itself, with the block timestamp standing in for a createdAt the event does
    // not carry. The contract sets createdAt to block.timestamp, so it is the same number.
    const claim = inserted(db, "pending_claim");
    expect(claim[1]).toBe("7");
    expect(claim[8]).toBeInstanceOf(Date);
  });

  it("does not pair a claim with an arrival from a different transaction", async () => {
    // Same hop, two transactions, which a key on the hop alone would wrongly join. Only the
    // transaction can say the two logs describe one delivery.
    const [parked] = parkedDelivery(20n);
    const elsewhere = encodedLog(
      "BridgeIn",
      {
        route: 0,
        recipient: RECIPIENT,
        token: TOKEN,
        amount: 500_000n,
        sourceChain: "stellar-testnet",
        sourceNonce: 42n,
        messageId: MESSAGE,
      },
      { blockNumber: 21n, logIndex: 0, txHash: `0x${"ef".repeat(32)}` },
    );
    const client = new FakeEvmClient({ logs: [parked!, elsewhere], head: 60n });
    const { watcher, db } = harness({ client, confirmations: 3 });

    await watcher.tick(AbortSignal.timeout(5_000));

    const params = inserted(db, "inbound_delivery");
    expect(params[8]).toBe(true);
    expect(params[9]).toBeNull();
  });

  it("quarantines an arrival that precedes its parked claim in the same transaction", async () => {
    const [parked, arrival] = parkedDelivery(20n);
    const misordered = [
      { ...arrival!, logIndex: 0 },
      { ...parked!, logIndex: 1 },
    ];
    const client = new FakeEvmClient({
      logs: misordered,
      head: 60n,
    });
    const { watcher, db } = harness({ client, confirmations: 3 });

    await watcher.tick(AbortSignal.timeout(5_000));

    expect(db.matching("INSERT INTO evm_log_quarantine")).toHaveLength(2);
    expect(db.matching("INSERT INTO inbound_delivery")).toHaveLength(0);
    expect(db.matching("INSERT INTO pending_claim")).toHaveLength(0);
  });

  it("does not pair logs from the same hop when their blocks differ", async () => {
    const [parked] = parkedDelivery(20n);
    const later = { ...parked!, blockNumber: 21n };
    const client = new FakeEvmClient({ logs: [later], head: 60n });
    const { watcher, db } = harness({ client, confirmations: 3 });

    await watcher.tick(AbortSignal.timeout(5_000));

    expect(db.matching("INSERT INTO pending_claim")).toHaveLength(1);
    expect(db.matching("INSERT INTO evm_log_quarantine")).toHaveLength(0);
  });
});

describe("RPC endpoint failover", () => {
  it("routes requests to secondary RPC when primary returns 500 error", async () => {
    const { logger, lines } = capturingLogger();
    const failoverEvents: { failedEndpoint: string; fallbackEndpoint: string }[] = [];
    const primaryUrl = "https://primary.invalid/rpc?token=do-not-log";
    const secondaryUrl = "https://secondary.invalid/rpc?token=also-secret";

    const mockFetch: typeof globalThis.fetch = (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("primary.invalid")) {
        return Promise.resolve(new Response("Internal Server Error", { status: 500 }));
      }
      return Promise.resolve(
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0xaa36a7" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };

    const client = viemClient([primaryUrl, secondaryUrl], {
      fetchFn: mockFetch,
      logger,
      onFailover: (e) =>
        failoverEvents.push({
          failedEndpoint: e.failedEndpoint,
          fallbackEndpoint: e.fallbackEndpoint,
        }),
    });

    const chainId = await client.chainId();
    expect(chainId).toBe(11_155_111);
    expect(failoverEvents).toEqual([
      { failedEndpoint: "https://primary.invalid", fallbackEndpoint: "https://secondary.invalid" },
    ]);
    expect(JSON.stringify(lines)).not.toContain("do-not-log");
    expect(JSON.stringify(lines)).not.toContain("also-secret");
    expect(
      lines.some(
        (l) =>
          l.level === "40" && l.message.includes("RPC endpoint failed, failing over to secondary"),
      ),
    ).toBe(true);
  });

  it("routes requests to secondary RPC when primary encounters network timeout", async () => {
    const { logger, lines } = capturingLogger();
    const failoverEvents: { failedEndpoint: string; fallbackEndpoint: string }[] = [];

    const mockFetch: typeof globalThis.fetch = (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("primary.invalid")) {
        const timeoutError = new Error("The operation was aborted due to timeout");
        timeoutError.name = "TimeoutError";
        return Promise.reject(timeoutError);
      }
      return Promise.resolve(
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x64" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };

    const client = viemClient(["https://primary.invalid/rpc", "https://secondary.invalid/rpc"], {
      fetchFn: mockFetch,
      logger,
      onFailover: (e) =>
        failoverEvents.push({
          failedEndpoint: e.failedEndpoint,
          fallbackEndpoint: e.fallbackEndpoint,
        }),
    });

    const blockNumber = await client.blockNumber();
    expect(blockNumber).toBe(100n);
    expect(failoverEvents).toEqual([
      { failedEndpoint: "https://primary.invalid", fallbackEndpoint: "https://secondary.invalid" },
    ]);
    expect(lines.some((l) => l.level === "40")).toBe(true);
  });

  it("recovers without losing cursor position when primary RPC fails and secondary recovers", async () => {
    let shouldFail = true;
    const inner = new FakeEvmClient({ head: 60n });
    const client: EvmClient = {
      chainId: () => inner.chainId(),
      blockNumber: () => {
        if (shouldFail) {
          throw new Error("network timeout connecting to primary RPC");
        }
        return inner.blockNumber();
      },
      logs: (q) => inner.logs(q),
      blocks: (n) => inner.blocks(n),
      receipt: (hash) => inner.receipt(hash),
    };

    const db = new RecordingDb();
    const stamp = inner.stampFor(20n);
    db.cursorRow = cursorRow(
      20n,
      stamp.hash,
      ANVIL_ROUTER,
      new Date(Number(stamp.timestamp) * 1000),
    );
    const { logger } = capturingLogger();
    const watcher = new EvmWatcher({
      chainKey: CHAIN,
      router: ANVIL_ROUTER,
      chainId: ANVIL_CHAIN_ID,
      startBlock: ANVIL_START_BLOCK,
      confirmations: 3,
      reorgDepth: 5,
      logRange: 2_000,
      client,
      db,
      logger,
    });

    // First tick fails due to primary RPC error
    await expect(watcher.tick(AbortSignal.timeout(5_000))).rejects.toThrow(
      /network timeout connecting to primary RPC/,
    );

    // Cursor writes should be empty - cursor position was not corrupted or lost
    expect(cursorWrites(db)).toEqual([]);

    // Secondary recovers / next tick succeeds
    shouldFail = false;
    await watcher.tick(AbortSignal.timeout(5_000));

    // Cursor now advances properly from cursorRow(20n)
    expect(cursorWrites(db)).toEqual([{ block: 57n, family: "evm", hash: expect.any(String) }]);
  });

  it("commits the canonical hash for an empty range", async () => {
    const head = ANVIL_START_BLOCK + 5n;
    const { watcher, db, client } = harness({
      head,
      confirmations: 0,
      client: new FakeEvmClient({ logs: [], head }),
    });

    await watcher.tick(AbortSignal.timeout(5_000));

    // Empty ranges still need a durable checkpoint: a later reorg can replace blocks that emitted
    // no router logs, so relying on the last event would leave the watcher blind to that history.
    expect(cursorWrites(db)).toEqual([
      { block: head, family: "evm", hash: client.stampFor(head).hash },
    ]);
    const checkpoint = db.matching("INSERT INTO evm_block_checkpoint")[0];
    expect(checkpoint?.params).toEqual([
      CHAIN,
      ANVIL_ROUTER.toLowerCase(),
      1,
      head.toString(),
      client.stampFor(head).hash,
    ]);
    expect(checkpoint?.transaction).not.toBeNull();
    expect(checkpoint?.transaction).toBe(rawCursorWrites(db)[0]?.transaction);
    expect(db.commits).toContain(checkpoint?.transaction);
  });

  it("detects an empty-block reorg after restarting and replaces orphaned checkpoints", async () => {
    const head = ANVIL_START_BLOCK + 5n;
    const client = new FakeEvmClient({ logs: [], head });
    const first = harness({ client, confirmations: 0 });
    await first.watcher.tick(AbortSignal.timeout(5_000));
    await first.watcher.release();
    const original = client.stampFor(head).hash;
    client.reorg(head - 2n, []);
    client.advanceHeadTo(head + 1n);
    const restarted = harness({ client, db: first.db, confirmations: 0 });
    await restarted.watcher.tick(AbortSignal.timeout(5_000));
    expect(client.stampFor(head).hash).not.toBe(original);
    expect(client.logQueries[1]?.fromBlock).toBe(ANVIL_START_BLOCK);
    expect(restarted.watcher.progress?.reorgs).toBe(1);
    expect(restarted.db.matching("block_number >= $4")[0]?.params).toEqual([
      CHAIN,
      ANVIL_ROUTER.toLowerCase(),
      1,
      ANVIL_START_BLOCK.toString(),
    ]);
    expect(cursorWrites(restarted.db).at(-1)).toEqual({
      block: head,
      family: "evm",
      hash: client.stampFor(head).hash,
    });
  });

  it("does not commit an empty range whose canonical end block disappeared", async () => {
    const head = ANVIL_START_BLOCK + 5n;
    const { watcher, db } = harness({
      confirmations: 0,
      client: new FakeEvmClient({ logs: [], head, missing: [head] }),
    });
    await watcher.tick(AbortSignal.timeout(5_000));
    expect(cursorWrites(db)).toEqual([]);
    expect(db.matching("INSERT INTO evm_block_checkpoint")).toEqual([]);
    expect(db.commits).toEqual([]);
  });
});
