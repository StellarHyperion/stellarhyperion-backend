/**
 * The EVM watcher: one pass over a range of blocks, on a chain that can change its mind.
 *
 * This is a separate file from the Stellar watcher rather than the same one with a flag, and the
 * difference is not stylistic. Stellar has deterministic finality: a closed ledger is closed, so a
 * ledger number is a complete description of a position. An EVM block number is not, because the
 * chain can later disagree about which block had that number. Everything below follows from that.
 *
 * Two mechanisms, doing two different jobs:
 *
 * Confirmations draw the line this watcher will not read past. The registry gives each chain its
 * own number, which is the honest way to treat one on Arc and twelve on Ethereum as the same kind
 * of fact. Indexing only up to `head - confirmations` means the rows written are rows that chain
 * considers settled, so the ordinary case needs no re-reading at all.
 *
 * The cursor's block hash catches the case confirmations were supposed to prevent. Every pass
 * re-reads the hash of the block the cursor sits on; a mismatch rewinds to the latest retained
 * checkpoint that still matches and removes materialized events from the replay range in the same
 * transaction. Automatic recovery is capped at a fixed block range. If no bounded canonical range
 * is available, readiness stays down until an operator handles the recovery rather than serving
 * unverified materialized state.
 */
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { Hex } from "viem";

import { createHash } from "node:crypto";
import type { Queryable, Transactional } from "../../db/pool.js";
import type { ReadinessReport } from "../../runtime/readiness.js";
import { readCursor, writeCursor } from "../stellar/store.js";
import {
  reconcileIngestionRejection,
  recordIngestionRejection,
  recordSourceEvent,
  type IngestionErrorClass,
  type IngestionSource,
  type Position,
} from "../writers.js";
import {
  acquireLease,
  applyRouterLog,
  assertLeaseHeld,
  ClaimPairing,
  recordEvmDeploymentRevision,
  recordEvmScanProvenance,
  quarantineEvmLog,
  readQuarantinedEvmLogs,
  releaseLease,
  rewindEvmEvents,
  type EvmFinalityPolicy,
  type EvmFinalityPolicyChange,
} from "./store.js";
import { decodeRouterLog, fetchEvmLogsAdaptive, LogShapeError, signatureOf } from "./logs.js";
import type { EvmLogFetchTimingOptions } from "./logs.js";
import type { EvmClient, RawEvmLog } from "./client.js";
import {
  readEvmBlockCheckpointHash,
  readRecentEvmBlockCheckpoints,
  recordEvmBlockCheckpoint,
} from "./checkpoints.js";
import {
  EvmReadTelemetry,
  instrumentEvmClient,
  observeEvmRead,
  type EvmProviderCategory,
  type EvmProviderReadTelemetrySnapshot,
} from "./telemetry.js";

/**
 * How far behind the confirmation line still counts as current.
 *
 * Measured against the deepest block this watcher is willing to believe rather than against the
 * head, because sitting `confirmations` blocks back is the design and reporting it as lag would
 * make a healthy watcher permanently degraded. Two blocks is one poll interval of slack on every
 * chain in the registry.
 */
const CURRENT_WITHIN_BLOCKS = 2;
const DEFAULT_LEASE_TTL_MS = 30_000;
const MAX_POLICY_CHANGES_CACHED = 50;
const MAX_QUARANTINED_LOGS_PER_PASS = 100;
/** Bounds both the replay cost and the time readiness remains down during automatic recovery. */
const MAX_AUTOMATIC_REORG_RECOVERY_BLOCKS = 10_000n;

export interface EvmWatcherOptions {
  readonly chainKey: string;
  readonly router: Hex;
  /** What the deployment record says this chain is. Checked against the node once. */
  readonly chainId: number;
  /** The block the router was deployed in. Where a fresh cursor starts. */
  readonly startBlock: bigint;
  /** Explicit deployment revision from the registry, when supplied. */
  readonly deploymentRevision?: number;
  /** How many blocks behind the head this chain's own finality needs. */
  readonly confirmations: number;
  readonly finalityMode?: "confirmations" | "finalized";
  /** Only this explicit configuration permits falling back from finalized evidence to depth. */
  readonly allowFinalityFallback?: boolean;
  /** Expected shallow-reorg depth, included in diagnostic logs. */
  readonly reorgDepth: number;
  /** Blocks per `getLogs` call. Public endpoints reject wide ranges. */
  readonly logRange: number;
  readonly client: EvmClient;
  readonly db: Transactional;
  readonly logger: Logger;
  /** Optional bounded collector for independently timed checkpoint and log reads. */
  readonly telemetry?: EvmReadTelemetry;
  readonly readTelemetry?: EvmReadTelemetry;
  readonly provider?: EvmProviderCategory;
  readonly providerCategory?: EvmProviderCategory;
  readonly now?: () => number;
  readonly clock?: () => number;
  readonly nowMs?: () => number;
  /** Unique worker identity for expiring database lease ownership (#46). */
  readonly ownerId?: string;
  /** Lease TTL in milliseconds (#46). Defaults to 30_000. */
  readonly leaseTtlMs?: number;
  /** Release the lease at the end of each tick (useful for scheduled/one-shot workers). */
  readonly releaseLeaseOnTick?: boolean;
}

export interface EvmProgress {
  /** The last block indexed, which is what the cursor holds. */
  readonly block: bigint;
  readonly written: number;
  readonly ignored: number;
  readonly head: bigint;
  /** Blocks between the cursor and the deepest block this watcher will read. */
  readonly behind: number;
  readonly reorgs: number;
  readonly policy: EvmFinalityPolicy;
  readonly at: Date;
}

export class EvmWatcher {
  private lastProgress: EvmProgress | null = null;
  private activeDeploymentRevision = 1;
  private reorgs = 0;
  private pendingReorgRecovery = false;
  private reorgRecoveryFrom: bigint | null = null;
  private reorgRecoveryTarget: bigint | null = null;
  private reorgRecoveryDetail: string | null = null;
  /** Set once the node has confirmed which chain it is. */
  private chainConfirmed = false;
  /** Signatures seen once and logged once. A router ahead of this build is not a log flood. */
  private readonly reportedUnknown = new Set<string>();
  private readonly ownerId: string;
  private readonly leaseTtlMs: number;
  private readonly recentPolicyChanges: EvmFinalityPolicyChange[] = [];
  private readonly latencyTelemetry: EvmReadTelemetry;
  private readonly client: EvmClient;
  private readonly providerOption: EvmProviderCategory | undefined;
  private readonly clock: (() => number) | undefined;
  private readonly nowMs: (() => number) | undefined;

  constructor(private readonly options: EvmWatcherOptions) {
    this.ownerId = options.ownerId ?? randomUUID();
    this.leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    if (!Number.isSafeInteger(this.leaseTtlMs) || this.leaseTtlMs < 1)
      throw new RangeError("invalid EVM lease TTL");
    if (
      !Number.isSafeInteger(options.confirmations) ||
      options.confirmations < 0 ||
      !Number.isSafeInteger(options.reorgDepth) ||
      options.reorgDepth < 1 ||
      !Number.isSafeInteger(options.logRange) ||
      options.logRange < 1
    )
      throw new RangeError("invalid EVM scan policy");
    if (
      options.deploymentRevision !== undefined &&
      (!Number.isSafeInteger(options.deploymentRevision) || options.deploymentRevision < 1)
    )
      throw new RangeError("invalid EVM deployment revision");
    const telemetry = options.telemetry ?? options.readTelemetry ?? new EvmReadTelemetry();
    this.latencyTelemetry = telemetry;
    this.providerOption = options.provider ?? options.providerCategory;
    this.clock = options.now ?? options.clock;
    this.nowMs = options.nowMs;
    this.client = instrumentEvmClient(options.client, {
      telemetry,
      ...(this.providerOption === undefined ? {} : { provider: this.providerOption }),
      ...(this.clock === undefined ? {} : { now: this.clock }),
      ...(this.nowMs === undefined ? {} : { nowMs: this.nowMs }),
    });
  }

  get name(): string {
    return this.options.chainKey;
  }

  get progress(): EvmProgress | null {
    return this.lastProgress;
  }

  get recoveryPending(): boolean {
    return this.pendingReorgRecovery;
  }

  get telemetry(): EvmReadTelemetry {
    return this.latencyTelemetry;
  }

  get readTelemetry(): EvmReadTelemetry {
    return this.latencyTelemetry;
  }

  telemetrySnapshot(): EvmProviderReadTelemetrySnapshot {
    return this.latencyTelemetry.snapshot();
  }

  readTelemetrySnapshot(): EvmProviderReadTelemetrySnapshot {
    return this.latencyTelemetry.snapshot();
  }

  get policy(): EvmFinalityPolicy {
    return {
      confirmations: this.options.confirmations,
      reorgDepth: this.options.reorgDepth,
      finalityMode: this.options.finalityMode ?? "confirmations",
      allowFinalityFallback: this.options.allowFinalityFallback ?? false,
    };
  }

  get policyChanges(): readonly EvmFinalityPolicyChange[] {
    return [...this.recentPolicyChanges];
  }

  async release(): Promise<boolean> {
    return releaseLease(this.options.db, {
      chainKey: this.options.chainKey,
      contract: this.options.router.toLowerCase(),
      ownerId: this.ownerId,
    });
  }

  /** Decode retained raw evidence only after confirming its configured deployment and canonical block. */
  async replayQuarantined(
    signal: AbortSignal,
    limit = 100,
  ): Promise<{ written: number; ignored: number }> {
    throwIfAborted(signal);
    const { db, chainKey, router } = this.options;
    const client = this.client;
    await this.confirmChain(signal);
    const evidence = await readQuarantinedEvmLogs(db, chainKey, router, limit);
    const head = await client.blockNumber(signal);
    const boundary = (await this.scanLimit(head, signal)).boundary;
    const blocks = await client.blocks(
      [...new Set(evidence.map((entry) => entry.log.blockNumber))],
      signal,
    );
    // A quarantined BridgeIn may be replayed after its ClaimParked already succeeded, or
    // after the bounded evidence page split their transaction. Reconstruct the canonical
    // transaction context rather than interpreting the delivery as successful in isolation.
    const context = new Map<string, readonly RawEvmLog[]>();
    const contextsByBlock = new Map<bigint, readonly RawEvmLog[]>();
    let contextLogCount = 0;
    for (const entry of evidence) {
      if (decodeRouterLog(entry.log)?.name !== "BridgeIn") continue;
      let logs = contextsByBlock.get(entry.log.blockNumber);
      if (logs === undefined) {
        logs = await client.logs(
          {
            address: router,
            fromBlock: entry.log.blockNumber,
            toBlock: entry.log.blockNumber,
          },
          signal,
        );
        contextLogCount += logs.length;
        if (contextLogCount > 1000)
          throw new Error("Canonical replay context exceeds its log budget.");
        contextsByBlock.set(entry.log.blockNumber, logs);
      }
      const transaction = logs.filter(
        (log) =>
          !log.removed &&
          log.address.toLowerCase() === router.toLowerCase() &&
          log.blockNumber === entry.log.blockNumber &&
          log.transactionHash.toLowerCase() === entry.log.transactionHash.toLowerCase(),
      );
      const retained = transaction.find((log) => log.logIndex === entry.log.logIndex);
      if (
        retained?.data !== entry.log.data ||
        retained.topics.join("|") !== entry.log.topics.join("|") ||
        transaction.some((log) => decodeRouterLog(log) === null)
      )
        throw new Error("Canonical replay transaction context is missing or unsupported.");
      context.set(logKey(entry.log), transaction);
    }
    const replayLogs = [
      ...evidence.map((entry) => entry.log).filter((log) => !context.has(logKey(log))),
      ...[...context.values()].flat(),
    ].filter(
      (log, index, logs) => logs.findIndex((other) => logKey(other) === logKey(log)) === index,
    );
    const replayReceipts = await this.fetchReceipts(replayLogs, signal);
    const pairing = new ClaimPairing();
    const conflicts = this.findOrderingConflicts(replayLogs);
    let written = 0;
    let ignored = 0;
    await db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        "evm-events:" + chainKey,
      ]);
      for (const entry of evidence) {
        throwIfAborted(signal);
        const stamp = blocks.get(entry.log.blockNumber);
        if (
          entry.log.blockNumber < this.options.startBlock ||
          entry.log.blockNumber > boundary ||
          stamp?.hash.toLowerCase() !== entry.blockHash.toLowerCase()
        )
          throw new Error("Quarantined evidence is outside the confirmed canonical deployment.");
        const supportLogs = context.get(logKey(entry.log)) ?? [];
        const backing = verifyEvmLogReceipts([entry.log, ...supportLogs], blocks, replayReceipts);
        if (backing.get(logKey(entry.log))?.kind === "rejected") {
          ignored++;
          continue;
        }
        if (supportLogs.some((support) => backing.get(logKey(support))?.kind !== "accepted"))
          throw new Error("Canonical replay transaction context is missing or unsupported.");
        if (conflicts.has(logKey(entry.log))) {
          ignored++;
          continue;
        }
        for (const support of supportLogs) {
          if (
            support.logIndex < entry.log.logIndex &&
            decodeRouterLog(support)?.name === "ClaimParked"
          )
            await this.apply(tx, support, stamp.timestamp, pairing, stamp.hash);
        }
        if (await this.apply(tx, entry.log, stamp.timestamp, pairing, stamp.hash)) written++;
        else ignored++;
      }
    });
    return { written, ignored };
  }

  /**
   * Apply one historical range without reading or advancing the live cursor.
   *
   * A backfill deliberately shares the decoder and writers with live polling, but not its
   * cursor. Each bounded page commits its rows before the returned next block is exposed, so a
   * cancelled job can resume from that boundary without replaying a partial transaction.
   */
  async backfillRange(
    from: bigint,
    to: bigint,
    signal: AbortSignal,
  ): Promise<{ readonly written: number; readonly ignored: number }> {
    if (
      from < this.options.startBlock ||
      from > to ||
      to - from + 1n > BigInt(this.options.logRange)
    )
      throw new Error("backfill range exceeds the configured deployment or page bound");
    throwIfAborted(signal);
    const { router, db, chainKey } = this.options;
    const client = this.client;
    await this.confirmChain(signal);
    const head = await client.blockNumber(signal);
    if (to > (await this.scanLimit(head, signal)).boundary)
      throw new Error("backfill range is not confirmed");
    const fetched = await fetchEvmLogsAdaptive(
      client,
      { address: router, fromBlock: from, toBlock: to },
      signal,
      this.logTiming(),
    );
    if (
      fetched.some(
        (log) =>
          log.address.toLowerCase() !== router.toLowerCase() ||
          log.blockNumber < from ||
          log.blockNumber > to,
      )
    )
      throw new Error("provider returned logs outside the requested range");
    const logs = [...fetched].sort((a, b) =>
      a.blockNumber < b.blockNumber
        ? -1
        : a.blockNumber > b.blockNumber
          ? 1
          : a.logIndex - b.logIndex,
    );
    const wanted = new Set<bigint>(logs.map((log) => log.blockNumber));
    wanted.add(to);
    const blocks = await client.blocks([...wanted], signal);
    if (!blocks.has(to)) throw new Error(`backfill end block ${to.toString()} is unavailable`);
    throwIfAborted(signal);
    const receipts = await this.fetchReceipts(logs, signal);
    const receiptBacking = verifyEvmLogReceipts(logs, blocks, receipts);

    let written = 0;
    let ignored = 0;
    const pairing = new ClaimPairing();
    const conflicts = this.findOrderingConflicts(
      logs.filter((log) => !log.removed && receiptBacking.get(logKey(log))?.kind === "accepted"),
    );
    let diagnosticCount = 0;
    await db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        "evm-events:" + chainKey,
      ]);
      for (const log of logs) {
        if (signal.aborted) throw new DOMException("backfill cancelled", "AbortError");
        if (log.removed) {
          ignored += 1;
          continue;
        }
        const backing = receiptBacking.get(logKey(log));
        if (backing?.kind === "rejected") {
          const stamp = blocks.get(log.blockNumber);
          if (stamp === undefined) throw new Error("missing canonical quarantine timestamp");
          const eventName = decodeRouterLog(log)?.name ?? signatureOf(log);
          await this.reject(tx, log, "receipt_mismatch", backing.reason, eventName);
          if (diagnosticCount++ < MAX_QUARANTINED_LOGS_PER_PASS)
            await quarantineEvmLog(
              tx,
              {
                chainKey,
                block: log.blockNumber,
                txHash: log.transactionHash,
                logIndex: log.logIndex,
                eventName,
                reason: backing.reason,
                raw: log,
                blockHash: stamp.hash,
              },
              new Date(Number(stamp.timestamp) * 1000),
            );
          ignored += 1;
          continue;
        }
        const conflict = conflicts.get(logKey(log));
        if (conflict) {
          const timestamp = blocks.get(log.blockNumber)?.timestamp;
          if (timestamp === undefined) throw new Error("missing canonical quarantine timestamp");
          // The raw diagnostic is capped per pass; the durable rejection never is.
          await this.reject(tx, log, "ordering_conflict", conflict.reason, conflict.eventName);
          if (diagnosticCount++ < MAX_QUARANTINED_LOGS_PER_PASS)
            await quarantineEvmLog(
              tx,
              {
                chainKey,
                block: log.blockNumber,
                txHash: log.transactionHash,
                logIndex: log.logIndex,
                eventName: conflict.eventName,
                reason: conflict.reason,
                raw: log,
              },
              new Date(Number(timestamp) * 1000),
            );
          ignored += 1;
          continue;
        }
        const stamp = blocks.get(log.blockNumber);
        if (stamp === undefined) {
          throw new Error(`no timestamp for block ${log.blockNumber.toString()} on ${chainKey}`);
        }
        if (await this.apply(tx, log, stamp.timestamp, pairing, stamp.hash)) written += 1;
        else ignored += 1;
      }
    });
    return { written, ignored };
  }

  /**
   * Readiness from cached state, never from a network call.
   *
   * A pending reorg recovery is down because its materialized state is not safe to serve.
   */
  readiness(): ReadinessReport {
    if (this.pendingReorgRecovery)
      return {
        name: this.name,
        state: "down",
        detail:
          this.reorgRecoveryDetail ??
          "reorg recovery has not committed; indexed progress is unverified",
      };
    const progress = this.lastProgress;
    if (progress === null) {
      return {
        name: this.name,
        state: "degraded",
        detail: "has not completed a pass yet, so nothing it could be asked about is indexed",
      };
    }
    if (progress.behind > CURRENT_WITHIN_BLOCKS) {
      return {
        name: this.name,
        state: "degraded",
        detail:
          `${String(progress.behind)} blocks behind the confirmed head at block ` +
          `${progress.block.toString()}, with the chain at ${progress.head.toString()}`,
      };
    }
    const reorgNote = progress.reorgs === 0 ? "" : `, ${String(progress.reorgs)} reorgs handled`;
    return {
      name: this.name,
      state: "ready",
      detail:
        `current at block ${progress.block.toString()}, ` +
        `${String(this.options.confirmations)} confirmations behind the chain head${reorgNote}`,
    };
  }

  /**
   * One pass. Returns true when it made progress and should be run again immediately, which is how
   * a watcher starting from a deployment block months back catches up without sleeping per range.
   */
  async tick(signal: AbortSignal): Promise<boolean> {
    const { chainKey, chainId, router, db, logger, confirmations, reorgDepth } = this.options;
    const client = this.client;
    const leaseContract = router.toLowerCase();

    const lease = await acquireLease(db, {
      chainKey,
      contract: leaseContract,
      ownerId: this.ownerId,
      ttlMs: this.leaseTtlMs,
    });
    if (lease === null) {
      logger.debug(
        { chain: chainKey, router, ownerId: this.ownerId },
        "skipping evm tick; lease held by another worker",
      );
      return false;
    }

    try {
      const stored = await readCursor(db, chainKey);
      const deployment = this.resolveDeployment(stored);
      const { base, fresh, revision, previous } = deployment;
      const expectedRevision = stored?.revision ?? null;
      this.activeDeploymentRevision = revision;

      await this.confirmChain(signal);

      const head = await client.blockNumber(signal);
      // The deepest block this chain considers settled. Nothing past it is read, so nothing past it
      // can be written and then taken back.
      const finality = await this.scanLimit(head, signal);
      const confirmed = finality.boundary;

      let from = base + 1n;
      let reorgDetected = false;
      let checkpointHash: string | null = null;
      if (!fresh && stored !== null && stored.hash === null) {
        const position = stored.position;
        checkpointHash = await observeEvmRead(
          {
            telemetry: this.latencyTelemetry,
            kind: "checkpoint",
            provider: "database",
            ...(this.clock === undefined ? {} : { now: this.clock }),
            ...(this.nowMs === undefined ? {} : { nowMs: this.nowMs }),
          },
          () =>
            readEvmBlockCheckpointHash(
              db,
              { chainKey, contract: router, deploymentRevision: revision },
              position,
            ),
        );
      }
      const expectedHash = stored?.hash ?? checkpointHash;
      if (!fresh && stored !== null && expectedHash !== null) {
        const rewound = await this.checkForReorg(stored.position, expectedHash, signal);
        if (rewound !== null) {
          from = rewound;
          reorgDetected = true;
        }
      }

      if (from > confirmed) {
        // Caught up to the confirmation line. Normal, and the common case on a fast chain.
        this.lastProgress = {
          block: base,
          written: 0,
          ignored: 0,
          head,
          behind: Number(confirmed - (stored?.position ?? this.options.startBlock - 1n)),
          reorgs: this.reorgs,
          policy: this.policy,
          at: new Date(),
        };
        return false;
      }

      const rangeEnd = min(from + BigInt(this.options.logRange) - 1n, confirmed);
      const to =
        this.reorgRecoveryTarget !== null && rangeEnd > this.reorgRecoveryTarget
          ? this.reorgRecoveryTarget
          : rangeEnd;
      const fetched = await fetchEvmLogsAdaptive(
        client,
        { address: router, fromBlock: from, toBlock: to },
        signal,
        this.logTiming(),
      );
      if (
        fetched.some(
          (log) =>
            log.address.toLowerCase() !== router.toLowerCase() ||
            log.blockNumber < from ||
            log.blockNumber > to,
        )
      )
        throw new Error("provider returned logs outside the requested router or block range");
      const logs = [...fetched].sort((a, b) =>
        a.blockNumber < b.blockNumber
          ? -1
          : a.blockNumber > b.blockNumber
            ? 1
            : a.logIndex - b.logIndex,
      );

      // Block timestamps, which `getLogs` does not return and three columns need. One call per block
      // that actually has logs, plus the range end for its hash, rather than one per block in range.
      const wanted = new Set<bigint>(logs.map((log) => log.blockNumber));
      wanted.add(to);
      const blocks = await client.blocks([...wanted], signal);

      const endHash = blocks.get(to)?.hash ?? null;
      if (endHash === null) {
        // The range end vanished between the log read and the block read, which is a reorg landing
        // mid pass. Nothing is written and the next pass finds it through the cursor hash.
        logger.warn(
          { chain: chainKey, block: to.toString() },
          "the block at the end of this range disappeared mid pass, so nothing was committed",
        );
        return false;
      }
      const receipts = await this.fetchReceipts(logs, signal);
      const receiptBacking = verifyEvmLogReceipts(logs, blocks, receipts);

      let written = 0;
      let ignored = 0;
      const pairing = new ClaimPairing();
      const quarantined = this.findOrderingConflicts(
        logs.filter((log) => !log.removed && receiptBacking.get(logKey(log))?.kind === "accepted"),
      );
      let recordedQuarantines = 0;

      // One transaction for the range, the cursor advance, and the finality-policy provenance.
      // Asserting the lease inside the transaction ensures a worker whose lease expired during RPC
      // calls cannot commit stale state.
      const policyChange = await db.transaction(async (tx: Queryable) => {
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          "evm-events:" + chainKey,
        ]);
        await assertLeaseHeld(tx, {
          chainKey,
          contract: leaseContract,
          ownerId: this.ownerId,
          ttlMs: this.leaseTtlMs,
        });

        if (fresh)
          await recordEvmDeploymentRevision(tx, {
            chainKey,
            chainId,
            deploymentRevision: revision,
            contract: router,
            startBlock: this.options.startBlock,
            previousRevision: previous?.revision ?? null,
            previousContract: previous?.contract ?? null,
            previousCursor: previous?.cursor ?? null,
            previousCursorHash: previous?.hash ?? null,
          });
        if (reorgDetected) await rewindEvmEvents(tx, chainKey, leaseContract, from, revision);

        for (const log of logs) {
          throwIfAborted(signal);
          if (log.removed) {
            // viem marks a log from an orphaned block. Indexing one would record a transfer that is
            // no longer on the chain.
            ignored += 1;
            continue;
          }
          const backing = receiptBacking.get(logKey(log));
          if (backing?.kind === "rejected") {
            const stamp = blocks.get(log.blockNumber);
            if (stamp === undefined) {
              throw new Error(
                `no timestamp for receipt-rejected block ${log.blockNumber.toString()} on ${chainKey}`,
              );
            }
            const eventName = decodeRouterLog(log)?.name ?? signatureOf(log);
            // The rejection is durable even when the raw diagnostic budget is exhausted.
            await this.reject(tx, log, "receipt_mismatch", backing.reason, eventName);
            if (recordedQuarantines < MAX_QUARANTINED_LOGS_PER_PASS) {
              recordedQuarantines += 1;
              await quarantineEvmLog(
                tx,
                {
                  chainKey,
                  block: log.blockNumber,
                  txHash: log.transactionHash,
                  logIndex: log.logIndex,
                  eventName,
                  reason: backing.reason,
                  raw: log,
                  blockHash: stamp.hash,
                },
                new Date(Number(stamp.timestamp) * 1000),
              );
              logger.warn(
                {
                  chain: chainKey,
                  block: log.blockNumber.toString(),
                  txHash: log.transactionHash,
                  logIndex: log.logIndex,
                  event: eventName,
                  reason: backing.reason,
                },
                "rejected EVM log without canonical successful receipt backing",
              );
            }
            ignored += 1;
            continue;
          }
          const conflict = quarantined.get(logKey(log));
          if (conflict !== undefined) {
            const timestamp = blocks.get(log.blockNumber)?.timestamp;
            if (timestamp === undefined) {
              throw new Error(
                `no timestamp for quarantined block ${log.blockNumber.toString()} on ${chainKey}`,
              );
            }
            // The raw diagnostic is capped per pass; the durable rejection never is, so the
            // cursor advance in this transaction cannot pass the log silently.
            await this.reject(tx, log, "ordering_conflict", conflict.reason, conflict.eventName);
            if (recordedQuarantines < MAX_QUARANTINED_LOGS_PER_PASS) {
              recordedQuarantines += 1;
              await quarantineEvmLog(
                tx,
                {
                  chainKey,
                  block: log.blockNumber,
                  txHash: log.transactionHash,
                  logIndex: log.logIndex,
                  eventName: conflict.eventName,
                  reason: conflict.reason,
                  raw: log,
                },
                new Date(Number(timestamp) * 1000),
              );
            }
            if (recordedQuarantines < MAX_QUARANTINED_LOGS_PER_PASS)
              logger.warn(
                {
                  chain: chainKey,
                  block: log.blockNumber.toString(),
                  txHash: log.transactionHash,
                  logIndex: log.logIndex,
                  event: conflict.eventName,
                  reason: conflict.reason,
                },
                "quarantined EVM log with invalid lifecycle ordering",
              );
            ignored += 1;
            continue;
          }
          const stamp = blocks.get(log.blockNumber);
          if (stamp === undefined) {
            throw new Error(
              `no timestamp for block ${log.blockNumber.toString()} on ${chainKey}, which three columns need`,
            );
          }
          if (await this.apply(tx, log, stamp.timestamp, pairing, stamp.hash)) written += 1;
          else ignored += 1;
        }
        await recordEvmBlockCheckpoint(tx, {
          chainKey,
          contract: router,
          deploymentRevision: revision,
          block: to,
          hash: endHash,
          ...(reorgDetected ? { rewindFrom: from } : {}),
        });
        await writeCursor(tx, {
          chainKey,
          family: "evm",
          contract: router,
          position: to,
          observedAt: timestampOf(blocks.get(to)?.timestamp ?? null),
          // The whole reason the column exists. Without it the next pass cannot tell advancing from
          // being handed a different history.
          hash: endHash,
          expectedRevision,
          deploymentRevision: revision,
          expectedContract: stored?.contract ?? router,
          expectedDeploymentRevision: stored?.deploymentRevision ?? revision,
          allowEvmRewind: reorgDetected,
        });

        return recordEvmScanProvenance(tx, {
          chainKey,
          contract: router,
          chainId,
          fromBlock: from,
          toBlock: to,
          endBlockHash: endHash,
          headBlock: head,
          policy: this.policy,
          evidenceKind: finality.kind,
          finalizedBlock: finality.finalized?.number ?? null,
          finalizedHash: finality.finalized?.hash ?? null,
          logsWritten: written,
          logsIgnored: ignored,
          reorgDetected,
          ownerId: this.ownerId,
        });
      });

      if (reorgDetected) this.reorgs += 1;
      if (this.reorgRecoveryTarget !== null && to < this.reorgRecoveryTarget) {
        this.pendingReorgRecovery = true;
        this.reorgRecoveryDetail =
          `reorg recovery replayed through block ${to.toString()} of ` +
          `${this.reorgRecoveryTarget.toString()} from ${this.reorgRecoveryFrom?.toString() ?? "unknown"}`;
      } else {
        this.pendingReorgRecovery = false;
        this.reorgRecoveryFrom = null;
        this.reorgRecoveryTarget = null;
        this.reorgRecoveryDetail = null;
      }
      if (policyChange !== null) {
        this.recentPolicyChanges.push(policyChange);
        if (this.recentPolicyChanges.length > MAX_POLICY_CHANGES_CACHED) {
          this.recentPolicyChanges.shift();
        }
        logger.warn(
          {
            chain: chainKey,
            contract: router,
            from: from.toString(),
            to: to.toString(),
            previousConfirmations: policyChange.previousConfirmations,
            confirmations: policyChange.confirmations,
            previousReorgDepth: policyChange.previousReorgDepth,
            reorgDepth: policyChange.reorgDepth,
          },
          "evm finality policy changed across committed scans",
        );
      }

      const behind = Number(confirmed - to);
      this.lastProgress = {
        block: to,
        written,
        ignored,
        head,
        behind,
        reorgs: this.reorgs,
        policy: this.policy,
        at: new Date(),
      };
      logger.info(
        {
          chain: chainKey,
          from: from.toString(),
          to: to.toString(),
          written,
          ignored,
          behind,
          confirmations,
          reorgDepth,
        },
        "evm range indexed",
      );

      return behind > 0;
    } finally {
      if (this.options.releaseLeaseOnTick) {
        await this.release().catch(() => undefined);
      }
    }
  }

  private logTiming(): EvmLogFetchTimingOptions {
    return {
      telemetry: this.latencyTelemetry,
      ...(this.providerOption === undefined ? {} : { provider: this.providerOption }),
      ...(this.clock === undefined ? {} : { now: this.clock }),
      ...(this.nowMs === undefined ? {} : { nowMs: this.nowMs }),
    };
  }

  private resolveDeployment(stored: Awaited<ReturnType<typeof readCursor>>): {
    readonly base: bigint;
    readonly fresh: boolean;
    readonly revision: number;
    readonly previous: {
      readonly revision: number;
      readonly contract: string;
      readonly cursor: bigint;
      readonly hash: string | null;
    } | null;
  } {
    const { chainKey, router, startBlock, deploymentRevision, logger } = this.options;
    if (stored === null)
      return {
        base: startBlock - 1n,
        fresh: true,
        revision: deploymentRevision ?? 1,
        previous: null,
      };

    if (stored.contract.toLowerCase() !== router.toLowerCase()) {
      if (deploymentRevision === undefined || deploymentRevision <= stored.deploymentRevision)
        throw new Error(
          `router changed on ${chainKey}; it needs its cursor reset rather than reused without an explicit newer deployment revision`,
        );
      const nextRevision = deploymentRevision;
      logger.warn(
        {
          chain: chainKey,
          previousRouter: stored.contract,
          router,
          previousRevision: stored.deploymentRevision,
          deploymentRevision: nextRevision,
          startBlock: startBlock.toString(),
        },
        "router changed; starting a new EVM deployment revision at its activation block",
      );
      return {
        base: startBlock - 1n,
        fresh: true,
        revision: nextRevision,
        previous: {
          revision: stored.deploymentRevision,
          contract: stored.contract,
          cursor: stored.position,
          hash: stored.hash,
        },
      };
    }
    if (deploymentRevision !== undefined && deploymentRevision < stored.deploymentRevision)
      throw new Error(
        `configured deployment revision ${String(deploymentRevision)} for ${chainKey} is older than stored revision ${String(stored.deploymentRevision)}`,
      );
    if (deploymentRevision !== undefined && deploymentRevision > stored.deploymentRevision) {
      if (startBlock <= stored.position)
        throw new Error(
          "a new deployment at the same router must activate after the previous cursor",
        );
      return {
        base: startBlock - 1n,
        fresh: true,
        revision: deploymentRevision,
        previous: {
          revision: stored.deploymentRevision,
          contract: stored.contract,
          cursor: stored.position,
          hash: stored.hash,
        },
      };
    }
    return {
      base: stored.position,
      fresh: false,
      revision: stored.deploymentRevision,
      previous: null,
    };
  }

  private async scanLimit(
    head: bigint,
    signal: AbortSignal,
  ): Promise<{
    boundary: bigint;
    kind: "confirmations" | "finalized";
    finalized: { number: bigint; hash: Hex } | null;
  }> {
    const depth = head - BigInt(this.options.confirmations);
    if (this.options.finalityMode !== "finalized")
      return { boundary: depth, kind: "confirmations", finalized: null };
    let finalized: { number: bigint; hash: Hex };
    try {
      const finalizedBlock = this.client.finalizedBlock?.bind(this.client);
      if (finalizedBlock === undefined) throw new Error("finalized block tags are unsupported");
      finalized = await finalizedBlock(signal);
    } catch {
      throwIfAborted(signal);
      if (!this.options.allowFinalityFallback)
        throw new Error("finalized block evidence unavailable; depth fallback is disabled");
      this.options.logger.warn(
        { chain: this.options.chainKey },
        "using explicitly configured confirmation-depth finality fallback",
      );
      return { boundary: depth, kind: "confirmations", finalized: null };
    }
    if (
      finalized.number < 0n ||
      finalized.number > head ||
      !/^0x[0-9a-fA-F]{64}$/.test(finalized.hash)
    ) {
      throw new Error("invalid finalized block evidence");
    }
    return { boundary: min(depth, finalized.number), kind: "finalized", finalized };
  }

  /**
   * Confirm the node is the chain the deployment record claims, once per process.
   *
   * Once, not per pass, because an endpoint does not change its mind about which chain it is and
   * a call per pass would be a request per poll for an answer that never moves. It throws rather
   * than degrades: there is no useful partial behaviour available when the rows about to be
   * written would be attributed to the wrong chain.
   */
  private async confirmChain(signal: AbortSignal): Promise<void> {
    if (this.chainConfirmed) return;
    const actual = await this.client.chainId(signal);
    if (actual !== this.options.chainId) {
      throw new Error(
        `the endpoint for ${this.options.chainKey} reports chain id ${String(actual)} and the deployment record says ${String(this.options.chainId)}. ` +
          "Indexing it would file another chain's transfers under this one.",
      );
    }
    this.chainConfirmed = true;
  }

  /**
   * Confirm the cursor still sits on the block it was written for.
   *
   * Returns the block to resume from when it does not, and null when nothing has changed. The
   * retained checkpoints bound how far the watcher can verify and replay automatically.
   */
  private async checkForReorg(
    position: bigint,
    expected: string,
    signal: AbortSignal,
  ): Promise<bigint | null> {
    const { chainKey, logger, reorgDepth, confirmations } = this.options;
    const blocks = await this.client.blocks([position], signal);
    const actual = blocks.get(position)?.hash ?? null;

    if (actual !== null && actual.toLowerCase() === expected.toLowerCase()) return null;

    this.pendingReorgRecovery = true;
    this.reorgRecoveryTarget = position;
    this.reorgRecoveryDetail =
      `reorg detected at block ${position.toString()}; checking the bounded canonical history`;

    const checkpoints = await readRecentEvmBlockCheckpoints(
      this.options.db,
      {
        chainKey,
        contract: this.options.router,
        deploymentRevision: this.activeDeploymentRevision,
      },
      position,
    );
    const candidates = checkpoints.filter(
      (checkpoint) => checkpoint.block >= this.options.startBlock,
    );
    const observed = candidates.length > 0
      ? await this.client.blocks(candidates.map((checkpoint) => checkpoint.block), signal)
      : new Map<bigint, { readonly hash: string }>();
    const commonAncestor = candidates.find(
      (checkpoint) =>
        observed
          .get(checkpoint.block)
          ?.hash.toLowerCase() === checkpoint.hash.toLowerCase(),
    );
    const from = commonAncestor === undefined ? this.options.startBlock : commonAncestor.block + 1n;
    const recoveryBlocks = position >= from ? position - from + 1n : 0n;

    this.reorgRecoveryFrom = from;
    if (recoveryBlocks > MAX_AUTOMATIC_REORG_RECOVERY_BLOCKS) {
      this.reorgRecoveryDetail =
        `reorg recovery range ${from.toString()}-${position.toString()} exceeds the ` +
        `${MAX_AUTOMATIC_REORG_RECOVERY_BLOCKS.toString()}-block automatic limit; operator recovery required`;
      logger.error(
        {
          chain: chainKey,
          block: position.toString(),
          expected,
          actual,
          recoveryFrom: from.toString(),
          recoveryTo: position.toString(),
          recoveryBlocks: recoveryBlocks.toString(),
          maxAutomaticRecoveryBlocks: MAX_AUTOMATIC_REORG_RECOVERY_BLOCKS.toString(),
        },
        "deep EVM reorg exceeds bounded automatic recovery",
      );
      throw new Error(this.reorgRecoveryDetail);
    }

    this.reorgRecoveryDetail =
      `reorg recovery replaying blocks ${from.toString()}-${position.toString()} ` +
      `(${recoveryBlocks.toString()} blocks; limit ${MAX_AUTOMATIC_REORG_RECOVERY_BLOCKS.toString()})`;
    logger.error(
      {
        chain: chainKey,
        block: position.toString(),
        expected,
        actual,
        confirmations,
        reorgDepth,
        recoveryFrom: from.toString(),
        recoveryTo: position.toString(),
        recoveryBlocks: recoveryBlocks.toString(),
        maxAutomaticRecoveryBlocks: MAX_AUTOMATIC_REORG_RECOVERY_BLOCKS.toString(),
      },
      "EVM reorg detected; replaying the bounded range from the last verified checkpoint",
    );
    return from;
  }

  private async fetchReceipts(
    logs: readonly RawEvmLog[],
    signal: AbortSignal,
  ): Promise<Map<string, EvmReceipt>> {
    const wanted = new Map<string, Hex>();
    for (const log of logs) {
      if (log.removed) continue;
      const key = log.transactionHash.toLowerCase();
      if (!wanted.has(key)) wanted.set(key, log.transactionHash);
    }
    if (wanted.size === 0) return new Map();
    const { client } = this.options;
    const hashes = [...wanted.values()];
    const found = new Map<string, EvmReceipt>();
    const record = (key: string, receipt: EvmReceipt | null | undefined): void => {
      if (receipt === null || receipt === undefined) return;
      found.set(key, receipt);
    };
    if (client.receipts !== undefined) {
      const result = await client.receipts(hashes, signal);
      const normalized = new Map<string, EvmReceipt>();
      for (const [hash, receipt] of result) normalized.set(hash.toLowerCase(), receipt);
      for (const [key, original] of wanted)
        record(key, normalized.get(key) ?? result.get(original));
      return found;
    }
    const readOne = client.receipt?.bind(client) ?? client.transactionReceipt?.bind(client);
    if (readOne === undefined)
      throw new Error("EVM client does not provide canonical transaction receipt evidence");
    const results = await Promise.all(
      [...wanted].map(async ([key, hash]) => ({
        key,
        receipt: await readOne(hash, signal),
      })),
    );
    for (const { key, receipt } of results) record(key, receipt);
    return found;
  }

  private async apply(
    tx: Queryable,
    log: RawEvmLog,
    timestamp: bigint,
    pairing: ClaimPairing,
    blockHash: Hex,
  ): Promise<boolean> {
    const { chainKey, router, logger } = this.options;
    const decoded = decodeRouterLog(log);
    if (decoded === null) {
      const signature = signatureOf(log);
      if (!this.reportedUnknown.has(signature) && this.reportedUnknown.size < 64) {
        this.reportedUnknown.add(signature);
        logger.warn(
          { chain: chainKey, signature },
          "the router emitted an event signature this build does not know; it is running ahead of the indexer",
        );
      }
      await quarantineEvmLog(
        tx,
        {
          chainKey,
          block: log.blockNumber,
          txHash: log.transactionHash,
          logIndex: log.logIndex,
          eventName: signature.slice(0, 200),
          reason: "unsupported_signature_or_payload",
          raw: log,
          blockHash,
        },
        new Date(Number(timestamp) * 1000),
      );
      await this.reject(tx, log, "unknown_event", "unsupported signature", signature);
      return false;
    }

    const digest = createHash("sha256").update(log.data).update(log.topics.join("|")).digest("hex");
    const key = [chainKey, router, log.blockNumber.toString(), log.transactionHash, log.logIndex];
    // Raw identity first, kept apart from the rows it materializes. A replay resolves to the same
    // source event; a different payload at the same position is evidence, never a replacement.
    const source = await recordSourceEvent(tx, {
      ...this.sourceOf(log),
      eventKind: decoded.name,
      payloadDigest: digest,
    });
    if (source.kind === "conflict") {
      logger.warn(
        {
          chain: chainKey,
          block: log.blockNumber.toString(),
          logIndex: log.logIndex,
          originalDigest: source.originalDigest,
          incomingDigest: source.incomingDigest,
        },
        "an EVM log arrived with a different payload at an already recorded source position; keeping the original",
      );
      return false;
    }
    const evidence = await tx.query(
      `SELECT digest FROM evm_applied_event
      WHERE chain_key=$1 AND contract=$2 AND block_number=$3 AND tx_hash=$4 AND log_index=$5`,
      key,
    );
    // A duplicate parked event still establishes pairing context for a newly decoded BridgeIn.
    if (decoded.name === "ClaimParked") {
      const args = decoded.args;
      if (
        typeof args.route !== "number" ||
        typeof args.sourceChain !== "string" ||
        typeof args.sourceNonce !== "bigint" ||
        typeof args.id !== "bigint"
      )
        throw new Error("invalid parked claim identity");
      pairing.note(
        ClaimPairing.key(
          log.blockNumber,
          log.transactionHash,
          args.route,
          args.sourceChain,
          args.sourceNonce,
        ),
        args.id,
      );
    }
    if (evidence.rows[0]) {
      if (evidence.rows[0].digest !== digest)
        throw new Error("conflicting canonical EVM event identity");
      return false;
    }
    const at: Position = {
      chainKey,
      router,
      block: log.blockNumber,
      txHash: log.transactionHash,
      // Unlike Soroban, which orders events within a transaction instead.
      logIndex: log.logIndex,
      observedAt: new Date(Number(timestamp) * 1000),
      sourceEventId: source.id,
    };

    await tx.query("SAVEPOINT evm_log_decode");
    let applied;
    try {
      applied = await applyRouterLog(tx, at, decoded, pairing);
      await tx.query("RELEASE SAVEPOINT evm_log_decode");
    } catch (error) {
      if (!(error instanceof LogShapeError)) throw error;
      await tx.query("ROLLBACK TO SAVEPOINT evm_log_decode");
      await tx.query("RELEASE SAVEPOINT evm_log_decode");
      await quarantineEvmLog(
        tx,
        {
          chainKey,
          block: log.blockNumber,
          txHash: log.transactionHash,
          logIndex: log.logIndex,
          eventName: decoded.name,
          reason: "unsupported_payload",
          raw: log,
          blockHash,
        },
        at.observedAt,
      );
      await this.reject(tx, log, "unsupported_payload", error.name, decoded.name);
      return false;
    }
    if (applied.kind === "unmatched") {
      // A settlement for a row this indexer never saw created, which means the creating log is
      // before the start block. Inventing a row from a settlement would record a claim with no
      // origin and a created_at nobody knows.
      logger.warn(
        { chain: chainKey, what: applied.what, block: log.blockNumber.toString() },
        "settlement for something this indexer never saw created",
      );
      return false;
    }
    if (applied.kind === "written") {
      await tx.query(
        `INSERT INTO evm_applied_event
      (chain_key,contract,block_number,tx_hash,log_index,digest) VALUES($1,$2,$3,$4,$5,$6)`,
        [...key, digest],
      );
      await reconcileIngestionRejection(tx, this.sourceOf(log));
    }
    return applied.kind === "written";
  }

  private sourceOf(log: RawEvmLog): IngestionSource {
    return {
      chainKey: this.options.chainKey,
      family: "evm",
      contract: this.options.router.toLowerCase(),
      deploymentRevision: this.activeDeploymentRevision,
      block: log.blockNumber,
      txHash: log.transactionHash,
      position: log.logIndex,
    };
  }

  /** Durable, uncapped evidence written in the transaction that advances past the log. */
  private async reject(
    tx: Queryable,
    log: RawEvmLog,
    errorClass: IngestionErrorClass,
    detail: string,
    eventName: string,
  ): Promise<void> {
    await recordIngestionRejection(tx, {
      ...this.sourceOf(log),
      errorClass,
      detail,
      payload: { event: eventName.slice(0, 200) },
    });
  }

  private findOrderingConflicts(logs: readonly RawEvmLog[]): Map<string, OrderingConflict> {
    const groups = new Map<string, { log: RawEvmLog; name: string }[]>();
    const conflicts = new Map<string, OrderingConflict>();
    for (const log of logs) {
      if (log.removed) continue;
      const decoded = decodeRouterLog(log);
      if (decoded?.name !== "ClaimParked" && decoded?.name !== "BridgeIn") continue;
      const route = decoded.args.route;
      const sourceChain = decoded.args.sourceChain;
      const sourceNonce = decoded.args.sourceNonce;
      const key = `${log.blockNumber}|${log.transactionHash}|${String(route)}|${String(sourceChain)}|${String(sourceNonce)}`;
      const group = groups.get(key) ?? [];
      group.push({ log, name: decoded.name });
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      const parked = group.filter((entry) => entry.name === "ClaimParked");
      const inbound = group.filter((entry) => entry.name === "BridgeIn");
      if (
        parked.length > 1 ||
        inbound.length > 1 ||
        (parked[0] && inbound[0] && parked[0].log.logIndex >= inbound[0].log.logIndex)
      ) {
        for (const entry of group)
          conflicts.set(logKey(entry.log), {
            eventName: entry.name,
            reason: "duplicate or reversed claim/delivery lifecycle ordering",
          });
      }
    }

    // Every conflicting log is excluded even after the diagnostic recording budget is exhausted.
    return conflicts;
  }
}

interface OrderingConflict {
  readonly eventName: string;
  readonly reason: string;
}

function logKey(log: Pick<RawEvmLog, "blockNumber" | "transactionHash" | "logIndex">): string {
  return `${log.blockNumber.toString()}|${log.transactionHash.toLowerCase()}|${String(log.logIndex)}`;
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function timestampOf(seconds: bigint | null): Date | null {
  return seconds === null ? null : new Date(Number(seconds) * 1000);
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException("backfill cancelled", "AbortError");
}
