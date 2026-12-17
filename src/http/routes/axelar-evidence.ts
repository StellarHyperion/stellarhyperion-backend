import { bounded, safeString } from "../../rails/axelar/gmp.js";
import {
  CHAINS,
  RAIL_CONTRACTS,
  RouteKind,
  isChainKey,
  isEvmChain,
} from "@hyperion/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { Database } from "../../db/pool.js";
import { bigintOf, integer, text, textOrNull } from "../../db/rows.js";
import { requestQuery } from "../request-budget.js";
import { negotiateSchemaVersion, withSchemaMetadata } from "../schema-version.js";
import type { ServerDeps } from "../server.js";
import { isDestinationVerificationChain } from "../../config/config.js";

const MAX_EVIDENCE_WINDOW_HOURS = 720;

const READINESS_SUMMARY_QUERY = `
  WITH recent_transfers AS (
    SELECT id
      FROM outbound_transfer
     WHERE route = $1 AND destination_chain = ANY($2::text[])
       AND observed_at >= $3 AND observed_at < $4
    UNION
    SELECT t.id
      FROM outbound_transfer t
      JOIN rail_attestation a ON a.transfer_id = t.id
     WHERE t.route = $1 AND t.destination_chain = ANY($2::text[])
       AND a.last_checked_at >= $3 AND a.last_checked_at < $4
    UNION
    SELECT t.id
      FROM outbound_transfer t
      JOIN axelar_delivery_evidence recent_e ON recent_e.transfer_id = t.id
     WHERE t.route = $1 AND t.destination_chain = ANY($2::text[])
       AND (
         recent_e.last_revalidated_at >= $3 AND recent_e.last_revalidated_at < $4 OR
         (recent_e.last_revalidated_at IS NULL AND recent_e.verified_at >= $3 AND recent_e.verified_at < $4)
       )
  ), classified AS (
    SELECT t.destination_chain,
           CASE
             WHEN e.status IN ('orphaned', 'superseded') THEN 'stale'
             WHEN e.status = 'canonical' THEN 'verified'
             WHEN a.status IN ('attested', 'delivered') THEN 'candidate_only'
             WHEN a.status IS NULL OR a.status = 'pending' THEN 'queued'
           END AS state,
           COALESCE(e.last_revalidated_at, e.verified_at, a.last_checked_at, t.observed_at) AS state_at
      FROM recent_transfers recent
      JOIN outbound_transfer t ON t.id = recent.id
      LEFT JOIN rail_attestation a ON a.transfer_id = t.id
      LEFT JOIN LATERAL (
        SELECT status, verified_at, last_revalidated_at
          FROM axelar_delivery_evidence
         WHERE transfer_id = t.id
         ORDER BY verified_at DESC, id DESC
         LIMIT 1
      ) e ON true
  )
  SELECT destination_chain,
         count(*) FILTER (WHERE state = 'queued')::int AS queued,
         count(*) FILTER (WHERE state = 'candidate_only')::int AS candidate_only,
         count(*) FILTER (WHERE state = 'verified')::int AS verified,
         count(*) FILTER (WHERE state = 'stale')::int AS stale
    FROM classified
   WHERE state IS NOT NULL AND state_at >= $3 AND state_at < $4
   GROUP BY destination_chain
`;

const EVIDENCE_QUERY = `
  SELECT id, status, command_id, execution_tx_hash, receipt_status, receipt_block,
         receipt_block_hash, destination_chain, its_address, token_id, registered_token,
         token_manager, token_manager_block, token_manager_block_hash, payment_log_index,
         payment_recipient, payment_amount, verified_at, last_revalidated_at
    FROM axelar_delivery_evidence
   WHERE transfer_id = $1
   ORDER BY verified_at DESC, id DESC
   LIMIT 5
`;

const SUPPORT_SNAPSHOT_EVIDENCE_QUERY = `
  SELECT status, command_id, execution_tx_hash, receipt_block_hash, destination_chain,
         its_address, token_id, registered_token, token_manager, payment_recipient,
         payment_amount
    FROM axelar_delivery_evidence
   WHERE transfer_id = $1
   ORDER BY verified_at DESC, id DESC
   LIMIT 1
`;

const QUARANTINE_QUERY = `
  SELECT provider_reference, schema, payload, first_seen_at, last_seen_at, replay_count
    FROM axelar_status_quarantine
   WHERE transfer_id = $1
   ORDER BY last_seen_at DESC, id DESC
   LIMIT 10
`;

export function registerAxelarEvidenceRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const db: Database = deps.db;
  const destinationChains = Object.keys(CHAINS).filter(
    (chain) =>
      isChainKey(chain) &&
      isDestinationVerificationChain(chain) &&
      isEvmChain(CHAINS[chain]) &&
      CHAINS[chain].network === deps.config.network &&
      RAIL_CONTRACTS[chain]?.axelar?.interchainTokenService !== undefined,
  );

  const getReadinessSummary = async (
    request: FastifyRequest<{ Querystring: { windowHours?: string | string[] } }>,
    reply: FastifyReply,
  ) => {
    const version = negotiateSchemaVersion(request, reply);
    if (version === null) return;
    const rawWindowHours = request.query.windowHours;
    const windowHours =
      typeof rawWindowHours === "string" && /^[0-9]+$/.test(rawWindowHours)
        ? Number(rawWindowHours)
        : NaN;
    if (
      !Number.isSafeInteger(windowHours) ||
      windowHours < 1 ||
      windowHours > MAX_EVIDENCE_WINDOW_HOURS
    )
      return reply.code(400).send({
        error: "invalid_window",
        message: `windowHours must be an integer from 1 to ${MAX_EVIDENCE_WINDOW_HOURS}`,
      });

    const windowEnd = new Date();
    const windowStart = new Date(windowEnd.getTime() - windowHours * 60 * 60 * 1000);
    const { rows } = await requestQuery(request, db, READINESS_SUMMARY_QUERY, [
      RouteKind.AxelarIts,
      destinationChains,
      windowStart,
      windowEnd,
    ]);
    const counts = new Map(rows.map((row) => [text(row, "destination_chain"), row]));
    const payload = {
      generatedAt: windowEnd.toISOString(),
      window: {
        hours: windowHours,
        from: windowStart.toISOString(),
        to: windowEnd.toISOString(),
      },
      providerStatusSufficient: false,
      routes: destinationChains.map((destinationChain) => {
        const row = counts.get(destinationChain);
        return {
          route: "axelar_its",
          destinationChain,
          queued: row === undefined ? 0 : integer(row, "queued"),
          candidateOnly: row === undefined ? 0 : integer(row, "candidate_only"),
          verified: row === undefined ? 0 : integer(row, "verified"),
          stale: row === undefined ? 0 : integer(row, "stale"),
        };
      }),
    };
    return reply.send(withSchemaMetadata(payload, version));
  };

  app.get("/v1/axelar/evidence-readiness", getReadinessSummary);
  app.get("/api/v1/axelar/evidence-readiness", getReadinessSummary);

  const getEvidence = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const version = negotiateSchemaVersion(request, reply);
    if (version === null) return;
    const transferId = request.params.id;
    if (!/^[1-9][0-9]{0,18}$/.test(transferId) || BigInt(transferId) > 9223372036854775807n)
      return reply.code(400).send({
        error: "invalid_transfer_id",
        message: "transfer id must be a positive database identifier",
      });
    const { rows: transfers } = await db.query(
      `SELECT id, route, origin_chain, nonce, destination_chain
         FROM outbound_transfer WHERE id = $1 LIMIT 1`,
      [transferId],
    );
    const transfer = transfers[0];
    if (transfer === undefined)
      return reply.code(404).send({
        error: "not_found",
        message: `no transfer found with id ${transferId}`,
      });

    if (integer(transfer, "route") !== RouteKind.AxelarIts) {
      const payload = {
        transferId: text(transfer, "id"),
        evidenceStatus: "not_applicable",
        providerExecutionSufficient: false,
        verificationChecklist: checklist(false, false),
        command: null,
        destinationReceipt: null,
        tokenManagerMapping: null,
        tokenPayment: null,
        history: [],
        quarantined: [],
      };
      return reply.send(withSchemaMetadata(payload, version));
    }

    const { rows: evidenceRows } = await db.query(EVIDENCE_QUERY, [transferId]);
    const { rows: quarantineRows } = await db.query(QUARANTINE_QUERY, [transferId]);
    const latest = evidenceRows[0];
    const verified = latest !== undefined && text(latest, "status") === "canonical";
    const payload = {
      transferId: text(transfer, "id"),
      evidenceStatus: latest === undefined ? "unavailable" : text(latest, "status"),
      providerExecutionSufficient: false,
      providerStatus: null,
      verificationChecklist: checklist(verified, latest !== undefined),
      command:
        latest === undefined
          ? null
          : {
              id: text(latest, "command_id"),
              executionTransaction: text(latest, "execution_tx_hash"),
            },
      destinationReceipt:
        latest === undefined
          ? null
          : {
              transactionHash: text(latest, "execution_tx_hash"),
              status: text(latest, "receipt_status"),
              blockNumber: bigintOf(latest, "receipt_block").toString(),
              blockHash: text(latest, "receipt_block_hash"),
              canonical: verified,
              lastRevalidatedAt: timestampOrNull(latest, "last_revalidated_at"),
            },
      tokenManagerMapping:
        latest === undefined
          ? null
          : {
              destinationChain: text(latest, "destination_chain"),
              interchainTokenService: text(latest, "its_address"),
              tokenId: text(latest, "token_id"),
              registeredToken: text(latest, "registered_token"),
              tokenManager: text(latest, "token_manager"),
              proofBlockNumber: bigintOf(latest, "token_manager_block").toString(),
              proofBlockHash: text(latest, "token_manager_block_hash"),
              verified,
            },
      tokenPayment:
        latest === undefined
          ? null
          : {
              token: text(latest, "registered_token"),
              recipient: text(latest, "payment_recipient"),
              amount: bigintOf(latest, "payment_amount").toString(),
              transactionHash: text(latest, "execution_tx_hash"),
              logIndex: integer(latest, "payment_log_index"),
              exactMatch: verified,
            },
      history: evidenceRows.slice(1).map((row) => ({
        status: text(row, "status"),
        commandId: text(row, "command_id"),
        executionTransaction: text(row, "execution_tx_hash"),
        receiptBlockNumber: bigintOf(row, "receipt_block").toString(),
        receiptBlockHash: text(row, "receipt_block_hash"),
        verifiedAt: timestamp(row, "verified_at"),
        lastRevalidatedAt: timestampOrNull(row, "last_revalidated_at"),
      })),
      quarantined: quarantineRows.map((row) => ({
        providerReference:
          textOrNull(row, "provider_reference") === null
            ? null
            : safeString(text(row, "provider_reference")),
        schema: safeString(text(row, "schema")),
        payload: bounded(row.payload),
        firstSeenAt: timestamp(row, "first_seen_at"),
        lastSeenAt: timestamp(row, "last_seen_at"),
        replayCount: integer(row, "replay_count"),
      })),
    };
    return reply.send(withSchemaMetadata(payload, version));
  };

  app.get("/v1/transfers/:id/evidence", getEvidence);
  app.get("/api/v1/transfers/:id/evidence", getEvidence);

  const getSupportSnapshot = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const version = negotiateSchemaVersion(request, reply);
    if (version === null) return;
    const transferId = request.params.id;
    if (!/^[1-9][0-9]{0,18}$/.test(transferId) || BigInt(transferId) > 9223372036854775807n)
      return reply.code(400).send({
        error: "invalid_transfer_id",
        message: "transfer id must be a positive database identifier",
      });

    const { rows: transfers } = await db.query(
      `SELECT id, route, origin_chain, origin_router, nonce, sender, token, origin_tx
         FROM outbound_transfer WHERE id = $1 LIMIT 1`,
      [transferId],
    );
    const transfer = transfers[0];
    if (transfer === undefined)
      return reply.code(404).send({
        error: "not_found",
        message: `no transfer found with id ${transferId}`,
      });

    const isAxelar = integer(transfer, "route") === RouteKind.AxelarIts;
    const evidenceRows = isAxelar
      ? (await db.query(SUPPORT_SNAPSHOT_EVIDENCE_QUERY, [transferId])).rows
      : [];
    const latest = evidenceRows[0];
    const verified = latest !== undefined && text(latest, "status") === "canonical";
    const payload = {
      transferId: text(transfer, "id"),
      anchors: {
        sourceTransactionHash: text(transfer, "origin_tx"),
        axelarCommandId: latest === undefined ? null : text(latest, "command_id"),
        destinationTransactionHash: latest === undefined ? null : text(latest, "execution_tx_hash"),
        destinationBlockHash: latest === undefined ? null : text(latest, "receipt_block_hash"),
      },
      verifiedRouteFacts: verified
        ? {
            route: "axelar_its",
            sourceChain: text(transfer, "origin_chain"),
            sourceRouter: textOrNull(transfer, "origin_router"),
            sourceNonce: bigintOf(transfer, "nonce").toString(),
            sourceSender: text(transfer, "sender"),
            sourceToken: text(transfer, "token"),
            destinationChain: text(latest, "destination_chain"),
            recipient: text(latest, "payment_recipient"),
            amount: bigintOf(latest, "payment_amount").toString(),
            interchainTokenService: text(latest, "its_address"),
            tokenId: text(latest, "token_id"),
            destinationToken: text(latest, "registered_token"),
            tokenManager: text(latest, "token_manager"),
          }
        : null,
      evidenceOutcome: !isAxelar
        ? "not_applicable"
        : latest === undefined
          ? "unavailable"
          : verified
            ? "verified"
            : "not_verified",
    };
    return reply.send(withSchemaMetadata(payload, version));
  };

  app.get("/v1/transfers/:id/support-snapshot", getSupportSnapshot);
  app.get("/api/v1/transfers/:id/support-snapshot", getSupportSnapshot);
}

function checklist(verified: boolean, hasStoredProof: boolean) {
  return {
    providerExecutedStatus: {
      passed: false,
      sufficient: false,
      note: "Axelar status is candidate discovery only.",
    },
    commandIdentityMatched: { passed: verified },
    successfulDestinationReceipt: { passed: verified },
    receiptCanonical: { passed: verified, historicalProofAvailable: hasStoredProof },
    tokenManagerScopedToProofBlock: { passed: verified },
    exactErc20PaymentMatched: { passed: verified },
  };
}

function timestamp(row: Record<string, unknown>, column: string): string {
  return new Date(row[column] as string | number | Date).toISOString();
}

function timestampOrNull(row: Record<string, unknown>, column: string): string | null {
  const value = row[column];
  return value === null || value === undefined
    ? null
    : new Date(value as string | number | Date).toISOString();
}
