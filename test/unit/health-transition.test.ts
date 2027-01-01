import { describe, expect, it } from "vitest";

import { loadConfig } from "../../src/config/config.js";
import type { Database } from "../../src/db/pool.js";
import { buildServer } from "../../src/http/server.js";
import type { ReadinessSource } from "../../src/runtime/readiness.js";
import { recordWorkerHeartbeat } from "../../src/runtime/readiness.js";
import { completeEnv } from "../helpers.js";
import { RecordingDb, capturingLogger } from "../stellar-fakes.js";

const STELLAR_RUN_ID = "3f1c1f2e-6a4b-4c5d-8e9f-0a1b2c3d4e5f";
const EVM_RUN_ID = "7a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d";

interface ReadinessBody {
  readonly status: string;
  readonly checks: readonly {
    readonly name: string;
    readonly state: string;
    readonly detail: string;
  }[];
  readonly runCorrelation: readonly {
    readonly workerName: string;
    readonly runId: string | null;
    readonly partial: boolean;
  }[];
}

interface Watcher {
  readonly name: "stellar-watcher";
  state: "ready" | "degraded";
  detail: string;
}

function check(body: ReadinessBody, name: string): { state: string; detail: string } {
  const found = body.checks.find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`readiness check ${name} was not reported`);
  return found;
}

function correlationByWorker(
  body: ReadinessBody,
): Record<string, { runId: string | null; partial: boolean }> {
  const result: Record<string, { runId: string | null; partial: boolean }> = {};
  for (const entry of body.runCorrelation) {
    result[entry.workerName] = { runId: entry.runId, partial: entry.partial };
  }
  return result;
}

describe("degraded to ready readiness transition (#381)", () => {
  const config = loadConfig({
    env: completeEnv({ RAILS_ENABLED: "false", KEEPER_ENABLED: "false" }),
  });
  const { logger } = capturingLogger();

  it("reports the watcher reason and keeps worker correlation through the transition", async () => {
    const db = new RecordingDb();
    // The route expects a heartbeat for every configured indexer chain. Without both the
    // response would carry a separate degraded indexer-heartbeat check and hide the watcher.
    await recordWorkerHeartbeat(db, {
      workerName: "stellar-testnet",
      workerKind: "chain",
      chainKey: "stellar-testnet",
      state: "ready",
      detail: "caught up",
      completed: true,
      consecutiveFailures: 0,
      lastError: null,
      runId: STELLAR_RUN_ID,
      metadata: { caughtUp: true },
    });
    await recordWorkerHeartbeat(db, {
      workerName: "sepolia",
      workerKind: "chain",
      chainKey: "sepolia",
      state: "ready",
      detail: "caught up",
      completed: true,
      consecutiveFailures: 0,
      lastError: null,
      runId: EVM_RUN_ID,
      metadata: { caughtUp: true },
    });

    const watcher: Watcher = {
      name: "stellar-watcher",
      state: "ready",
      detail: "watching ledger 100",
    };
    const dependency: ReadinessSource = {
      name: watcher.name,
      readiness: () => ({ name: watcher.name, state: watcher.state, detail: watcher.detail }),
    };

    const app = buildServer({
      config,
      logger,
      db: db as unknown as Database,
      readiness: [dependency],
    });

    try {
      const ready = await app.inject({ method: "GET", url: "/ready" });
      expect(ready.statusCode).toBe(200);
      const readyBody = ready.json<ReadinessBody>();
      expect(readyBody.status).toBe("ready");
      expect(check(readyBody, "stellar-watcher")).toMatchObject({
        state: "ready",
        detail: "watching ledger 100",
      });
      expect(correlationByWorker(readyBody)).toEqual({
        "stellar-testnet": { runId: STELLAR_RUN_ID, partial: false },
        sepolia: { runId: EVM_RUN_ID, partial: false },
      });

      // A degraded dependency still answers: 503 is reserved for down, where the replica
      // must leave rotation rather than be restarted.
      watcher.state = "degraded";
      watcher.detail = "stalled at ledger 100: no progress for 60s";
      const degraded = await app.inject({ method: "GET", url: "/ready" });
      expect(degraded.statusCode).toBe(200);
      const degradedBody = degraded.json<ReadinessBody>();
      expect(degradedBody.status).toBe("degraded");
      expect(check(degradedBody, "stellar-watcher")).toMatchObject({
        state: "degraded",
        detail: "stalled at ledger 100: no progress for 60s",
      });
      expect(correlationByWorker(degradedBody)).toEqual(correlationByWorker(readyBody));

      watcher.state = "ready";
      watcher.detail = "watching ledger 100";
      const recovered = await app.inject({ method: "GET", url: "/ready" });
      expect(recovered.statusCode).toBe(200);
      const recoveredBody = recovered.json<ReadinessBody>();
      expect(recoveredBody.status).toBe(readyBody.status);
      expect(check(recoveredBody, "stellar-watcher")).toEqual(check(readyBody, "stellar-watcher"));
      expect(recovered.body).not.toContain("stalled at ledger");
      expect(correlationByWorker(recoveredBody)).toEqual(correlationByWorker(readyBody));
    } finally {
      await app.close();
    }
  });
});
