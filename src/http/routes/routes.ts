/**
 * Route health REST API endpoint.
 *
 * Exposes the latest sampled health across routes, including available flow capacity
 * and blocker states (such as paused or flow limit exceeded).
 */
import { CHAINS, describeBlocker, isChainKey, type QuoteBlocker } from "@hyperion/protocol";
import { StrKey } from "@stellar/stellar-sdk";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { AppConfig } from "../../config/config.js";
import type { Database } from "../../db/pool.js";
import { integer, text, textOrNull } from "../../db/rows.js";
import { negotiateSchemaVersion, withSchemaMetadata } from "../schema-version.js";
import { LIST_CACHE_CONTROL } from "../etag.js";
import type { ServerDeps } from "../server.js";
import { requestQuery } from "../request-budget.js";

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
}

export interface RouteHealthFilters {
  readonly destination?: string | undefined;
  readonly asset?: string | undefined;
}

function invalidFilter(message: string): Error {
  const error = new Error(message);
  (error as Error & { statusCode?: number }).statusCode = 400;
  return error;
}

/** Validate exact filters before they reach SQL, so invalid identifiers get a 400. */
export function validateRouteHealthFilters(config: AppConfig, filters: RouteHealthFilters): void {
  const { destination, asset } = filters;
  if (
    destination !== undefined &&
    (!isChainKey(destination) || CHAINS[destination].network !== config.network)
  )
    throw invalidFilter("destination must name a supported chain on the configured network");
  if (asset !== undefined) {
    const canonical = /^0x(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(asset);
    const contract = StrKey.isValidContract(asset);
    const symbol = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(asset);
    if (!(canonical || contract || symbol))
      throw invalidFilter("asset must be a canonical identifier or bounded token symbol");
  }
}

export function registerRouteHealthRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const db: Database = deps.db;

  app.get(
    "/v1/routes/health",
    async (request: FastifyRequest<{ Querystring: RouteHealthFilters }>, reply: FastifyReply) => {
      const version = negotiateSchemaVersion(request, reply);
      if (version === null) return;
      const { destination, asset } = request.query;
      validateRouteHealthFilters(deps.config, { destination, asset });

      const conditions: string[] = [];
      const params: unknown[] = [];
      if (destination !== undefined) {
        params.push(destination);
        conditions.push(`destination_chain = $${String(params.length)}`);
      }
      if (asset !== undefined) {
        params.push(asset);
        conditions.push(
          asset.startsWith("0x")
            ? `lower(token) = lower($${String(params.length)})`
            : `token = $${String(params.length)}`,
        );
      }
      const where = conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`;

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
          ${where}
          ORDER BY origin_chain, destination_chain, route, token, id DESC`,
        params,
      );

      const routes: FormattedRouteHealth[] = rows.map((row) => {
        const blockerCode = integer(row, "blocker") as QuoteBlocker;
        const blockerInfo = describeBlocker(blockerCode);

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
          observedAt: new Date(row.observed_at as string | number | Date).toISOString(),
        };
      });

      reply.header("Cache-Control", LIST_CACHE_CONTROL);
      return reply.send(withSchemaMetadata({ routes, count: routes.length }, version));
    },
  );
}
