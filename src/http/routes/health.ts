/**
 * `/health` and `/ready`, which answer different questions, and say which one they answered.
 *
 * `/health` is liveness. It touches nothing outside the process and returns 200 as long as the
 * event loop is still handling requests. Giving it a database check would mean a thirty second
 * database blip restarts every replica, and restarting a process does not fix somebody else's
 * database.
 *
 * `/ready` is readiness. It checks Postgres and asks every watcher how it is getting on, and
 * returns 503 when the answer is that this process cannot do its job. A load balancer takes a
 * replica out of rotation on a 503 and puts it back when it recovers, with no restart.
 *
 * Both bodies carry a `meaning` string, because the one thing more annoying than a probe that
 * lies is two probes whose difference is documented somewhere else.
 */
import type { FastifyInstance } from "fastify";

import type { ServerDeps } from "../server.js";
import { API_READ_TABLES } from "../../db/policy.js";
import type { ReadinessReport, WorkerHeartbeatRecord } from "../../runtime/readiness.js";
import { readWorkerRuns } from "../../runtime/worker-runs.js";
import {
  checkRedisHealth,
  evaluateReadiness,
  evaluateHeartbeatFreshness,
  readWorkerHeartbeats,
  worstOf,
} from "../../runtime/readiness.js";
import { sanitizeDiagnosticText } from "../../logging/logger.js";

const LIVENESS_MEANING =
  "This process is running and answering. It says nothing about Postgres or the chains. Use /ready for that.";

/** A passing liveness check is not proof of indexer progress. */
export const HEALTH_PROBE_DASHBOARD_NOTE =
  "A passing liveness check is not proof of indexer progress; use /ready and /v1/metrics for that.";

const API_READINESS_MEANING =
  "This API can serve reads: its database and configured Redis answer. Background workers are not started or assessed by this process.";

const READINESS_MEANING =
  "This process can do its job: Postgres and Redis answer and every watcher is current. A 503 here means take this replica out of rotation, not restart it.";

const inFlightDatabaseChecks = new WeakMap<object, Promise<ReadinessReport>>();

export function registerHealthRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get("/health", (_request, reply) =>
    reply.header("Cache-Control", "no-store").send({
      status: "ok",
      meaning: LIVENESS_MEANING,
      service: "hyperion-backend",
      network: deps.config.network,
      deploymentEnvironment: deps.config.deploymentEnvironment,
      databaseEnvironment: deps.config.databaseEnvironment,
      databaseRole: deps.config.databaseRole,
      uptimeSeconds: Math.floor(process.uptime()),
      configDigest: deps.config.configDigest,
      configProvenance: deps.config.configProvenance,
    }),
  );

  app.get("/ready", async (_request, reply) => {
    const apiOnly = deps.config.deploymentMode === "api-only";
    const dbCheck = await checkDatabaseOnce(deps);
    const checks: ReadinessReport[] = [dbCheck, await checkRedis(deps)];

    for (const source of apiOnly ? [] : deps.readiness) {
      try {
        const report = await source.readiness();
        if (report.name === "redis" && deps.redis !== undefined) continue;
        checks.push(report);
      } catch (error) {
        // A readiness check that throws is itself a failure, and swallowing it would report
        // ready for a component nobody can hear from.
        checks.push({
          name: source.name ?? "unknown",
          state: "down",
          detail: `readiness check threw: ${messageOf(error)}`,
        });
      }
    }

    let heartbeats: WorkerHeartbeatRecord[] = [];
    if (!apiOnly && dbCheck.state !== "down") {
      try {
        heartbeats = await readWorkerHeartbeats(deps.db);
        const now = new Date();
        if (deps.config.indexer.enabled) {
          const expectedChains = [
            ...(deps.config.indexer.stellar ? [deps.config.indexer.stellar.chain] : []),
            ...deps.config.indexer.evm.map((chain) => chain.chain),
          ];
          const missing = expectedChains.filter(
            (chain) => !heartbeats.some((hb) => hb.workerKind === "chain" && hb.chainKey === chain),
          );
          if (missing.length > 0 || heartbeats.every((hb) => hb.workerKind !== "chain")) {
            checks.push({
              name: "indexer-heartbeat",
              state: "degraded",
              detail: `enabled indexer has no persisted chain-worker heartbeat${missing.length ? ` for ${missing.join(", ")}` : ""}`,
            });
          }
        }
        for (const hb of heartbeats) {
          const { report } = evaluateHeartbeatFreshness(hb, now);
          const existing = checks.findIndex((check) => check.name === hb.workerName);
          const current = checks[existing];
          if (existing < 0) checks.push(report);
          else if (current !== undefined && worstOf([current, report]) === report.state) {
            checks[existing] = report;
          }
        }
      } catch (error) {
        // Minimal unit-test mocks or unmigrated DBs may not have indexer_worker_heartbeat.
        if (deps.config.indexer.enabled || !isMissingHeartbeatTable(error)) {
          checks.push({
            name: "indexer-heartbeat",
            state: "degraded",
            detail: `failed to read worker heartbeats: ${messageOf(error)}`,
          });
        }
      }
    }

    const runCorrelation = heartbeats.map((hb: WorkerHeartbeatRecord) => {
      const partial = hb.metadata.caughtUp !== true;
      return {
        workerName: hb.workerName,
        runId: hb.runId ?? null,
        partial,
      };
    });

    const evaluated = evaluateReadiness(checks, deps.config.readinessPolicy);
    // Degraded still serves. One stalled chain watcher is a reason to alert, not a reason to stop
    // answering questions about the three chains that are fine.
    const status = evaluated.state === "down" ? 503 : 200;
    return reply
      .header("Cache-Control", "no-store")
      .code(status)
      .send({
        status: evaluated.state,
        meaning: apiOnly ? API_READINESS_MEANING : READINESS_MEANING,
        network: deps.config.network,
        deploymentMode: deps.config.deploymentMode,
        policy: deps.config.readinessPolicy,
        indexer: !apiOnly && deps.config.indexer.enabled ? "enabled" : "disabled",
        checks: evaluated.checks,
        ...(apiOnly
          ? {}
          : {
              runCorrelation,
              workerRuns: dbCheck.state === "down" ? [] : await readWorkerRuns(deps.db),
            }),
      });
  });
}

function checkDatabaseOnce(deps: ServerDeps): Promise<ReadinessReport> {
  const existing = inFlightDatabaseChecks.get(deps.db);
  if (existing !== undefined) {
    return existing;
  }

  const check = checkDatabase(deps);
  inFlightDatabaseChecks.set(deps.db, check);
  const clear = () => {
    if (inFlightDatabaseChecks.get(deps.db) === check) {
      inFlightDatabaseChecks.delete(deps.db);
    }
  };
  void check.then(clear, clear);
  return check;
}

async function checkDatabase(deps: ServerDeps): Promise<ReadinessReport> {
  try {
    if (deps.config.databaseRole === "read-only") {
      const { rows } = await deps.db.query(
        `SELECT name
           FROM unnest($1::text[]) AS required(name)
          WHERE to_regclass('public.' || name) IS NULL
             OR NOT coalesce(
               has_table_privilege(
                 current_user,
                 to_regclass('public.' || name),
                 'SELECT'
               ),
               false
             )
          ORDER BY name
          LIMIT 1`,
        [API_READ_TABLES],
        { workload: "health" },
      );
      const missing = rows[0]?.name;
      if (typeof missing === "string") {
        return {
          name: "postgres",
          state: "down",
          detail: `required read capability unavailable for public.${missing}`,
        };
      }
    } else {
      await deps.db.ping();
    }
    return { name: "postgres", state: "ready", detail: "answering" };
  } catch (error) {
    // The message is from pg and can name a host and a database but never a password, because
    // the pool was built from a connection string pg does not echo back.
    return { name: "postgres", state: "down", detail: `not answering: ${messageOf(error)}` };
  }
}

async function checkRedis(deps: ServerDeps): Promise<ReadinessReport> {
  if (deps.redis !== undefined) {
    return checkRedisHealth(deps.redis, { workers: deps.bullmqWorkers });
  }
  return deps.config.keeper.enabled
    ? { name: "redis", state: "down", detail: "redis client not configured or unreachable" }
    : { name: "redis", state: "ready", detail: "not required: keeper is disabled" };
}

function messageOf(error: unknown): string {
  return sanitizeDiagnosticText(error instanceof Error ? error.message : String(error));
}

function isMissingHeartbeatTable(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    return (error as { code?: unknown }).code === "42P01";
  }
  return false;
}
