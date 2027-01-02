/**
 * Route health REST API endpoint.
 *
 * Exposes the latest sampled health across routes, including available flow capacity
 * and blocker states (such as paused or flow limit exceeded).
 */
import { CHAINS, describeBlocker, isChainKey, type QuoteBlocker } from "@hyperion/protocol";
import { StrKey } from "@stellar/stellar-sdk";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { Database } from "../../db/pool.js";
import { integer, text, textOrNull } from "../../db/rows.js";
import { negotiateSchemaVersion, withSchemaMetadata } from "../schema-version.js";
import {
  computeCanonicalETag,
  LIST_CACHE_CONTROL,
  sendConditionalDetailResponse,
} from "../etag.js";
import type { ServerDeps } from "../server.js";
import { requestQuery } from "../request-budget.js";

export interface RouteHealthSampleAgePolicy {
  readonly maxSampleAgeMs: number;
}

export const ROUTE_HEALTH_SAMPLE_AGE_POLICY: RouteHealthSampleAgePolicy = {
  maxSampleAgeMs: 120_000,
};

export const DEFAULT_ROUTE_HEALTH_HISTORY_LIMIT = 50;
export const MAX_ROUTE_HEALTH_HISTORY_LIMIT = 200;

export const ROUTE_HEALTH_HISTORY_RETENTION = {
  recentRawWindowHours: 24,
  compactionPolicy: "retains_transitions_and_run_boundaries",
  note: "All samples within the recent retention window are retained; older identical interior samples may be compacted while preserving every transition and run boundary.",
} as const;

export type RouteHealthSampleStatus = "no_samples" | "available" | "unavailable";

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
  destination?: string;
  asset?: string;
  originChain?: string;
  destinationChain?: string;
  route?: string;
  token?: string;
  available?: string;
}

interface RouteHealthHistoryQuerystring {
  originChain?: string;
  destinationChain?: string;
  route?: string;
  token?: string;
  limit?: string;
}

function formatRouteHealthRow(row: Record<string, unknown>, nowMs: number): FormattedRouteHealth {
  const blockerCode = integer(row, "blocker") as QuoteBlocker;
  const blockerInfo = describeBlocker(blockerCode);
  const observedAtDate = new Date(row.observed_at as string | number | Date);
  const observedAtMs = observedAtDate.getTime();
  const sampleAgeMs = Number.isFinite(observedAtMs) ? Math.max(0, nowMs - observedAtMs) : null;
  const stale = sampleAgeMs === null || sampleAgeMs > ROUTE_HEALTH_SAMPLE_AGE_POLICY.maxSampleAgeMs;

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
}

function validAsset(asset: string): boolean {
  if (/^0x/i.test(asset)) return /^0x(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(asset);
  if (asset.length === 56 && asset.startsWith("C")) return StrKey.isValidContract(asset);
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(asset);
}

function parseRouteFilter(rawRoute: string | null): number | null {
  if (rawRoute === null || !/^\d+$/.test(rawRoute)) return null;
  const candidate = Number(rawRoute);
  if (!Number.isSafeInteger(candidate) || candidate < 0 || candidate > 3) return null;
  return candidate;
}

function normalizeOptionalFilter(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export const LATEST_ROUTE_HEALTH_QUERY = `SELECT DISTINCT ON (origin_chain, destination_chain, route, token)
              origin_chain,
              destination_chain,
              route,
              token,
              available,
              blocker,
              flow_available,
              sampled_at AS observed_at
         FROM route_health
        ORDER BY origin_chain, destination_chain, route, token, id DESC`;

/**
 * Route health values are observations sampled from the indexer. They can be up to
 * `ROUTE_HEALTH_SAMPLE_AGE_POLICY.maxSampleAgeMs` milliseconds old; `stale` marks older
 * samples. `flowAvailable` is observed capacity, and no published capacity is a
 * transaction guarantee. Disabled lanes report `available: false`; unsampled lanes
 * have no current health row.
 */
export const ROUTE_HEALTH_CAPACITY_NOTE =
  "Route health values are observations that can be up to 120000 ms old; flowAvailable is observed capacity, and no published capacity is a transaction guarantee.";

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

      const { destination, asset } = request.query;
      if (
        destination !== undefined &&
        (typeof destination !== "string" ||
          request.query.destinationChain !== undefined ||
          !isChainKey(destination) ||
          CHAINS[destination].network !== deps.config.network)
      ) {
        throw Object.assign(
          new Error(
            "destination must be a single supported chain on the configured network, without destinationChain",
          ),
          { statusCode: 400 },
        );
      }
      if (
        asset !== undefined &&
        (typeof asset !== "string" || request.query.token !== undefined || !validAsset(asset))
      ) {
        throw Object.assign(
          new Error("asset must be a single valid identifier or symbol, without token"),
          { statusCode: 400 },
        );
      }
      const originChain = normalizeOptionalFilter(request.query.originChain);
      const destinationChain =
        destination ?? normalizeOptionalFilter(request.query.destinationChain);
      const hexAsset = asset?.startsWith("0x") === true;
      const token = asset ?? normalizeOptionalFilter(request.query.token);
      const rawRoute = normalizeOptionalFilter(request.query.route);
      const rawAvailable = normalizeOptionalFilter(request.query.available);

      let parsedRoute: number | null = null;
      if (rawRoute !== null) {
        parsedRoute = parseRouteFilter(rawRoute);
        if (parsedRoute === null) {
          return reply.code(400).send({
            error: "invalid_filter",
            message: "route must be an integer between 0 and 3",
          });
        }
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
        conditions.push(
          hexAsset
            ? `lower(token) = lower($${String(params.length)})`
            : `token = $${String(params.length)}`,
        );
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

      // Return latest sample per (origin_chain, destination_chain, route, token)
      const query =
        whereClause === ""
          ? LATEST_ROUTE_HEALTH_QUERY
          : `SELECT DISTINCT ON (origin_chain, destination_chain, route, token)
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
          ORDER BY origin_chain, destination_chain, route, token, id DESC`;
      const { rows } = await requestQuery(request, db, query, params);

      const nowMs = Date.now();
      const routes: FormattedRouteHealth[] = rows
        .map((row) => formatRouteHealthRow(row, nowMs))
        .filter((entry) => {
          if (originChain !== null && entry.originChain !== originChain) return false;
          if (destinationChain !== null && entry.destinationChain !== destinationChain)
            return false;
          if (parsedRoute !== null && entry.route !== parsedRoute) return false;
          if (
            token !== null &&
            (hexAsset ? entry.token.toLowerCase() !== token.toLowerCase() : entry.token !== token)
          )
            return false;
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

  app.get(
    "/v1/routes/health/history",
    async (
      request: FastifyRequest<{ Querystring: RouteHealthHistoryQuerystring }>,
      reply: FastifyReply,
    ) => {
      const version = negotiateSchemaVersion(request, reply);
      if (version === null) return;

      const originChain = normalizeOptionalFilter(request.query.originChain);
      const destinationChain = normalizeOptionalFilter(request.query.destinationChain);
      const rawRoute = normalizeOptionalFilter(request.query.route);
      const token = normalizeOptionalFilter(request.query.token);
      const rawLimit = normalizeOptionalFilter(request.query.limit);

      const parsedRoute = parseRouteFilter(rawRoute);
      if (
        originChain === null ||
        destinationChain === null ||
        token === null ||
        parsedRoute === null
      ) {
        return reply.code(400).send({
          error: "invalid_filter",
          message:
            "originChain, destinationChain, route (0..3), and token are required for route-health history",
        });
      }

      let limit = DEFAULT_ROUTE_HEALTH_HISTORY_LIMIT;
      if (rawLimit !== null) {
        if (!/^\d+$/.test(rawLimit)) {
          return reply.code(400).send({
            error: "invalid_filter",
            message: "limit must be a positive integer",
          });
        }
        const parsedLimit = Number(rawLimit);
        if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
          return reply.code(400).send({
            error: "invalid_filter",
            message: "limit must be a positive integer",
          });
        }
        limit = Math.min(parsedLimit, MAX_ROUTE_HEALTH_HISTORY_LIMIT);
      }

      const { rows } = await requestQuery(
        request,
        db,
        `SELECT origin_chain,
                destination_chain,
                route,
                token,
                available,
                blocker,
                flow_available,
                sampled_at AS observed_at
           FROM route_health
          WHERE origin_chain = $1
            AND destination_chain = $2
            AND route = $3
            AND token = $4
          ORDER BY sampled_at DESC, id DESC
          LIMIT $5`,
        [originChain, destinationChain, parsedRoute, token, limit + 1],
      );

      const nowMs = Date.now();
      const matching = rows
        .map((row) => formatRouteHealthRow(row, nowMs))
        .filter(
          (entry) =>
            entry.originChain === originChain &&
            entry.destinationChain === destinationChain &&
            entry.route === parsedRoute &&
            entry.token === token,
        );

      const truncated = matching.length > limit;
      const samples = matching.slice(0, limit);
      const latest = samples[0];
      const sampleStatus: RouteHealthSampleStatus =
        latest === undefined ? "no_samples" : latest.available ? "available" : "unavailable";

      reply.header("Cache-Control", LIST_CACHE_CONTROL);
      return reply.send(
        withSchemaMetadata(
          {
            tuple: {
              originChain,
              destinationChain,
              route: parsedRoute,
              token,
            },
            sampleStatus,
            latestAvailable: latest === undefined ? null : latest.available,
            samples,
            count: samples.length,
            limit,
            maxLimit: MAX_ROUTE_HEALTH_HISTORY_LIMIT,
            truncated,
            retention: ROUTE_HEALTH_HISTORY_RETENTION,
            sampleAgePolicy: ROUTE_HEALTH_SAMPLE_AGE_POLICY,
          },
          version,
        ),
      );
    },
  );
}
