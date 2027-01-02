import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Database, type Transactional } from "../../src/db/pool.js";
import { EvmBackfillManager } from "../../src/chains/evm/backfill.js";
import { decodeRouterLog } from "../../src/chains/evm/logs.js";
import { EvmWatcher } from "../../src/chains/evm/watcher.js";
import type { EvmWatchConfig } from "../../src/config/config.js";
import {
  ANVIL_CHAIN_ID,
  ANVIL_HISTORY,
  ANVIL_ROUTER,
  ANVIL_START_BLOCK,
  ANVIL_HEAD,
  FakeEvmClient,
  evmLog,
} from "../evm-fakes.js";
import { capturingLogger } from "../stellar-fakes.js";
import { buildServer } from "../../src/http/server.js";
import { readHistoricalCoverage } from "../../src/http/historical-coverage.js";
import { loadConfig } from "../../src/config/config.js";
import { completeEnv } from "../helpers.js";

const connection = process.env.TEST_DATABASE_URL;
const suite = connection ? describe : describe.skip;
suite("durable bounded EVM historical jobs", () => {
  let db: Database;
  const secondRevisionRouter: `0x${string}` =
    "0x0000000000000000000000000000000000000042";
  const secondRevisionHash: `0x${string}` = `0x${"42".repeat(32)}`;
  const config: EvmWatchConfig = {
    chain: "arc-testnet",
    chainId: ANVIL_CHAIN_ID,
    rpcUrl: "https://provider.invalid",
    rpcUrls: ["https://provider.invalid"],
    routerAddress: ANVIL_ROUTER,
    startBlock: ANVIL_START_BLOCK,
    confirmations: 0,
    reorgDepth: 5,
    logRange: 2000,
    pollIntervalMs: 1000,
    deploymentRevision: 1,
  };
  const secondRevisionConfig: EvmWatchConfig = {
    ...config,
    chain: "arc-testnet-revision-2",
    routerAddress: secondRevisionRouter,
    deploymentRevision: 2,
  };
  const logger = capturingLogger().logger;
  const manager = (client = new FakeEvmClient({ head: 1000n }), options = config) =>
    new EvmBackfillManager([options], db, logger, () => client);
  const clean = async () => {
    for (const chain of [config.chain, secondRevisionConfig.chain]) {
      await db.query("DELETE FROM evm_backfill_job WHERE chain_key = $1", [chain]);
      await db.query("DELETE FROM evm_applied_event WHERE chain_key = $1", [chain]);
      await db.query("DELETE FROM outbound_transfer WHERE origin_chain = $1", [chain]);
      await db.query("DELETE FROM route_health WHERE origin_chain = $1", [chain]);
      await db.query("DELETE FROM admin_action WHERE chain = $1", [chain]);
      await db.query("DELETE FROM pending_claim WHERE chain = $1", [chain]);
      await db.query("DELETE FROM inbound_delivery WHERE destination_chain = $1", [chain]);
      await db.query("DELETE FROM indexer_cursor WHERE chain_key = $1", [chain]);
      await db.query("DELETE FROM evm_block_checkpoint WHERE chain_key = $1", [chain]);
      await db.query("DELETE FROM evm_scan_provenance WHERE chain_key = $1", [chain]);
      await db.query("DELETE FROM evm_deployment_revision WHERE chain_key = $1", [chain]);
      await db.query("DELETE FROM indexer_lease WHERE chain_key = $1", [chain]);
    }
  };
  beforeAll(() => {
    db = Database.open(connection ?? "");
  });
  beforeEach(clean);
  afterAll(async () => {
    await clean();
    await db.close();
  });
  it("persists a cancelled boundary across manager recreation", async () => {
    const first = manager();
    const job = await first.start("operator", config.chain, ANVIL_START_BLOCK, ANVIL_HEAD);
    await first.cancel(job.id, "operator");
    const restored = await manager().get(job.id);
    expect(restored).toMatchObject({ state: "cancelled", next: ANVIL_START_BLOCK.toString() });
  });
  it("rolls back an interrupted page and resumes from the last committed boundary", async () => {
    const pageConfig = { ...config, logRange: 2 };
    const client = new FakeEvmClient({ head: 1000n, logs: [] });
    const original = client.logs.bind(client);
    client.logs = async (query) => {
      if (query.fromBlock > ANVIL_START_BLOCK)
        throw new Error("provider credential details must remain private");
      return original(query);
    };
    const first = manager(client, pageConfig);
    const job = await first.start(
      "operator",
      config.chain,
      ANVIL_START_BLOCK,
      ANVIL_START_BLOCK + 3n,
    );
    const failed = await first.run(job.id, "operator", new AbortController().signal);
    expect(failed).toMatchObject({ state: "failed", next: (ANVIL_START_BLOCK + 2n).toString() });
    expect(failed.error).not.toContain("credential");
    const restarted = manager(new FakeEvmClient({ head: 1000n, logs: [] }), pageConfig);
    expect(await restarted.resume(job.id, "operator", new AbortController().signal)).toMatchObject({
      state: "completed",
      next: (ANVIL_START_BLOCK + 4n).toString(),
    });
  });
  it("cancels before the next page and resumes at its uncompleted block", async () => {
    const pageConfig = { ...config, logRange: 10 };
    const client = new FakeEvmClient({ head: ANVIL_HEAD });
    const original = client.logs.bind(client);
    const controller = new AbortController();
    client.logs = async (query) => {
      const logs = await original(query);
      if (query.fromBlock === 20n) controller.abort();
      return logs;
    };
    const first = manager(client, pageConfig);
    const job = await first.start("operator", config.chain, 10n, 20n);

    const cancelled = await first.run(job.id, "operator", controller.signal);

    expect(cancelled).toMatchObject({
      state: "cancelled",
      next: "20",
    });
    expect(BigInt(cancelled.written)).toBeGreaterThan(0n);
    expect(client.logQueries.map(({ fromBlock, toBlock }) => [fromBlock, toBlock])).toEqual([
      [10n, 19n],
      [20n, 20n],
    ]);

    const restartedClient = new FakeEvmClient({ head: ANVIL_HEAD });
    const restarted = manager(restartedClient, pageConfig);
    const resumed = await restarted.resume(job.id, "operator", new AbortController().signal);

    expect(resumed).toMatchObject({ state: "completed", next: "21" });
    expect(restartedClient.logQueries.map(({ fromBlock, toBlock }) => [fromBlock, toBlock])).toEqual([
      [20n, 20n],
    ]);
  });
  it("advances coverage for an empty router window without claiming another deployment", async () => {
    const busyBlock = ANVIL_START_BLOCK + 1n;
    const unrelated = [0, 1].map((logIndex) =>
      evmLog({
        address: secondRevisionRouter,
        blockNumber: busyBlock,
        logIndex,
        transactionHash: `0x${String(logIndex + 1).repeat(64)}`,
        topics: [`0x${"ab".repeat(32)}`],
      }),
    );
    const client = new FakeEvmClient({ head: busyBlock, logs: unrelated });
    const otherJob = "other-router-window";
    await db.query(
      `INSERT INTO evm_backfill_job(id, owner, chain_key, contract, from_block, to_block, next_block, state)
       VALUES($1,'operator',$2,$3,$4,$4,$4,'queued')`,
      [otherJob, config.chain, secondRevisionRouter, busyBlock.toString()],
    );
    const worker = manager(client);
    const job = await worker.start("operator", config.chain, busyBlock, busyBlock);
    expect(await worker.run(job.id, "operator", new AbortController().signal)).toMatchObject({
      state: "completed",
      next: (busyBlock + 1n).toString(),
      written: "0",
      ignored: "0",
    });
    const live = new EvmWatcher({
      chainKey: config.chain,
      router: ANVIL_ROUTER,
      chainId: config.chainId,
      startBlock: busyBlock,
      confirmations: 0,
      reorgDepth: config.reorgDepth,
      logRange: config.logRange,
      client,
      db,
      logger,
    });
    await live.tick(new AbortController().signal);
    expect(client.logQueries.length).toBeGreaterThan(0);
    for (const query of client.logQueries) {
      expect(query.address.toLowerCase()).toBe(ANVIL_ROUTER.toLowerCase());
      expect([query.fromBlock, query.toBlock]).toEqual([busyBlock, busyBlock]);
    }
    const provenance = await db.query(
      `SELECT contract, from_block, to_block, logs_written, logs_ignored
       FROM evm_scan_provenance WHERE chain_key = $1`,
      [config.chain],
    );
    expect(provenance.rows).toEqual([{
      contract: ANVIL_ROUTER.toLowerCase(),
      from_block: busyBlock.toString(),
      to_block: busyBlock.toString(),
      logs_written: 0,
      logs_ignored: 0,
    }]);
    const cursors = await db.query(
      "SELECT contract, last_processed FROM indexer_cursor WHERE chain_key = $1",
      [config.chain],
    );
    expect(cursors.rows).toEqual([{ contract: ANVIL_ROUTER, last_processed: busyBlock.toString() }]);
    const other = await db.query(
      "SELECT contract, next_block, state FROM evm_backfill_job WHERE id = $1",
      [otherJob],
    );
    expect(other.rows).toEqual([
      { contract: secondRevisionRouter, next_block: busyBlock.toString(), state: "queued" },
    ]);
    const events = await db.query("SELECT 1 FROM evm_applied_event WHERE chain_key = $1", [config.chain]);
    expect(events.rows).toEqual([]);
    const coverage = async (contract?: string) => {
      const snapshot = await readHistoricalCoverage(db, contract === undefined ? [] : [
        { chain: config.chain, family: "evm", contract },
      ]);
      return snapshot.historicalCoverage.sources.find(source => source.chain === config.chain);
    };
    expect(await coverage(ANVIL_ROUTER.toLowerCase())).toMatchObject({ unresolved: 0, unknown: false });
    expect(await coverage(secondRevisionRouter)).toMatchObject({
      unresolved: 1,
      oldestMissingStart: busyBlock.toString(),
      unknown: true,
    });
    expect(await coverage()).toMatchObject({ unresolved: 1 });
  });
  it("accounts for same-block events and cursors independently across router revisions", async () => {
    const firstRevisionLog = ANVIL_HISTORY.find(
      (log) => decodeRouterLog(log)?.name === "BridgeOut",
    );
    if (firstRevisionLog === undefined) throw new Error("missing captured BridgeOut log");
    const secondRevisionLog = {
      ...firstRevisionLog,
      address: secondRevisionRouter,
      transactionHash: secondRevisionHash,
    };
    const block = firstRevisionLog.blockNumber;
    const client = new FakeEvmClient({
      head: block,
      logs: [firstRevisionLog, secondRevisionLog],
    });
    const firstManager = manager(client);
    const secondManager = manager(client, secondRevisionConfig);
    const firstJob = await firstManager.start("operator", config.chain, block, block);
    const secondJob = await secondManager.start(
      "operator",
      secondRevisionConfig.chain,
      block,
      block,
    );

    const firstResult = await firstManager.run(
      firstJob.id,
      "operator",
      new AbortController().signal,
    );
    expect(firstResult).toMatchObject({
      written: "1",
      ignored: "0",
      next: (block + 1n).toString(),
    });
    expect(
      await secondManager.run(secondJob.id, "operator", new AbortController().signal),
    ).toMatchObject({
      written: "1",
      ignored: "0",
      next: (block + 1n).toString(),
    });

    const makeWatcher = (options: EvmWatchConfig) =>
      new EvmWatcher({
        chainKey: options.chain,
        router: options.routerAddress,
        chainId: options.chainId,
        startBlock: options.startBlock,
        confirmations: 0,
        reorgDepth: options.reorgDepth,
        logRange: options.logRange,
        ...(options.deploymentRevision === undefined
          ? {}
          : { deploymentRevision: options.deploymentRevision }),
        client,
        db,
        logger,
      });
    await makeWatcher(config).tick(new AbortController().signal);
    await makeWatcher(secondRevisionConfig).tick(new AbortController().signal);
    const { rows } = await db.query(
      `SELECT chain_key, deployment_revision, last_processed FROM indexer_cursor
       WHERE chain_key = ANY($1::text[]) ORDER BY chain_key`,
      [[config.chain, secondRevisionConfig.chain]],
    );
    expect(rows).toEqual([
      { chain_key: config.chain, deployment_revision: 1, last_processed: block.toString() },
      {
        chain_key: secondRevisionConfig.chain,
        deployment_revision: 2,
        last_processed: block.toString(),
      },
    ]);
  });
  it("refuses unconfirmed history without advancing its progress", async () => {
    const worker = manager(new FakeEvmClient({ head: ANVIL_START_BLOCK + 5n, logs: [] }), {
      ...config,
      confirmations: 3,
    });
    const job = await worker.start(
      "operator",
      config.chain,
      ANVIL_START_BLOCK,
      ANVIL_START_BLOCK + 4n,
    );
    expect(await worker.run(job.id, "operator", new AbortController().signal)).toMatchObject({
      state: "failed",
      next: ANVIL_START_BLOCK.toString(),
    });
  });
  it("shares exactly-once materialization with live ingestion and preserves the live cursor", async () => {
    const client = new FakeEvmClient({ head: ANVIL_HEAD });
    const live = new EvmWatcher({
      chainKey: config.chain,
      router: config.routerAddress,
      chainId: config.chainId,
      startBlock: config.startBlock,
      confirmations: 0,
      reorgDepth: 5,
      logRange: 2000,
      client,
      db,
      logger,
    });
    await live.tick(new AbortController().signal);
    const cursor = await db.query(
      "SELECT last_processed FROM indexer_cursor WHERE chain_key = $1",
      [config.chain],
    );
    const before = await db.query(
      "SELECT count(*)::integer AS count FROM route_health WHERE origin_chain = $1",
      [config.chain],
    );
    const worker = manager(client);
    const job = await worker.start("operator", config.chain, ANVIL_START_BLOCK, ANVIL_HEAD);
    expect((await worker.run(job.id, "operator", new AbortController().signal)).state).toBe(
      "completed",
    );
    expect(
      await db.query("SELECT last_processed FROM indexer_cursor WHERE chain_key = $1", [
        config.chain,
      ]),
    ).toEqual(cursor);
    expect(
      await db.query(
        "SELECT count(*)::integer AS count FROM route_health WHERE origin_chain = $1",
        [config.chain],
      ),
    ).toEqual(before);
  });
  it("rolls back event writes when saving the page boundary fails", async () => {
    const failingDb: Transactional = {
      query: db.query.bind(db),
      transaction: (work) =>
        db.transaction((tx) =>
          work({
            query: async (query, params) => {
              if (query.startsWith("UPDATE evm_backfill_job SET next_block"))
                throw new Error("interrupted boundary write");
              return tx.query(query, params);
            },
          }),
        ),
    };
    const worker = new EvmBackfillManager(
      [config],
      failingDb,
      logger,
      () => new FakeEvmClient({ head: ANVIL_HEAD }),
    );
    const job = await worker.start("operator", config.chain, ANVIL_START_BLOCK, ANVIL_HEAD);
    expect(await worker.run(job.id, "operator", new AbortController().signal)).toMatchObject({
      state: "failed",
      next: ANVIL_START_BLOCK.toString(),
    });
    const { rows } = await db.query(
      "SELECT count(*)::integer AS count FROM evm_applied_event WHERE chain_key = $1",
      [config.chain],
    );
    expect(rows[0]?.count).toBe(0);
    expect(
      (
        await manager(new FakeEvmClient({ head: ANVIL_HEAD })).resume(
          job.id,
          "operator",
          new AbortController().signal,
        )
      ).state,
    ).toBe("completed");
  });
  it("does not let a second replica alter a range another worker owns", async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client = new FakeEvmClient({ head: 1000n, logs: [] });
    const original = client.logs.bind(client);
    client.logs = async (query) => {
      entered();
      await gate;
      return original(query);
    };
    const first = manager(client);
    const job = await first.start("operator", config.chain, ANVIL_START_BLOCK, ANVIL_START_BLOCK);
    const active = first.run(job.id, "operator", new AbortController().signal);
    await started;
    try {
      await expect(manager().run(job.id, "operator", new AbortController().signal)).rejects.toThrow(
        "another worker",
      );
      expect((await manager().get(job.id))?.state).toBe("queued");
    } finally {
      release();
    }
    expect((await active).state).toBe("completed");
  });
  it("exposes no public start or cancellation endpoint", async () => {
    const app = buildServer({
      config: loadConfig({ env: completeEnv({ KEEPER_ENABLED: "false" }) }),
      logger,
      db,
      readiness: [],
      redis: { ping: () => Promise.resolve("PONG") },
    });
    try {
      expect(
        (await app.inject({ method: "POST", url: "/v1/evm/backfills", payload: {} })).statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: "POST", url: "/v1/evm/backfills/id/cancel", payload: {} }))
          .statusCode,
      ).toBe(404);
      expect((await app.inject("/v1/evm/backfills")).headers["cache-control"]).toBe("no-store");
    } finally {
      await app.close();
    }
  });
});
