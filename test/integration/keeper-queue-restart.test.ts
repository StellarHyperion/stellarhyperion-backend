import { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadConfig } from "../../src/config/config.js";
import type { Database } from "../../src/db/pool.js";
import { buildServer } from "../../src/http/server.js";
import { createKeeperRedis, KEEPER_QUEUE_NAME, startKeeperQueue } from "../../src/keeper/queue.js";
import { completeEnv } from "../helpers.js";
import { RecordingDb, capturingLogger } from "../stellar-fakes.js";

const redisUrl = process.env.TEST_REDIS_URL;
const describeRedis = redisUrl === undefined || redisUrl === "" ? describe.skip : describe;

describeRedis("keeper queue lifecycle on Redis", () => {
  let cleanRedis: ReturnType<typeof createKeeperRedis>;
  let cleanQueue: Queue;

  beforeAll(async () => {
    cleanRedis = createKeeperRedis(redisUrl ?? "");
    await cleanRedis.connect();
    cleanQueue = new Queue(KEEPER_QUEUE_NAME, { connection: cleanRedis });
    await cleanQueue.obliterate({ force: true });
  });

  afterAll(async () => {
    await cleanQueue.close();
    cleanRedis.disconnect();
  });

  it("keeps one delayed job eligible across worker downtime without duplicate execution", async () => {
    const config = loadConfig({
      env: completeEnv({
        KEEPER_ENABLED: "true",
        KEEPER_STELLAR_SECRET: undefined,
        KEEPER_POLL_INTERVAL_MS: "60000",
      }),
    });
    const db = new RecordingDb();
    const { logger } = capturingLogger();
    const first = await startKeeperQueue({ config, db, logger }, redisUrl ?? "");
    let delayedId: string | undefined;
    try {
      await expect
        .poll(async () => {
          const delayed = await first.queue.getDelayed();
          delayedId = delayed.find((job) => job.name === "ttl-bump")?.id;
          return delayedId;
        })
        .toBeDefined();
    } finally {
      await first.close();
    }

    const restartedDb = new RecordingDb();
    const restartedLogger = capturingLogger().logger;
    const second = await startKeeperQueue({ config, db: restartedDb, logger: restartedLogger }, redisUrl ?? "");
    try {
      const schedulers = await second.queue.getJobSchedulers();
      expect(schedulers.map((scheduler) => scheduler.key)).toEqual(
        expect.arrayContaining(["repeat:ttl-bump", "repeat:claim-settlement"]),
      );

      const pending = await second.queue.getJob(delayedId ?? "");
      if (pending === undefined) throw new Error("delayed keeper job missing after restart");
      await pending.promote();
      await second.worker.waitUntilReady();
      await expect
        .poll(async () => (await second.queue.getJob(pending.id ?? ""))?.getState())
        .toBe("completed");

      const completed = await second.queue.getCompleted();
      expect(completed.filter((job) => job.id === pending.id)).toHaveLength(1);
      expect(
        restartedDb.keeperSubmissions.filter((submission) => submission.jobName === "ttl-bump"),
      ).toHaveLength(1);
      expect(await second.queue.getFailedCount()).toBe(0);
    } finally {
      await second.close();
      await cleanQueue.obliterate({ force: true });
    }
  });

  it("leaves an existing delayed keeper job untouched during API-only liveness and reads", async () => {
    const producerRedis = createKeeperRedis(redisUrl ?? "");
    await producerRedis.connect();
    const producer = new Queue(KEEPER_QUEUE_NAME, { connection: producerRedis });
    let delayedId: string | undefined;
    try {
      const job = await producer.add(
        "claim-settlement",
        { limit: 1 },
        { delay: 60_000, attempts: 1, jobId: "api-only-delayed" },
      );
      delayedId = job.id;
      expect(delayedId).toBeDefined();
    } finally {
      await producer.close();
      producerRedis.disconnect();
    }

    const config = loadConfig({
      env: completeEnv({
        DEPLOYMENT_MODE: "api-only",
        INDEXER_ENABLED: "false",
        RAILS_ENABLED: "false",
        KEEPER_ENABLED: "false",
      }),
    });
    const db = new RecordingDb();
    const apiRedis = createKeeperRedis(redisUrl ?? "");
    await apiRedis.connect();
    const { logger } = capturingLogger();
    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      redis: apiRedis,
      readiness: [],
    });
    try {
      expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/ready" })).statusCode).toBe(200);
      const transfers = await app.inject({ method: "GET", url: "/v1/transfers" });
      expect(transfers.statusCode).toBe(200);
      expect(transfers.json()).toMatchObject({ transfers: [], count: 0 });

      const readerRedis = createKeeperRedis(redisUrl ?? "");
      await readerRedis.connect();
      const reader = new Queue(KEEPER_QUEUE_NAME, { connection: readerRedis });
      try {
        const delayed = await reader.getDelayed();
        expect(delayed.map((job) => job.id)).toContain(delayedId);
        expect(await reader.getJob(delayedId ?? "")).toBeDefined();
      } finally {
        await reader.close();
        readerRedis.disconnect();
      }
      expect(db.keeperSubmissions).toHaveLength(0);
    } finally {
      await app.close();
      apiRedis.disconnect();
      await cleanQueue.obliterate({ force: true });
    }
  });
});
