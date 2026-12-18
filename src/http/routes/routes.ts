/**
 * Route health REST API endpoint.
 *
 * Exposes the latest sampled health across routes, including available flow capacity
 * and blocker states (such as paused or flow limit exceeded).
 */
import { describeBlocker, type QuoteBlocker } from "@hyperion/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { Database } from "../../db/pool.js";
import { integer, text, textOrNull } from "../../db/rows.js";
import { negotiateSchemaVersion, withSchemaMetadata } from "../schema-version.js";
import { computeCanonicalETag, sendConditionalDetailResponse } from "../etag.js";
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

export interface RouteHealthFilters {
  readonly originChain: string | null;
  readonly destinationChain: string | null;
  readonly route: number | null;
  readonly token: string | null;
  readonly available: boolean | null;
}

interface RouteHealthQuerystring {
  originChain?: string;
  destinationChain?: string;
  route?: string;
  token?: string;
  available?: string;
}

function normalizeOptionalFilter(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function registerRouteHealthRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const db: Database = deps.db;

  app.get(
    "/v1/routes/health",
    async (
      request: FastifyRequest<{ Querystring: RouteHealthQuerystring }>,
      reply: FastifyReply,
    ) => {
      const version = negotiateSchemaVersion(request, reply);
      if (version === null) return;

      const originChain = normalizeOptionalFilter(request.query.originChain);
      const destinationChain = normalizeOptionalFilter(request.query.destinationChain);
      const token = normalizeOptionalFilter(request.query.token);
      const rawRoute = normalizeOptionalFilter(request.query.route);
      const rawAvailable = normalizeOptionalFilter(request.query.available);

      let parsedRoute: number | null = null;
      if (rawRoute !== null) {
        if (!/^\d+$/.test(rawRoute)) {
          return reply.code(400).send({
            error: "invalid_filter",
            message: "route must be an integer between 0 and 3",
          });
        }
        const candidate = Number(rawRoute);
        if (!Number.isSafeInteger(candidate) || candidate < 0 || candidate > 3) {
          return reply.code(400).send({
            error: "invalid_filter",
            message: "route must be an integer between 0 and 3",
          });
        }
        parsedRoute = candidate;
      }

      let parsedAvailable: boolean | null = null;
      if (rawAvailable !== null) {
        if (rawAvailable === "true") {
          parsedAvailable = true;
        } else if (rawAvailable === "false") {
          parsedAvailable = false;
        } else {
          return reply.code(400).send({
            error: "invalid_filter",
            message: "available must be 'true' or 'false'",
          });
        }
      }

      const conditions: string[] = [];
      const params: unknown[] = [];

      if (originChain !== null) {
        params.push(originChain);
        conditions.push(`origin_chain = $${String(params.length)}`);
      }
      if (destinationChain !== null) {
        params.push(destinationChain);
        conditions.push(`destination_chain = $${String(params.length)}`);
      }
      if (parsedRoute !== null) {
        params.push(parsedRoute);
        conditions.push(`route = $${String(params.length)}`);
      }
      if (token !== null) {
        params.push(token);
        conditions.push(`token = $${String(params.length)}`);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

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
           ${whereClause}
          ORDER BY origin_chain, destination_chain, route, token, id DESC`,
        params,
      );

      const nowMs = Date.now();
      const routes: FormattedRouteHealth[] = rows
        .map((row) => {
          const blockerCode = integer(row, "blocker") as QuoteBlocker;
          const blockerInfo = describeBlocker(blockerCode);
          const observedAtDate = new Date(row.observed_at as string | number | Date);
          const observedAtMs = observedAtDate.getTime();
          const sampleAgeMs = Number.isFinite(observedAtMs)
            ? Math.max(0, nowMs - observedAtMs)
            : null;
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
        })
        .filter((entry) => {
          if (originChain !== null && entry.originChain !== originChain) return false;
          if (destinationChain !== null && entry.destinationChain !== destinationChain)
            return false;
          if (parsedRoute !== null && entry.route !== parsedRoute) return false;
          if (token !== null && entry.token !== token) return false;
          if (parsedAvailable !== null && entry.available !== parsedAvailable) return false;
          return true;
        });

      const filters: RouteHealthFilters = {
        originChain,
        destinationChain,
        route: parsedRoute,
        token,
        available: parsedAvailable,
      };
      const semanticRoutes = routes.map(({ sampleAgeMs: _sampleAgeMs, ...semantic }) => semantic);
      const etag = computeCanonicalETag("route-health-v1", {
        schemaVersion: version,
        filters,
        sampleAgePolicy: ROUTE_HEALTH_SAMPLE_AGE_POLICY,
        count: routes.length,
        routes: semanticRoutes,
      });

      return sendConditionalDetailResponse(
        request,
        reply,
        withSchemaMetadata(
          {
            routes,
            count: routes.length,
            sampleAgePolicy: ROUTE_HEALTH_SAMPLE_AGE_POLICY,
          },
          version,
        ),
        etag,
      );
    },
  );
}
