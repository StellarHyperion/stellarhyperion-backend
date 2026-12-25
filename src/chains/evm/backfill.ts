import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { Hex } from "viem";
import type { Transactional } from "../../db/pool.js";
import { bigintOf, text, textOrNull } from "../../db/rows.js";
import type { EvmWatchConfig } from "../../config/config.js";
import { EvmWatcher } from "./watcher.js";
import { viemClient, type EvmClient } from "./client.js";
import {
  EvmReadTelemetry,
  type EvmProviderCategory,
  type EvmProviderReadTelemetrySnapshot,
} from "./telemetry.js";

export * from "./telemetry.js";

export type BackfillState = "queued" | "running" | "cancelled" | "completed" | "failed";
export interface BackfillProgress {
  readonly id: string;
  readonly owner: string;
  readonly chain: string;
  readonly from: string;
  readonly to: string;
  readonly next: string;
  readonly written: string;
  readonly ignored: string;
  readonly state: BackfillState;
  readonly error: string | null;
}
export const MAX_BACKFILL_BLOCKS = 100_000n;
export const EVM_BACKFILL_PLAN_SCHEMA_VERSION = 1 as const;
export const EVM_BACKFILL_PLAN_KIND = "evm-backfill-plan" as const;
export type EvmBackfillFinalityMode = "confirmations" | "finalized";

/** Portable, versioned description of a planned bounded EVM historical range. */
export interface EvmBackfillPlanManifest {
  readonly schemaVersion: typeof EVM_BACKFILL_PLAN_SCHEMA_VERSION;
  readonly kind: typeof EVM_BACKFILL_PLAN_KIND;
  readonly chain: {
    readonly key: string;
    readonly chainId: number;
  };
  readonly deployment: {
    readonly routerAddress: string;
    readonly startBlock: string;
    readonly deploymentRevision: number;
  };
  readonly range: {
    readonly fromBlock: string;
    readonly toBlock: string;
    readonly inclusive: true;
    readonly blockCount: string;
  };
  readonly finality: {
    readonly mode: EvmBackfillFinalityMode;
    readonly confirmations: number;
    readonly allowFallback: boolean;
    readonly reorgDepth: number;
  };
}

/** Result of validating an imported manifest without creating a job or reading RPC. */
export interface EvmBackfillPlanPreview {
  readonly manifest: EvmBackfillPlanManifest;
  readonly chain: string;
  readonly chainId: number;
  readonly routerAddress: string;
  readonly deploymentRevision: number;
  readonly from: string;
  readonly to: string;
  readonly next: string;
  readonly inclusive: true;
  readonly blockCount: string;
  readonly pageSize: number;
  readonly pageCount: number;
  readonly finality: EvmBackfillPlanManifest["finality"];
  readonly executes: false;
  readonly pressure: "small" | "moderate" | "high";
}

/** Bounded read-only neighborhood lookup around one transaction, without scanning logs. */
export interface PreviewNeighborhoodOptions {
  readonly radius?: bigint;
  readonly signal?: AbortSignal;
}

export interface BackfillPreviewPlan {
  readonly mode: "read_only_preview";
  readonly chain: string;
  readonly routerAddress: Hex;
  readonly txHash: Hex;
  readonly receiptBlock: string;
  readonly deploymentStartBlock: string;
  readonly radius: string;
  readonly from: string;
  readonly to: string;
  readonly blockCount: string;
  readonly executed: false;
  readonly noOp: boolean;
  readonly exclusions: readonly {
    readonly reason: "deployment_birth" | "confirmed_head" | "deployment_retirement";
    readonly from: string;
    readonly to: string;
  }[];
  readonly pressure: "small" | "moderate" | "high";
}

const DEFAULT_NEIGHBORHOOD_RADIUS = 10n;
const MAX_BACKFILL_BLOCK = (1n << 64n) - 2n;
const DECIMAL_BLOCK = /^(0|[1-9]\d{0,19})$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function validateBackfillRange(config: EvmWatchConfig, from: bigint, to: bigint): void {
  if (
    from < config.startBlock ||
    to < from ||
    to - from + 1n > MAX_BACKFILL_BLOCKS ||
    to > MAX_BACKFILL_BLOCK
  )
    throw new Error("backfill requires a configured deployment and a bounded historical range");
}

function finalityOf(config: EvmWatchConfig): EvmBackfillPlanManifest["finality"] {
  const mode = config.finalityMode ?? "confirmations";
  const allowFallback = config.allowFinalityFallback ?? false;
  if (
    !Number.isSafeInteger(config.confirmations) ||
    config.confirmations < 0 ||
    !Number.isSafeInteger(config.reorgDepth) ||
    config.reorgDepth < 0
  )
    throw new Error("backfill plan requires valid finality assumptions");
  return {
    mode,
    confirmations: config.confirmations,
    allowFallback,
    reorgDepth: config.reorgDepth,
  };
}

function deploymentRevisionOf(config: EvmWatchConfig): number {
  const revision = config.deploymentRevision ?? 1;
  if (!Number.isSafeInteger(revision) || revision < 1)
    throw new Error("backfill plan requires a valid deployment revision");
  return revision;
}

export function createEvmBackfillPlanManifest(
  config: EvmWatchConfig,
  from: bigint,
  to: bigint,
): EvmBackfillPlanManifest {
  validateBackfillRange(config, from, to);
  if (
    !config.chain.trim() ||
    !Number.isSafeInteger(config.chainId) ||
    config.chainId < 1 ||
    !ADDRESS.test(config.routerAddress) ||
    config.startBlock < 0n
  )
    throw new Error("backfill plan requires a valid configured deployment");
  return {
    schemaVersion: EVM_BACKFILL_PLAN_SCHEMA_VERSION,
    kind: EVM_BACKFILL_PLAN_KIND,
    chain: { key: config.chain, chainId: config.chainId },
    deployment: {
      routerAddress: config.routerAddress,
      startBlock: config.startBlock.toString(),
      deploymentRevision: deploymentRevisionOf(config),
    },
    range: {
      fromBlock: from.toString(),
      toBlock: to.toString(),
      inclusive: true,
      blockCount: (to - from + 1n).toString(),
    },
    finality: finalityOf(config),
  };
}

export function buildEvmBackfillPlanManifest(
  configs: readonly EvmWatchConfig[],
  chain: string,
  from: bigint,
  to: bigint,
): EvmBackfillPlanManifest {
  const config = configs.find((entry) => entry.chain === chain);
  if (!config)
    throw new Error("backfill requires a configured deployment and a bounded historical range");
  return createEvmBackfillPlanManifest(config, from, to);
}

function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  for (const key of keys) if (!(key in value)) throw new Error(`${label} is missing field ${key}`);
  for (const key of Object.keys(value))
    if (!keys.includes(key)) throw new Error(`${label} has unexpected field ${key}`);
}

function blockNumberOf(value: unknown, label: string): string {
  if (typeof value !== "string" || !DECIMAL_BLOCK.test(value))
    throw new Error(`${label} must be a decimal block number`);
  if (BigInt(value) > MAX_BACKFILL_BLOCK)
    throw new Error(`${label} is outside the supported block range`);
  return value;
}

function nonNegativeIntegerOf(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw new Error(`${label} must be a non-negative integer`);
  return value as number;
}

/** Validate and normalize a manifest object or JSON string. */
export function parseEvmBackfillPlanManifest(input: unknown): EvmBackfillPlanManifest {
  let value: unknown = input;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error("backfill plan manifest is not valid JSON");
    }
  }
  const root = recordOf(value, "backfill plan manifest");
  exactKeys(
    root,
    ["schemaVersion", "kind", "chain", "deployment", "range", "finality"],
    "backfill plan manifest",
  );
  if (root.schemaVersion !== EVM_BACKFILL_PLAN_SCHEMA_VERSION)
    throw new Error("unsupported backfill plan manifest schema version");
  if (root.kind !== EVM_BACKFILL_PLAN_KIND)
    throw new Error("unsupported backfill plan manifest kind");

  const chain = recordOf(root.chain, "backfill plan chain");
  exactKeys(chain, ["key", "chainId"], "backfill plan chain");
  const chainKey = chain.key;
  const chainId = chain.chainId;
  if (
    typeof chainKey !== "string" ||
    !chainKey.trim() ||
    typeof chainId !== "number" ||
    !Number.isSafeInteger(chainId) ||
    chainId < 1
  )
    throw new Error("backfill plan chain is invalid");

  const deployment = recordOf(root.deployment, "backfill plan deployment");
  exactKeys(
    deployment,
    ["routerAddress", "startBlock", "deploymentRevision"],
    "backfill plan deployment",
  );
  if (typeof deployment.routerAddress !== "string" || !ADDRESS.test(deployment.routerAddress))
    throw new Error("backfill plan deployment router address is invalid");
  const startBlock = blockNumberOf(deployment.startBlock, "backfill plan deployment startBlock");
  const deploymentRevision = nonNegativeIntegerOf(
    deployment.deploymentRevision,
    "backfill plan deployment revision",
  );
  if (deploymentRevision < 1) throw new Error("backfill plan deployment revision must be positive");

  const range = recordOf(root.range, "backfill plan range");
  exactKeys(range, ["fromBlock", "toBlock", "inclusive", "blockCount"], "backfill plan range");
  if (range.inclusive !== true) throw new Error("backfill plan range must be inclusive");
  const fromBlock = blockNumberOf(range.fromBlock, "backfill plan fromBlock");
  const toBlock = blockNumberOf(range.toBlock, "backfill plan toBlock");
  const from = BigInt(fromBlock);
  const to = BigInt(toBlock);
  if (to < from || to - from + 1n > MAX_BACKFILL_BLOCKS)
    throw new Error("backfill plan range is not bounded");
  if (range.blockCount !== (to - from + 1n).toString())
    throw new Error("backfill plan blockCount does not match its inclusive range");

  const finality = recordOf(root.finality, "backfill plan finality");
  exactKeys(
    finality,
    ["mode", "confirmations", "allowFallback", "reorgDepth"],
    "backfill plan finality",
  );
  const mode = finality.mode;
  if (mode !== "confirmations" && mode !== "finalized")
    throw new Error("backfill plan finality mode is invalid");
  const confirmations = nonNegativeIntegerOf(finality.confirmations, "backfill plan confirmations");
  const allowFallback = finality.allowFallback;
  if (typeof allowFallback !== "boolean")
    throw new Error("backfill plan allowFallback must be a boolean");
  const reorgDepth = nonNegativeIntegerOf(finality.reorgDepth, "backfill plan reorgDepth");

  return {
    schemaVersion: EVM_BACKFILL_PLAN_SCHEMA_VERSION,
    kind: EVM_BACKFILL_PLAN_KIND,
    chain: { key: chainKey, chainId },
    deployment: {
      routerAddress: deployment.routerAddress,
      startBlock,
      deploymentRevision,
    },
    range: {
      fromBlock,
      toBlock,
      inclusive: true,
      blockCount: range.blockCount,
    },
    finality: {
      mode,
      confirmations,
      allowFallback,
      reorgDepth,
    },
  };
}

export function serializeEvmBackfillPlanManifest(input: unknown): string {
  return `${JSON.stringify(parseEvmBackfillPlanManifest(input), null, 2)}\n`;
}

/**
 * Validate an imported manifest against the local deployment and return the range preview.
 * This intentionally performs no database, file, or RPC work and never creates a job.
 */
export function previewEvmBackfillPlanManifest(
  input: unknown,
  configs: readonly EvmWatchConfig[],
): EvmBackfillPlanPreview {
  const manifest = parseEvmBackfillPlanManifest(input);
  const config = configs.find((entry) => entry.chain === manifest.chain.key);
  if (config?.chainId !== manifest.chain.chainId)
    throw new Error("backfill plan chain does not match a configured deployment");
  if (
    config.routerAddress.toLowerCase() !== manifest.deployment.routerAddress.toLowerCase() ||
    config.startBlock.toString() !== manifest.deployment.startBlock ||
    deploymentRevisionOf(config) !== manifest.deployment.deploymentRevision
  )
    throw new Error("backfill plan deployment does not match the configured deployment");
  if (JSON.stringify(finalityOf(config)) !== JSON.stringify(manifest.finality))
    throw new Error("backfill plan finality assumptions do not match the configured deployment");
  if (!Number.isSafeInteger(config.logRange) || config.logRange < 1)
    throw new Error("backfill plan requires a valid configured log range");
  const from = BigInt(manifest.range.fromBlock);
  const to = BigInt(manifest.range.toBlock);
  validateBackfillRange(config, from, to);
  const blockCount = to - from + 1n;
  const logRange = BigInt(config.logRange);
  return {
    manifest,
    chain: manifest.chain.key,
    chainId: manifest.chain.chainId,
    routerAddress: manifest.deployment.routerAddress,
    deploymentRevision: manifest.deployment.deploymentRevision,
    from: manifest.range.fromBlock,
    to: manifest.range.toBlock,
    next: manifest.range.fromBlock,
    inclusive: true,
    blockCount: blockCount.toString(),
    pageSize: config.logRange,
    pageCount: Number((blockCount + logRange - 1n) / logRange),
    finality: manifest.finality,
    executes: false,
    pressure: blockCount <= logRange ? "small" : blockCount <= logRange * 10n ? "moderate" : "high",
  };
}

export const EVM_BACKFILL_PLAN_MANIFEST_VERSION = EVM_BACKFILL_PLAN_SCHEMA_VERSION;
export type BackfillPlanManifest = EvmBackfillPlanManifest;

// Short aliases for operator tooling and callers that omit the chain prefix.
export const createBackfillPlanManifest = createEvmBackfillPlanManifest;
export const buildBackfillPlanManifest = buildEvmBackfillPlanManifest;
export const parseBackfillPlanManifest = parseEvmBackfillPlanManifest;
export const exportBackfillPlanManifest = serializeEvmBackfillPlanManifest;
export const serializeBackfillPlanManifest = serializeEvmBackfillPlanManifest;
export const previewBackfillPlanManifest = previewEvmBackfillPlanManifest;
export const importBackfillPlanManifest = previewEvmBackfillPlanManifest;
function progress(row: Record<string, unknown> | undefined): BackfillProgress {
  if (!row) throw new Error("backfill not found or currently owned by another worker");
  const state = text(row, "state");
  if (!["queued", "running", "cancelled", "completed", "failed"].includes(state))
    throw new Error("invalid backfill state");
  return {
    id: text(row, "id"),
    owner: text(row, "owner"),
    chain: text(row, "chain_key"),
    from: text(row, "from_block"),
    to: text(row, "to_block"),
    next: text(row, "next_block"),
    written: text(row, "written"),
    ignored: text(row, "ignored"),
    state: state as BackfillState,
    error: textOrNull(row, "error"),
  };
}

export interface EvmBackfillManagerOptions {
  readonly clientFactory?: (config: EvmWatchConfig) => EvmClient;
  readonly telemetry?: EvmReadTelemetry;
  readonly readTelemetry?: EvmReadTelemetry;
  readonly provider?: EvmProviderCategory;
  readonly providerCategory?: EvmProviderCategory;
  readonly now?: () => number;
  readonly clock?: () => number;
  readonly nowMs?: () => number;
}

export type EvmBackfillTelemetryOptions = EvmBackfillManagerOptions;

/** Mutation methods are local operator commands. Public HTTP exposes only bounded reads. */
export class EvmBackfillManager {
  private readonly configs: readonly EvmWatchConfig[];
  private readonly db: Transactional;
  private readonly logger: Logger;
  private readonly clientFactory: (config: EvmWatchConfig) => EvmClient;
  private readonly latencyTelemetry: EvmReadTelemetry;
  private readonly providerOption: EvmProviderCategory | undefined;
  private readonly clock: (() => number) | undefined;
  private readonly nowMs: (() => number) | undefined;

  constructor(
    configs: readonly EvmWatchConfig[],
    db: Transactional,
    logger: Logger,
    clientFactoryOrOptions?: ((config: EvmWatchConfig) => EvmClient) | EvmBackfillManagerOptions,
    telemetryOrOptions?: EvmReadTelemetry | EvmBackfillManagerOptions,
  ) {
    this.configs = configs;
    this.db = db;
    this.logger = logger;
    let options: EvmBackfillManagerOptions;
    if (typeof clientFactoryOrOptions === "function") {
      options =
        telemetryOrOptions instanceof EvmReadTelemetry
          ? { clientFactory: clientFactoryOrOptions, telemetry: telemetryOrOptions }
          : { clientFactory: clientFactoryOrOptions, ...(telemetryOrOptions ?? {}) };
    } else if (clientFactoryOrOptions !== undefined) {
      options = clientFactoryOrOptions;
    } else if (telemetryOrOptions instanceof EvmReadTelemetry) {
      options = { telemetry: telemetryOrOptions };
    } else {
      options = telemetryOrOptions ?? {};
    }
    const telemetry = options.telemetry ?? options.readTelemetry ?? new EvmReadTelemetry();
    this.latencyTelemetry = telemetry;
    this.providerOption = options.provider ?? options.providerCategory;
    this.clock = options.now ?? options.clock;
    this.nowMs = options.nowMs;
    this.clientFactory =
      options.clientFactory ??
      ((config) =>
        viemClient(config.rpcUrls, {
          logger: this.logger,
          telemetry,
          ...(this.providerOption === undefined ? {} : { provider: this.providerOption }),
          ...(this.clock === undefined ? {} : { now: this.clock }),
          ...(this.nowMs === undefined ? {} : { nowMs: this.nowMs }),
        }));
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

  /** Build a portable manifest for a planned range without touching the database. */
  plan(chain: string, from: bigint, to: bigint): EvmBackfillPlanManifest {
    return buildEvmBackfillPlanManifest(this.configs, chain, from, to);
  }
  /** Serialize a planned range as a versioned, portable JSON manifest. */
  exportPlan(chain: string, from: bigint, to: bigint): string {
    return serializeEvmBackfillPlanManifest(this.plan(chain, from, to));
  }
  /** Preview an imported manifest against local configuration without creating a job. */
  previewPlan(input: unknown): EvmBackfillPlanPreview {
    return previewEvmBackfillPlanManifest(input, this.configs);
  }
  importPlan(input: unknown): EvmBackfillPlanPreview {
    return this.previewPlan(input);
  }
  async start(owner: string, chain: string, from: bigint, to: bigint): Promise<BackfillProgress> {
    const config = this.configs.find((entry) => entry.chain === chain);
    if (!config)
      throw new Error("backfill requires a configured deployment and a bounded historical range");
    validateBackfillRange(config, from, to);
    if (!owner.trim() || owner.length > 200)
      throw new Error("owner must contain 1 to 200 characters");
    return this.db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('evm-backfill-jobs', 0))");
      const { rows: active } = await tx.query(
        "SELECT count(*)::text AS count FROM evm_backfill_job WHERE state IN ('queued','running')",
      );
      if (bigintOf(active[0] ?? {}, "count") >= 100n)
        throw new Error("active backfill limit reached");
      const { rows } = await tx.query(
        `INSERT INTO evm_backfill_job(id, owner, chain_key, contract, from_block, to_block, next_block, state)
        VALUES ($1,$2,$3,$4,$5,$6,$5,'queued') RETURNING *`,
        [randomUUID(), owner.trim(), chain, config.routerAddress, from.toString(), to.toString()],
      );
      await tx.query(`DELETE FROM evm_backfill_job WHERE id IN (
        SELECT id FROM evm_backfill_job WHERE state IN ('completed','cancelled','failed')
        ORDER BY created_at DESC, id OFFSET 1000)`);
      return progress(rows[0]);
    });
  }
  async list(owner?: string): Promise<readonly BackfillProgress[]> {
    const { rows } = await this.db.query(
      "SELECT * FROM evm_backfill_job WHERE ($1::text IS NULL OR owner = $1) ORDER BY created_at DESC, id LIMIT 100",
      [owner ?? null],
    );
    return rows.map(progress);
  }
  async get(id: string): Promise<BackfillProgress | null> {
    const { rows } = await this.db.query("SELECT * FROM evm_backfill_job WHERE id = $1", [id]);
    return rows[0] ? progress(rows[0]) : null;
  }

  /**
   * Build a read-only backfill plan from a transaction receipt neighborhood intersected with the
   * configured deployment activation and confirmed head. Never executes a scan or writes to DB.
   */
  async previewFromTransaction(
    chain: string,
    txHash: Hex,
    options: PreviewNeighborhoodOptions = {},
  ): Promise<BackfillPreviewPlan> {
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
      throw new Error("transaction hash must be a 32-byte 0x-prefixed hex string");
    }
    const config = this.configs.find((entry) => entry.chain === chain);
    if (!config) {
      throw new Error("backfill preview requires a configured deployment");
    }
    const radius = options.radius ?? DEFAULT_NEIGHBORHOOD_RADIUS;
    if (radius < 0n || radius * 2n + 1n > MAX_BACKFILL_BLOCKS) {
      throw new Error("backfill preview radius must produce a bounded window");
    }
    const client = this.clientFactory(config);
    if (typeof client.transactionReceipt !== "function") {
      throw new Error("EVM client does not support transaction receipt lookups");
    }
    const receipt = await client.transactionReceipt(txHash, options.signal);
    if (receipt === null) {
      throw new Error("transaction receipt not found");
    }

    const rawFrom = receipt.blockNumber > radius ? receipt.blockNumber - radius : 0n;
    const rawTo = receipt.blockNumber + radius;
    const head = await client.blockNumber(options.signal);
    const confirmations = BigInt(config.confirmations);
    const confirmedHead = head >= confirmations ? head - confirmations : 0n;
    const from = rawFrom < config.startBlock ? config.startBlock : rawFrom;
    const to = rawTo < confirmedHead ? rawTo : confirmedHead;
    const exclusions: Array<BackfillPreviewPlan["exclusions"][number]> = [];
    if (rawTo < config.startBlock) {
      exclusions.push({
        reason: "deployment_birth",
        from: rawFrom.toString(),
        to: rawTo.toString(),
      });
    }
    if (rawTo > confirmedHead) {
      exclusions.push({
        reason: "confirmed_head",
        from: (confirmedHead + 1n).toString(),
        to: rawTo.toString(),
      });
    }
    if (rawTo < config.startBlock || to < from) {
      return {
        mode: "read_only_preview",
        chain: config.chain,
        routerAddress: config.routerAddress,
        txHash: receipt.transactionHash,
        receiptBlock: receipt.blockNumber.toString(),
        deploymentStartBlock: config.startBlock.toString(),
        radius: radius.toString(),
        from: rawTo < config.startBlock ? config.startBlock.toString() : from.toString(),
        to: rawTo < config.startBlock ? rawTo.toString() : to.toString(),
        blockCount: "0",
        executed: false,
        noOp: true,
        exclusions,
        pressure: "small",
      };
    }
    const blockCount = to - from + 1n;
    if (blockCount > MAX_BACKFILL_BLOCKS || to > (1n << 64n) - 2n) {
      throw new Error("backfill preview exceeds bounded historical range");
    }

    return {
      mode: "read_only_preview",
      chain: config.chain,
      routerAddress: config.routerAddress,
      txHash: receipt.transactionHash,
      receiptBlock: receipt.blockNumber.toString(),
      deploymentStartBlock: config.startBlock.toString(),
      radius: radius.toString(),
      from: from.toString(),
      to: to.toString(),
      blockCount: blockCount.toString(),
      executed: false,
      noOp: false,
      exclusions,
      pressure:
        blockCount <= BigInt(config.logRange)
          ? "small"
          : blockCount <= BigInt(config.logRange) * 10n
            ? "moderate"
            : "high",
    };
  }
  async cancel(id: string, owner: string): Promise<BackfillProgress> {
    const { rows } = await this.db.query(
      `UPDATE evm_backfill_job SET
      state = CASE WHEN state IN ('queued','running') THEN 'cancelled' ELSE state END,
      updated_at = now() WHERE id = $1 AND owner = $2 RETURNING *`,
      [id, owner],
    );
    return progress(rows[0]);
  }
  async resume(id: string, owner: string, signal: AbortSignal): Promise<BackfillProgress> {
    await this.db.query(
      "UPDATE evm_backfill_job SET state = 'queued', error = NULL WHERE id = $1 AND owner = $2 AND state IN ('failed','cancelled')",
      [id, owner],
    );
    return this.run(id, owner, signal);
  }
  async run(id: string, owner: string, signal: AbortSignal): Promise<BackfillProgress> {
    const cancelled = () => signal.aborted;
    const ownership = { claimed: false };
    try {
      while (!signal.aborted) {
        ownership.claimed = false;
        const result = await this.db.transaction(async (tx) => {
          const { rows } = await tx.query(
            "SELECT * FROM evm_backfill_job WHERE id = $1 AND owner = $2 FOR UPDATE SKIP LOCKED",
            [id, owner],
          );
          const row = rows[0];
          if (!row) throw new Error("backfill currently owned by another worker");
          const current = progress(row);
          ownership.claimed = true;
          if (current.state === "cancelled" || current.state === "completed") return current;
          const config = this.configs.find((entry) => entry.chain === current.chain);
          if (config?.routerAddress.toLowerCase() !== text(row, "contract").toLowerCase())
            throw new Error("backfill deployment changed; operator review required");
          const next = BigInt(current.next);
          const to = BigInt(current.to);
          const end =
            next + BigInt(config.logRange) - 1n < to ? next + BigInt(config.logRange) - 1n : to;
          const pageDb: Transactional = {
            query: (query, params) => tx.query(query, params),
            transaction: (work) => work(tx),
          };
          const watcher = new EvmWatcher({
            chainKey: config.chain,
            router: config.routerAddress,
            chainId: config.chainId,
            startBlock: config.startBlock,
            confirmations: config.confirmations,
            reorgDepth: config.reorgDepth,
            logRange: config.logRange,
            client: this.clientFactory(config),
            db: pageDb,
            logger: this.logger,
            telemetry: this.latencyTelemetry,
            ...(this.providerOption === undefined ? {} : { provider: this.providerOption }),
            ...(this.clock === undefined ? {} : { now: this.clock }),
            ...(this.nowMs === undefined ? {} : { nowMs: this.nowMs }),
          });
          const applied = await watcher.backfillRange(next, end, signal);
          if (signal.aborted) throw new DOMException("cancelled", "AbortError");
          const { rows: updated } = await tx.query(
            `UPDATE evm_backfill_job SET next_block = $2,
            written = written + $3, ignored = ignored + $4, state = $5, error = NULL, updated_at = now()
            WHERE id = $1 RETURNING *`,
            [
              id,
              (end + 1n).toString(),
              applied.written,
              applied.ignored,
              end === to ? "completed" : "running",
            ],
          );
          return progress(updated[0]);
        });
        if (result.state === "cancelled" || result.state === "completed") return result;
      }
      return await this.cancel(id, owner);
    } catch (error) {
      if (!ownership.claimed) throw error;
      const { rows } = await this.db.query(
        `UPDATE evm_backfill_job SET state = $3, error = $4, updated_at = now()
        WHERE id = $1 AND owner = $2 AND state NOT IN ('completed','cancelled') RETURNING *`,
        [
          id,
          owner,
          cancelled() ? "cancelled" : "failed",
          signal.aborted
            ? null
            : "Historical range could not be verified. Review the deployment and provider before resuming.",
        ],
      );
      if (rows[0]) return progress(rows[0]);
      const current = await this.get(id);
      if (current?.owner !== owner) throw new Error("backfill unavailable");
      return current;
    }
  }
}
