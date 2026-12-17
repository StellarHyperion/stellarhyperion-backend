/**
 * Route health REST API endpoint.
 *
 * Exposes the latest sampled health across routes, including available flow capacity
 * and blocker states (such as paused or flow limit exceeded).
 */
import { describeBlocker, type QuoteBlocker } from "@hyperion/protocol";
import type { FastifyInstance, FastifyReply } from "fastify";

import type { Database } from "../../db/pool.js";
import { integer, text, textOrNull } from "../../db/rows.js";
import { negotiateSchemaVersion, withSchemaMetadata } from "../schema-version.js";
import { LIST_CACHE_CONTROL } from "../etag.js";
import type { ServerDeps } from "../server.js";
import { requestQuery } from "../request-budget.js";

export interface RouteHealthSampleAgePolicy {
  readonly maxSampleAgeMs: number;
}

export const ROUTE_HEALTH_SAMPLE_AGE_POLICY: RouteHealthSampleAgePolicy = {
  maxSampleAgeMs: 120_000,
};

export interface FormattedRouteHealth {
  readonly originChain: string;
  readonly destinationChain: string;
  readonly route: number;
  readonly token: string;
  readonly available: boolean;
  readonly blocker: {
    readonly code: number;
    readonly label: string;
    readonly detail: string;
  };
  readonly flowAvailable: string | null;
  readonly observedAt: string;
  readonly sampleAgeMs: number | null;
  readonly stale: boolean;
}

export function registerRouteHealthRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const db: Database = deps.db;

  app.get("/v1/routes/health", async (request, reply: FastifyReply) => {
    const version = negotiateSchemaVersion(request, reply);
    if (version === null) return;

    // Return latest sample per (origin_chain, destination_chain, route, token)
    const { rows } = await requestQuery(
      request,
      db,
      `SELECT DISTINCT ON (origin_chain, destination_chain, route, token)
              origin_chain,
              destination_chain,
              route,
              token,
              available,
              blocker,
              flow_available,
              sampled_at AS observed_at
         FROM route_health
        ORDER BY origin_chain, destination_chain, route, token, id DESC`,
    );

    const nowMs = Date.now();
    const routes: FormattedRouteHealth[] = rows.map((row) => {
      const blockerCode = integer(row, "blocker") as QuoteBlocker;
      const blockerInfo = describeBlocker(blockerCode);
      const observedAtDate = new Date(row.observed_at as string | number | Date);
      const observedAtMs = observedAtDate.getTime();
      const sampleAgeMs = Number.isFinite(observedAtMs) ? Math.max(0, nowMs - observedAtMs) : null;
      const stale =
        sampleAgeMs === null || sampleAgeMs > ROUTE_HEALTH_SAMPLE_AGE_POLICY.maxSampleAgeMs;

      return {
        originChain: text(row, "origin_chain"),
        destinationChain: text(row, "destination_chain"),
        route: integer(row, "route"),
        token: text(row, "token"),
        available: row.available === true,
        blocker: {
          code: blockerCode,
          label: blockerInfo.label,
          detail: blockerInfo.detail,
        },
        flowAvailable: textOrNull(row, "flow_available"),
        observedAt: observedAtDate.toISOString(),
        sampleAgeMs,
        stale,
      };
    });

    reply.header("Cache-Control", LIST_CACHE_CONTROL);
    return reply.send(
      withSchemaMetadata(
        {
          routes,
          count: routes.length,
          sampleAgePolicy: ROUTE_HEALTH_SAMPLE_AGE_POLICY,
        },
        version,
      ),
    );
  });
}
