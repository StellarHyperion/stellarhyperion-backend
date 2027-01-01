/**
 * The whole configuration, assembled once at startup and passed down by hand.
 *
 * No singleton, no module level mutable state, no `process.env` read anywhere below this file.
 * Everything that needs configuration takes it as an argument, which is what makes the watchers
 * testable without a process environment and what stops a second watcher in the same process
 * from quietly sharing the first one's cursor.
 *
 * Router addresses, token decimals and start heights come out of the deployment record the
 * contracts repo writes, validated by `parseDeploymentSet` from `@hyperion/protocol` rather than
 * cast. That is the point of the shared package: there is one description of where Hyperion is
 * deployed, one validator for it, and the backend is not allowed its own opinion.
 */
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { EXPECTED_SCHEMA_VERSION } from "../db/schema.js";
import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";

import type {
  Chain,
  ChainKey,
  DeploymentSet,
  Hex,
  NetworkMode,
  EvmTokenDeployment,
  StellarTokenDeployment,
} from "@hyperion/protocol";
import {
  CHAINS,
  DeploymentFormatError,
  IRIS_API,
  chainsFor,
  isChainKey,
  isEvmChain,
  isEvmDeployment,
  isStellarChain,
  isStellarDeployment,
  parseDeploymentSet,
  RAIL_CONTRACTS,
  RouteKind,
} from "@hyperion/protocol";

import type { EnumSpec, VarSpec } from "./env.js";
import { EnvReader } from "./env.js";
import { resolveBuildRevision } from "./build-revision.js";
import {
  DEFAULT_LANE_FRESHNESS_TARGET,
  type FreshnessSloConfig,
  type LaneFreshnessTarget,
} from "../runtime/freshness.js";
import {
  inferDeploymentMode,
  resolveReadinessPolicy,
  type DependencyPolicy,
  type DeploymentMode,
  type ReadinessDependencyPolicies,
} from "../runtime/readiness.js";

/**
 * Axelar's status API, per network.
 *
 * Named here and nowhere else because, unlike Circle's Iris, there is no entry for it in the
 * shared registry. If one is ever added there, this should be deleted rather than kept in step.
 */
const AXELARSCAN_API: Readonly<Record<NetworkMode, string>> = {
  mainnet: "https://api.gmp.axelarscan.io",
  testnet: "https://testnet.api.gmp.axelarscan.io",
};

export type NodeEnv = "development" | "test" | "production";
export type DeploymentEnvironment = "development" | "preview" | "production";
export type DatabaseRole = "read-only" | "read-write";
export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
export type DestinationVerificationChain = "sepolia" | "base-sepolia" | "arc-testnet";

const DESTINATION_VERIFICATION_CHAINS: readonly DestinationVerificationChain[] = [
  "sepolia",
  "base-sepolia",
  "arc-testnet",
];
const MAX_DESTINATION_RPC_ENDPOINTS = 3;

export function isDestinationVerificationChain(
  chain: ChainKey,
): chain is DestinationVerificationChain {
  return DESTINATION_VERIFICATION_CHAINS.some((supported) => supported === chain);
}

/** Everything the Soroban watcher needs. One instance, because there is one Stellar per network. */
export interface StellarWatchConfig {
  readonly chain: ChainKey;
  readonly rpcUrl: string;
  /** Explicitly configured historical event provider URL for bounded backfill (#30). */
  readonly historicalRpcUrl?: string | null;
  readonly networkPassphrase: string;
  /** The router contract id, from the deployment record. */
  readonly routerContractId: string;
  /** The ledger the router was deployed in. Nothing before it can mention the router. */
  readonly startLedger: number;
  readonly pageSize: number;
  readonly pollIntervalMs: number;
}

/** Everything the EVM watcher needs, per chain. */
export interface EvmWatchConfig {
  readonly chain: ChainKey;
  readonly chainId: number;
  readonly rpcUrl: string;
  readonly rpcUrls: readonly string[];
  readonly routerAddress: Hex;
  /** The block the router was deployed in, from the deployment record. */
  readonly startBlock: bigint;
  readonly deploymentRevision?: number;
  /** From the chain registry. How many blocks before a log is believed. */
  readonly confirmations: number;
  readonly finalityMode?: "confirmations" | "finalized";
  readonly allowFinalityFallback?: boolean;
  /** How far back to wind the cursor when a reorg is found below the confirmation depth. */
  readonly reorgDepth: number;
  readonly logRange: number;
  readonly pollIntervalMs: number;
}

/** Everything the rail status pollers need. One per rail that has a status API. */
export interface RailsConfig {
  readonly enabled: boolean;
  /** Circle's Iris, from the shared registry unless overridden. */
  readonly irisUrl: string;
  readonly axelarUrl: string;
  readonly pollIntervalMs: number;
  readonly batchSize: number;
  readonly providerConcurrency: number;
  readonly destinationRpcConcurrency: number;
  readonly recheckAfterMs: number;
  readonly maxCheckFailures: number;
}

export interface IndexerConfig {
  readonly enabled: boolean;
  /** Null when the deployment record has no Stellar side for this network yet. */
  readonly stellar: StellarWatchConfig | null;
  readonly evm: readonly EvmWatchConfig[];
}

export interface KeeperConfig {
  readonly enabled: boolean;
  readonly pollIntervalMs: number;
  readonly concurrency: number;
  readonly stellarSecret: string | null;
  readonly stellarSecrets: readonly string[];
  readonly activeSigner: string | null;
  readonly paused: boolean;
  readonly dailyCapStroops: string;
  readonly ledgerCapStroops: string;
  readonly ledgerWindowLedgers: number;
  readonly overrideStroops: string | null;
  readonly overrideReason: string | null;
}

export type ConfigSource = "default" | "env" | "deployment";

export interface ConfigProvenanceEntry {
  readonly name: string;
  readonly source: ConfigSource;
  readonly value: string;
  readonly conflict?: string;
  /** Diagnostic-only entries never affect the effective public digest. */
  readonly effective?: boolean;
}

export type ConfigProvenanceReport = readonly ConfigProvenanceEntry[] & {
  readonly digest?: string;
  readonly configDigest?: string;
  readonly provenance?: readonly ConfigProvenanceEntry[];
};

export interface AppConfig {
  readonly nodeEnv: NodeEnv;
  readonly deploymentEnvironment: DeploymentEnvironment;
  readonly databaseEnvironment: DeploymentEnvironment;
  readonly databaseRole: DatabaseRole;
  readonly logLevel: LogLevel;
  readonly http: { readonly host: string; readonly port: number };
  /** This process's own connection: the writer for indexer, rail and keeper work. */
  readonly databaseUrl: string;
  /**
   * The connection the public API reads through. `API_DATABASE_URL` when set; otherwise
   * `databaseUrl`. In an API-only process the two are the same read-only credential.
   */
  readonly apiDatabaseUrl: string;
  readonly redisUrl: string;
  readonly network: NetworkMode;
  readonly deploymentsFile: string;
  readonly deployments: DeploymentSet;
  readonly activeProviderLanes: readonly ActiveProviderLane[];
  /** Destination-only RPCs; independent of EVM watcher and router deployment settings. */
  readonly destinationVerification: {
    readonly evmRpcUrls: Readonly<Record<DestinationVerificationChain, readonly string[]>>;
  };
  readonly indexer: IndexerConfig;
  readonly rails: RailsConfig;
  readonly keeper: KeeperConfig;
  readonly deploymentMode: DeploymentMode;
  readonly readinessPolicy: ReadinessDependencyPolicies;
  readonly freshnessSlo: FreshnessSloConfig;
  readonly shutdownTimeoutMs: number;
  readonly schemaVersion: string;
  /** Public hexadecimal build revision, or "unknown" for local builds without release metadata. */
  readonly buildRevision: string;
  /** Days to retain unreferenced, non-canonical CCTP proof records before bounded pruning. */
  readonly cctpProofRetentionDays: number;
  readonly catchUpBudgetMs: number;
  readonly catchUpEnabled: boolean;
  readonly indexerLeaseTtlMs: number;
  readonly indexerLeaseOwnerId: string;
  readonly configDigest: string;
  readonly configProvenance: ConfigProvenanceReport;
}

export interface ActiveProviderLane {
  readonly route: "cctp" | "axelar-its";
  readonly destination: DestinationVerificationChain;
}

/** Injected so the unit suite can hand over a record without touching a disk or a process. */
export interface LoadOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly readFile?: (path: string) => string;
  /** Relative paths in `HYPERION_DEPLOYMENTS_FILE` resolve against this. */
  readonly cwd?: string;
}

const NODE_ENV: EnumSpec<NodeEnv> = {
  name: "NODE_ENV",
  kind: "enum",
  required: false,
  fallback: "development",
  choices: ["development", "production", "test"],
  printable: true,
  purpose: "Changes log formatting and nothing else. Behaviour is identical across all three.",
};

const VERCEL_ENV: EnumSpec<DeploymentEnvironment> = {
  name: "VERCEL_ENV",
  kind: "enum",
  required: false,
  fallback: "development",
  choices: ["development", "preview", "production"],
  printable: true,
  purpose:
    "Identifies the hosting environment. A preview must use a preview database, never the production database.",
};

const DATABASE_ENVIRONMENT: EnumSpec<DeploymentEnvironment> = {
  name: "HYPERION_DATABASE_ENV",
  kind: "enum",
  required: false,
  printable: true,
  choices: ["development", "preview", "production"],
  purpose:
    "Identifies which isolated database this credential belongs to. Required outside local development.",
};

const DATABASE_ROLE: EnumSpec<DatabaseRole> = {
  name: "HYPERION_DATABASE_ROLE",
  kind: "enum",
  required: false,
  printable: true,
  choices: ["read-only", "read-write"],
  purpose:
    "Declares whether this process may write. API-only deployments must use read-only credentials.",
};

const LOG_LEVEL: EnumSpec<LogLevel> = {
  name: "LOG_LEVEL",
  kind: "enum",
  required: false,
  fallback: "info",
  choices: ["trace", "debug", "info", "warn", "error", "fatal"],
  printable: true,
  purpose: "The floor for pino. debug prints every RPC page the watchers read.",
};

const HTTP_HOST: VarSpec = {
  name: "HTTP_HOST",
  kind: "string",
  required: false,
  fallback: "127.0.0.1",
  printable: true,
  purpose: "What the API binds to. Loopback by default, 0.0.0.0 inside a container.",
};

const HTTP_PORT: VarSpec = {
  name: "HTTP_PORT",
  kind: "integer",
  required: false,
  fallback: "8080",
  min: 1,
  max: 65_535,
  printable: true,
  purpose: "The port the API listens on.",
};

const DATABASE_URL: VarSpec = {
  name: "DATABASE_URL",
  kind: "url",
  protocols: ["postgres", "postgresql"],
  required: true,
  printable: false,
  purpose: "Postgres connection string. docker compose publishes one on 127.0.0.1:5433.",
};

const API_DATABASE_URL: VarSpec = {
  name: "API_DATABASE_URL",
  kind: "url",
  protocols: ["postgres", "postgresql"],
  required: false,
  printable: false,
  purpose:
    "Least-privilege read-only Postgres credential for the public API. Must differ from DATABASE_URL when indexer, rail or keeper writes are enabled.",
};

const REDIS_URL: VarSpec = {
  name: "REDIS_URL",
  kind: "url",
  protocols: ["redis", "rediss"],
  required: true,
  printable: false,
  purpose: "Redis connection for enabled keeper queues.",
};

const HYPERION_NETWORK: EnumSpec<NetworkMode> = {
  name: "HYPERION_NETWORK",
  kind: "enum",
  required: true,
  choices: ["mainnet", "testnet"],
  printable: true,
  purpose:
    "Which half of the chain registry is in play. A deployment record naming a chain from the other half is refused rather than watched.",
};

const DEPLOYMENTS_FILE: VarSpec = {
  name: "HYPERION_DEPLOYMENTS_FILE",
  kind: "string",
  required: true,
  printable: true,
  purpose:
    "Path to the deployment record the contracts repo writes. Router addresses and start heights come from it, so the watchers never guess where to begin.",
};

const DEPLOYMENT_REVISION: VarSpec = {
  name: "DEPLOYMENT_REVISION",
  kind: "string",
  required: false,
  printable: false,
  purpose: "Optional expected deployment commit; it does not select different deployment bytes.",
};

const INDEXER_ENABLED: VarSpec = {
  name: "INDEXER_ENABLED",
  kind: "boolean",
  required: false,
  fallback: "true",
  printable: true,
  purpose: "False runs the API without the watchers, which is what a second replica wants.",
};

const RAILS_ENABLED: VarSpec = {
  name: "RAILS_ENABLED",
  kind: "boolean",
  required: false,
  fallback: "true",
  printable: true,
  purpose:
    "False runs the watchers without the rail status pollers. The chains still answer; the part of a transfer that lives only in a rail's API stops being refreshed.",
};

const IRIS_API_URL: VarSpec = {
  name: "IRIS_API_URL",
  kind: "url",
  protocols: ["http", "https"],
  required: false,
  printable: true,
  purpose:
    "Circle's attestation API. Defaults to the chain registry's entry for this network, which is the sandbox on testnet.",
};

const AXELAR_API_URL: VarSpec = {
  name: "AXELAR_API_URL",
  kind: "url",
  protocols: ["http", "https"],
  required: false,
  printable: true,
  purpose:
    "Axelar's GMP status API. Defaults to axelarscan for this network. Unlike Iris there is no entry for it in the shared registry, so this is the only place it is named.",
};

const RAIL_POLL_INTERVAL_MS: VarSpec = {
  name: "RAIL_POLL_INTERVAL_MS",
  kind: "integer",
  required: false,
  fallback: "15000",
  min: 1_000,
  printable: true,
  purpose:
    "How often each rail is asked about the transfers waiting on it. Attestations take tens of seconds at best, so polling faster mostly asks for the same answer.",
};

const RAIL_BATCH_SIZE: VarSpec = {
  name: "RAIL_BATCH_SIZE",
  kind: "integer",
  required: false,
  fallback: "20",
  min: 1,
  max: 200,
  printable: true,
  purpose:
    "Transfers looked up per pass. Circle blocks every request for five minutes past forty a second, so this stays well under it even at the fastest interval.",
};

const RAIL_PROVIDER_CONCURRENCY: VarSpec = {
  name: "RAIL_PROVIDER_CONCURRENCY",
  kind: "integer",
  required: false,
  fallback: "4",
  min: 1,
  max: 200,
  printable: true,
  purpose: "Maximum concurrent status lookups against the same rail provider.",
};

const RAIL_DESTINATION_RPC_CONCURRENCY: VarSpec = {
  name: "RAIL_DESTINATION_RPC_CONCURRENCY",
  kind: "integer",
  required: false,
  fallback: "2",
  min: 1,
  max: 200,
  printable: true,
  purpose: "Maximum concurrent delivery-proof checks against each destination RPC.",
};

const RAIL_RECHECK_AFTER_MS: VarSpec = {
  name: "RAIL_RECHECK_AFTER_MS",
  kind: "integer",
  required: false,
  fallback: "10000",
  min: 0,
  printable: true,
  purpose:
    "The soonest a transfer is asked about again. Without it one stuck transfer at the front of the queue is re-checked every pass and the rest never get a turn.",
};

const RAIL_MAX_CHECK_FAILURES: VarSpec = {
  name: "RAIL_MAX_CHECK_FAILURES",
  kind: "integer",
  required: false,
  fallback: "10",
  min: 1,
  printable: true,
  purpose:
    "Consecutive failures before the queue stops offering a transfer. Per transfer, not per rail: one unanswerable transfer must not back off the whole rail.",
};

const CCTP_PROOF_RETENTION_DAYS: VarSpec = {
  name: "CCTP_PROOF_RETENTION_DAYS",
  kind: "integer",
  required: false,
  fallback: "365",
  min: 1,
  max: 36500,
  printable: true,
  purpose:
    "Days to retain unreferenced orphaned or superseded CCTP proof records; canonical delivery evidence is never pruned.",
};

const KEEPER_ENABLED: VarSpec = {
  name: "KEEPER_ENABLED",
  kind: "boolean",
  required: false,
  fallback: "true",
  printable: true,
  purpose: "Runs the BullMQ keeper jobs: TTL bumps and claim settlement.",
};

const KEEPER_POLL_INTERVAL_MS: VarSpec = {
  name: "KEEPER_POLL_INTERVAL_MS",
  kind: "integer",
  required: false,
  fallback: "30000",
  min: 5000,
  printable: true,
  purpose: "How often the keeper checks for state to push forward.",
};

const KEEPER_CONCURRENCY: VarSpec = {
  name: "KEEPER_CONCURRENCY",
  kind: "integer",
  required: false,
  fallback: "2",
  min: 1,
  max: 10,
  printable: true,
  purpose: "Max concurrent jobs the keeper runs.",
};

const KEEPER_PAUSED: VarSpec = {
  name: "KEEPER_PAUSED",
  kind: "boolean",
  required: false,
  fallback: "false",
  printable: true,
  purpose: "Stops signed keeper maintenance without changing claim state.",
};

const KEEPER_DAILY_CAP_STROOPS: VarSpec = {
  name: "KEEPER_DAILY_CAP_STROOPS",
  kind: "string",
  required: false,
  fallback: "1000000",
  printable: true,
  purpose: "Maximum reserved Stellar transaction fees per signer and UTC day, in stroops.",
};

const KEEPER_LEDGER_CAP_STROOPS: VarSpec = {
  name: "KEEPER_LEDGER_CAP_STROOPS",
  kind: "string",
  required: false,
  fallback: "100000",
  printable: true,
  purpose: "Maximum reserved Stellar transaction fees per signer and ledger window, in stroops.",
};

const KEEPER_LEDGER_WINDOW_LEDGERS: VarSpec = {
  name: "KEEPER_LEDGER_WINDOW_LEDGERS",
  kind: "integer",
  required: false,
  fallback: "17280",
  min: 1,
  max: 2_147_483_647,
  printable: true,
  purpose: "Number of ledger sequences in each keeper spending window.",
};

const KEEPER_SPENDING_OVERRIDE_STROOPS: VarSpec = {
  name: "KEEPER_SPENDING_OVERRIDE_STROOPS",
  kind: "string",
  required: false,
  printable: true,
  purpose: "Explicitly replaces both keeper spending caps, in stroops; requires an audit reason.",
};

const KEEPER_SPENDING_OVERRIDE_REASON: VarSpec = {
  name: "KEEPER_SPENDING_OVERRIDE_REASON",
  kind: "string",
  required: false,
  printable: false,
  purpose: "Operator reason required when overriding the keeper spending caps.",
};

const KEEPER_STELLAR_SECRET: VarSpec = {
  name: "KEEPER_STELLAR_SECRET",
  kind: "string",
  required: false,
  printable: false,
  purpose:
    "Secret key for submitting Stellar keep_alive and claim transactions. Optional; runs dry-run when absent.",
};

const KEEPER_STELLAR_SECRETS: VarSpec = {
  name: "KEEPER_STELLAR_SECRETS",
  kind: "string",
  required: false,
  printable: false,
  purpose: "Comma-separated Stellar signer secrets used for safe signer rotation.",
};

const KEEPER_STELLAR_ACTIVE_SIGNER: VarSpec = {
  name: "KEEPER_STELLAR_ACTIVE_SIGNER",
  kind: "string",
  required: false,
  printable: true,
  purpose: "Public key of the funded signer to use after pending submissions are reconciled.",
};

const SHUTDOWN_TIMEOUT_MS: VarSpec = {
  name: "SHUTDOWN_TIMEOUT_MS",
  kind: "integer",
  required: false,
  fallback: "10000",
  min: 100,
  printable: true,
  purpose: "How long shutdown waits for in-flight work before it stops waiting.",
};

const SCHEMA_VERSION: VarSpec = {
  name: "SCHEMA_VERSION",
  kind: "string",
  required: false,
  fallback: EXPECTED_SCHEMA_VERSION,
  printable: true,
  purpose: "Expected shipped migration version; an override cannot weaken schema admission.",
};
const CATCH_UP_BUDGET_MS: VarSpec = {
  name: "CATCH_UP_BUDGET_MS",
  kind: "integer",
  required: false,
  fallback: "120000",
  min: 1000,
  max: 3600000,
  printable: true,
  purpose:
    "Total budget for explicit scheduled catch-up mode; continuous servers have no lifetime limit.",
};
const CATCH_UP_ENABLED: VarSpec = {
  name: "CATCH_UP_ENABLED",
  kind: "boolean",
  required: false,
  fallback: "false",
  printable: true,
  purpose:
    "Run bounded source-scan and proof-polling stages then drain instead of serving continuously.",
};
const INDEXER_LEASE_TTL_MS: VarSpec = {
  name: "INDEXER_LEASE_TTL_MS",
  kind: "integer",
  required: false,
  fallback: "30000",
  min: 5000,
  max: 300000,
  printable: true,
  purpose: "TTL for the existing cursor ownership lease, fenced inside each write transaction.",
};
const INDEXER_LEASE_OWNER_ID: VarSpec = {
  name: "INDEXER_LEASE_OWNER_ID",
  kind: "string",
  required: false,
  fallback: "",
  printable: true,
  purpose: "Replica ownership prefix; each worker also has a unique identity.",
};

const DEPLOYMENT_MODE: EnumSpec<DeploymentMode> = {
  name: "DEPLOYMENT_MODE",
  kind: "enum",
  required: false,
  choices: ["all-in-one", "api-only", "indexer-only", "keeper-only", "custom"],
  printable: true,
  purpose: "Explicit process role used to resolve required versus optional readiness dependencies.",
};

const POLICY_CHOICES: readonly DependencyPolicy[] = ["required", "optional", "disabled"];

const READINESS_DB_POLICY: EnumSpec<DependencyPolicy> = {
  name: "READINESS_DB_POLICY",
  kind: "enum",
  required: false,
  choices: POLICY_CHOICES,
  printable: true,
  purpose: "Readiness policy override for database dependency (required, optional, disabled).",
};

const READINESS_INDEXER_POLICY: EnumSpec<DependencyPolicy> = {
  name: "READINESS_INDEXER_POLICY",
  kind: "enum",
  required: false,
  choices: POLICY_CHOICES,
  printable: true,
  purpose: "Readiness policy override for indexer dependency (required, optional, disabled).",
};

const READINESS_RAILS_POLICY: EnumSpec<DependencyPolicy> = {
  name: "READINESS_RAILS_POLICY",
  kind: "enum",
  required: false,
  choices: POLICY_CHOICES,
  printable: true,
  purpose: "Readiness policy override for rail pollers dependency (required, optional, disabled).",
};

const READINESS_KEEPER_POLICY: EnumSpec<DependencyPolicy> = {
  name: "READINESS_KEEPER_POLICY",
  kind: "enum",
  required: false,
  choices: POLICY_CHOICES,
  printable: true,
  purpose: "Readiness policy override for keeper/Redis dependency (required, optional, disabled).",
};

const FRESHNESS_MAX_SCAN_LAG_MS: VarSpec = {
  name: "FRESHNESS_MAX_SCAN_LAG_MS",
  kind: "integer",
  required: false,
  fallback: String(DEFAULT_LANE_FRESHNESS_TARGET.maxSourceScanLagMs),
  min: 1_000,
  printable: true,
  purpose: "Default source scan lag SLO target in milliseconds.",
};

const FRESHNESS_MAX_PROOF_BACKLOG_COUNT: VarSpec = {
  name: "FRESHNESS_MAX_PROOF_BACKLOG_COUNT",
  kind: "integer",
  required: false,
  fallback: String(DEFAULT_LANE_FRESHNESS_TARGET.maxProofBacklogCount),
  min: 0,
  printable: true,
  purpose: "Default maximum unsettled destination proof backlog count per lane.",
};

const FRESHNESS_MAX_PROOF_BACKLOG_AGE_MS: VarSpec = {
  name: "FRESHNESS_MAX_PROOF_BACKLOG_AGE_MS",
  kind: "integer",
  required: false,
  fallback: String(DEFAULT_LANE_FRESHNESS_TARGET.maxProofBacklogAgeMs),
  min: 1_000,
  printable: true,
  purpose: "Default maximum age in milliseconds of oldest pending destination proof per lane.",
};

const FRESHNESS_LANE_TARGETS: VarSpec = {
  name: "FRESHNESS_LANE_TARGETS",
  kind: "string",
  required: false,
  printable: true,
  purpose:
    "Optional JSON object mapping '<origin>-><dest>' or '<chain>' to per-lane freshness SLO overrides.",
};

const STELLAR_RPC_URL: VarSpec = {
  name: "STELLAR_RPC_URL",
  kind: "url",
  protocols: ["http", "https"],
  required: false,
  printable: true,
  purpose:
    "Soroban RPC. Defaults to the chain registry endpoint, which is public and will rate limit you under real load.",
};

const STELLAR_HISTORICAL_RPC_URL: VarSpec = {
  name: "STELLAR_HISTORICAL_RPC_URL",
  kind: "url",
  protocols: ["http", "https"],
  required: false,
  printable: false,
  purpose:
    "Explicitly configured historical Soroban event provider URL for bounded backfill of retention gaps.",
};

const STELLAR_START_LEDGER: VarSpec = {
  name: "STELLAR_START_LEDGER",
  kind: "integer",
  required: false,
  min: 1,
  printable: true,
  purpose:
    "Overrides the start ledger for a fresh Stellar cursor. The deployment record's deployedAt.ledger is written when the deploy script finishes, which on the live testnet record is later than the router's own first event, so an operator needs a way to wind the start back without redeploying. Ignored once a cursor exists.",
};

const STELLAR_EVENT_PAGE_SIZE: VarSpec = {
  name: "STELLAR_EVENT_PAGE_SIZE",
  kind: "integer",
  required: false,
  fallback: "200",
  min: 1,
  max: 10_000,
  printable: true,
  purpose: "Events per getEvents page. One page is one database transaction.",
};

const STELLAR_POLL_INTERVAL_MS: VarSpec = {
  name: "STELLAR_POLL_INTERVAL_MS",
  kind: "integer",
  required: false,
  fallback: "5000",
  min: 250,
  printable: true,
  purpose: "Ledgers close in about five seconds, so polling faster mostly asks for nothing.",
};

const EVM_POLL_INTERVAL_MS: VarSpec = {
  name: "EVM_POLL_INTERVAL_MS",
  kind: "integer",
  required: false,
  fallback: "4000",
  min: 250,
  printable: true,
  purpose: "How often each EVM chain is polled for new logs.",
};

const EVM_FINALITY_MODE: EnumSpec<"confirmations" | "finalized"> = {
  name: "EVM_FINALITY_MODE",
  kind: "enum",
  required: false,
  fallback: "confirmations",
  printable: true,
  choices: ["confirmations", "finalized"],
  purpose: "Use configured confirmation depth or explicit finalized-block evidence for EVM scans.",
};
const EVM_FINALITY_ALLOW_FALLBACK: VarSpec = {
  name: "EVM_FINALITY_ALLOW_FALLBACK",
  kind: "boolean",
  required: false,
  fallback: "false",
  printable: true,
  purpose:
    "Explicitly permit confirmation-depth fallback when finalized-block tags are unavailable. Defaults to false.",
};

const EVM_LOG_RANGE: VarSpec = {
  name: "EVM_LOG_RANGE",
  kind: "integer",
  required: false,
  fallback: "2000",
  min: 1,
  printable: true,
  purpose: "Blocks per getLogs call. Public endpoints reject wide ranges.",
};

const EVM_REORG_DEPTH: VarSpec = {
  name: "EVM_REORG_DEPTH_BLOCKS",
  kind: "integer",
  required: false,
  min: 1,
  printable: true,
  purpose:
    "How far back the cursor winds when a reorg is found below the confirmation depth. Not a re-read on every pass: ordinary passes trust the cursor, because nothing past the confirmation line is indexed in the first place. Defaults per chain to that chain's own confirmations from the registry.",
};

/** `base-sepolia` becomes `BASE_SEPOLIA`, which is what an override variable is named after. */
export function envSuffixFor(chain: ChainKey): string {
  return chain.toUpperCase().replaceAll("-", "_");
}

function evmDeploymentRevisionSpec(chain: ChainKey): VarSpec {
  return {
    name: `EVM_DEPLOYMENT_REVISION_${envSuffixFor(chain)}`,
    kind: "integer",
    required: false,
    fallback: "1",
    min: 1,
    max: 2147483647,
    printable: true,
    purpose:
      "Monotonic EVM router activation revision; increase explicitly when changing router deployments.",
  };
}

function rpcOverrideSpec(chain: ChainKey): VarSpec {
  return {
    name: `EVM_RPC_URL_${envSuffixFor(chain)}`,
    kind: "url",
    // A node address typed without a scheme, "sepolia-node:8545", parses as a URL whose protocol
    // is "sepolia-node:". Saying which schemes are acceptable is what catches it here instead of
    // inside viem on the first request.
    protocols: ["http", "https"],
    required: false,
    printable: true,
    purpose: `RPC endpoint for ${CHAINS[chain].name}. Defaults to the chain registry entry.`,
  };
}

function rpcUrlsOverrideSpec(chain: ChainKey): VarSpec {
  return {
    name: `EVM_RPC_URLS_${envSuffixFor(chain)}`,
    kind: "url",
    protocols: ["http", "https"],
    required: false,
    printable: true,
    purpose: `RPC endpoints for ${CHAINS[chain].name}, comma-separated. Defaults to EVM_RPC_URL_${envSuffixFor(chain)} or the chain registry entry.`,
  };
}

function destinationRpcUrlsOverrideSpec(chain: DestinationVerificationChain): VarSpec {
  return {
    name: `EVM_DELIVERY_RPC_URLS_${envSuffixFor(chain)}`,
    kind: "url",
    protocols: ["http", "https"],
    required: false,
    printable: true,
    purpose: `Destination-verification RPC endpoints for ${CHAINS[chain].name}, comma-separated. Defaults to the chain registry entry.`,
  };
}

const STATIC_CONFIG_ENV_SPECS: readonly VarSpec[] = [
  NODE_ENV,
  VERCEL_ENV,
  DATABASE_ENVIRONMENT,
  DATABASE_ROLE,
  LOG_LEVEL,
  HTTP_HOST,
  HTTP_PORT,
  DATABASE_URL,
  API_DATABASE_URL,
  REDIS_URL,
  HYPERION_NETWORK,
  DEPLOYMENTS_FILE,
  DEPLOYMENT_REVISION,
  INDEXER_ENABLED,
  RAILS_ENABLED,
  IRIS_API_URL,
  AXELAR_API_URL,
  RAIL_POLL_INTERVAL_MS,
  RAIL_BATCH_SIZE,
  RAIL_PROVIDER_CONCURRENCY,
  RAIL_DESTINATION_RPC_CONCURRENCY,
  RAIL_RECHECK_AFTER_MS,
  RAIL_MAX_CHECK_FAILURES,
  CCTP_PROOF_RETENTION_DAYS,
  KEEPER_ENABLED,
  KEEPER_POLL_INTERVAL_MS,
  KEEPER_CONCURRENCY,
  KEEPER_PAUSED,
  KEEPER_DAILY_CAP_STROOPS,
  KEEPER_LEDGER_CAP_STROOPS,
  KEEPER_LEDGER_WINDOW_LEDGERS,
  KEEPER_SPENDING_OVERRIDE_STROOPS,
  KEEPER_SPENDING_OVERRIDE_REASON,
  KEEPER_STELLAR_SECRET,
  KEEPER_STELLAR_SECRETS,
  KEEPER_STELLAR_ACTIVE_SIGNER,
  SHUTDOWN_TIMEOUT_MS,
  SCHEMA_VERSION,
  CATCH_UP_BUDGET_MS,
  CATCH_UP_ENABLED,
  INDEXER_LEASE_TTL_MS,
  INDEXER_LEASE_OWNER_ID,
  DEPLOYMENT_MODE,
  READINESS_DB_POLICY,
  READINESS_INDEXER_POLICY,
  READINESS_RAILS_POLICY,
  READINESS_KEEPER_POLICY,
  FRESHNESS_MAX_SCAN_LAG_MS,
  FRESHNESS_MAX_PROOF_BACKLOG_COUNT,
  FRESHNESS_MAX_PROOF_BACKLOG_AGE_MS,
  FRESHNESS_LANE_TARGETS,
  STELLAR_RPC_URL,
  STELLAR_HISTORICAL_RPC_URL,
  STELLAR_START_LEDGER,
  STELLAR_EVENT_PAGE_SIZE,
  STELLAR_POLL_INTERVAL_MS,
  EVM_POLL_INTERVAL_MS,
  EVM_FINALITY_MODE,
  EVM_FINALITY_ALLOW_FALLBACK,
  EVM_LOG_RANGE,
  EVM_REORG_DEPTH,
];

/** Every environment variable name `loadConfig` parses, including per-chain overrides. */
export function configEnvNames(): ReadonlySet<string> {
  const names = new Set(STATIC_CONFIG_ENV_SPECS.map((spec) => spec.name));
  for (const key of Object.keys(CHAINS) as ChainKey[]) {
    if (!isEvmChain(CHAINS[key])) continue;
    names.add(evmDeploymentRevisionSpec(key).name);
    names.add(rpcOverrideSpec(key).name);
    names.add(rpcUrlsOverrideSpec(key).name);
  }
  for (const chain of DESTINATION_VERIFICATION_CHAINS) {
    names.add(destinationRpcUrlsOverrideSpec(chain).name);
  }
  return names;
}

/**
 * Read the environment and the deployment record, or explain why not.
 *
 * Throws `ConfigError` listing every variable that needs attention. Deliberately the only place
 * in the process that reads `process.env`.
 */
export function loadConfig(options: LoadOptions = {}): AppConfig {
  const env = options.env ?? process.env;
  const read = options.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const cwd = options.cwd ?? process.cwd();
  const reader = new EnvReader(env);

  const nodeEnv = reader.choice(NODE_ENV);
  const deploymentEnvironment = reader.choice({
    ...VERCEL_ENV,
    fallback: nodeEnv === "production" ? "production" : "development",
  });
  const logLevel = reader.choice(LOG_LEVEL);
  const host = reader.string(HTTP_HOST);
  const port = reader.integer(HTTP_PORT);
  // Whether any writer is enabled decides which credential is required. A scratch reader answers
  // that here, so faults keep their order; `reader` still reports a malformed flag below.
  const probe = new EnvReader(env);
  const writesRequested =
    probe.boolean(INDEXER_ENABLED) || probe.boolean(KEEPER_ENABLED) || probe.boolean(RAILS_ENABLED);
  // An API-only process needs only the read-only API credential, so the writer credential never
  // has to be present where the public API runs. Every other process needs DATABASE_URL.
  const primaryDatabaseUrl = reader.url({
    ...DATABASE_URL,
    required: writesRequested || !reader.has(API_DATABASE_URL.name),
  });
  const apiDatabaseOnly = reader.url(API_DATABASE_URL);
  const keeperEnabled = reader.boolean(KEEPER_ENABLED);
  const redisUrl = reader.url({ ...REDIS_URL, required: keeperEnabled });
  const network = reader.choice(HYPERION_NETWORK);
  const deploymentsPath = reader.string(DEPLOYMENTS_FILE);
  const indexerEnabled = reader.boolean(INDEXER_ENABLED);
  const databaseEnvironment = reader.choice({
    ...DATABASE_ENVIRONMENT,
    required: deploymentEnvironment !== "development",
    fallback: deploymentEnvironment,
  });
  const railsEnabled = reader.boolean(RAILS_ENABLED);
  const writes = indexerEnabled || keeperEnabled || railsEnabled;
  const databaseUrl = writes ? primaryDatabaseUrl : apiDatabaseOnly || primaryDatabaseUrl;
  const apiDatabaseUrl = apiDatabaseOnly || databaseUrl;
  if (writes && apiDatabaseOnly.length > 0 && apiDatabaseOnly === primaryDatabaseUrl) {
    reader.reject(
      API_DATABASE_URL,
      "is the same credential as DATABASE_URL; the public API needs its own read-only role while writers are enabled",
    );
  }
  const expectedDatabaseRole: DatabaseRole = writes ? "read-write" : "read-only";
  const databaseRole = reader.choice({ ...DATABASE_ROLE, fallback: expectedDatabaseRole });
  if (deploymentEnvironment !== "development" && databaseEnvironment !== deploymentEnvironment) {
    reader.reject(
      DATABASE_ENVIRONMENT,
      `is ${databaseEnvironment}, but VERCEL_ENV is ${deploymentEnvironment}; use a separate database credential for each environment`,
    );
  }
  if (databaseRole !== expectedDatabaseRole) {
    reader.reject(
      DATABASE_ROLE,
      `is ${databaseRole}, but this process requires ${expectedDatabaseRole} access because ${writes ? "indexer, rail or keeper writes are enabled" : "it is API-only"}`,
    );
  }
  const shutdownTimeoutMs = reader.integer(SHUTDOWN_TIMEOUT_MS);
  const schemaVersion = reader.string(SCHEMA_VERSION);
  const buildRevision = resolveBuildRevision(env);
  if (schemaVersion !== EXPECTED_SCHEMA_VERSION)
    reader.reject(SCHEMA_VERSION, "must match this build's shipped migration version");
  const catchUpBudgetMs = reader.integer(CATCH_UP_BUDGET_MS);
  const catchUpEnabled = reader.boolean(CATCH_UP_ENABLED);
  const indexerLeaseTtlMs = reader.integer(INDEXER_LEASE_TTL_MS);
  const cctpProofRetentionDays = reader.integer(CCTP_PROOF_RETENTION_DAYS);
  const indexerLeaseOwnerId =
    reader.string(INDEXER_LEASE_OWNER_ID) || `${hostname()}:${process.pid}`;

  const irisOverride = reader.url(IRIS_API_URL);
  const axelarOverride = reader.url(AXELAR_API_URL);
  const railPollIntervalMs = reader.integer(RAIL_POLL_INTERVAL_MS);
  const railBatchSize = reader.integer(RAIL_BATCH_SIZE);
  const railProviderConcurrency = reader.integer(RAIL_PROVIDER_CONCURRENCY);
  const railDestinationRpcConcurrency = reader.integer(RAIL_DESTINATION_RPC_CONCURRENCY);
  const railRecheckAfterMs = reader.integer(RAIL_RECHECK_AFTER_MS);
  const railMaxCheckFailures = reader.integer(RAIL_MAX_CHECK_FAILURES);

  const keeperPollIntervalMs = reader.integer(KEEPER_POLL_INTERVAL_MS);
  const keeperConcurrency = reader.integer(KEEPER_CONCURRENCY);
  const keeperPaused = reader.boolean(KEEPER_PAUSED);
  const keeperDailyCapStroops = reader.string(KEEPER_DAILY_CAP_STROOPS);
  const keeperLedgerCapStroops = reader.string(KEEPER_LEDGER_CAP_STROOPS);
  const keeperLedgerWindowLedgers = reader.integer(KEEPER_LEDGER_WINDOW_LEDGERS);
  const keeperOverrideStroops = reader.has(KEEPER_SPENDING_OVERRIDE_STROOPS.name)
    ? reader.string(KEEPER_SPENDING_OVERRIDE_STROOPS)
    : null;
  const keeperOverrideReason = reader.has(KEEPER_SPENDING_OVERRIDE_REASON.name)
    ? reader.string(KEEPER_SPENDING_OVERRIDE_REASON)
    : null;
  for (const [spec, amount] of [
    [KEEPER_DAILY_CAP_STROOPS, keeperDailyCapStroops],
    [KEEPER_LEDGER_CAP_STROOPS, keeperLedgerCapStroops],
    ...(keeperOverrideStroops === null
      ? []
      : [[KEEPER_SPENDING_OVERRIDE_STROOPS, keeperOverrideStroops] as const]),
  ] as const) {
    if (!/^(0|[1-9]\d{0,19})$/.test(amount))
      reader.reject(spec, "must be a non-negative integer string with at most 20 digits");
  }
  if ((keeperOverrideStroops === null) !== (keeperOverrideReason === null))
    reader.reject(
      KEEPER_SPENDING_OVERRIDE_REASON,
      "must be set together with KEEPER_SPENDING_OVERRIDE_STROOPS",
    );
  if (keeperOverrideReason !== null && keeperOverrideReason.length > 200)
    reader.reject(KEEPER_SPENDING_OVERRIDE_REASON, "must be at most 200 characters");
  const keeperStellarSecret = reader.has(KEEPER_STELLAR_SECRET.name)
    ? reader.string(KEEPER_STELLAR_SECRET)
    : null;
  const keeperStellarSecrets = reader.has(KEEPER_STELLAR_SECRETS.name)
    ? reader
        .string(KEEPER_STELLAR_SECRETS)
        .split(",")
        .map((secret) => secret.trim())
        .filter((secret) => secret.length > 0)
    : keeperStellarSecret === null
      ? []
      : [keeperStellarSecret];
  const keeperActiveSigner = reader.has(KEEPER_STELLAR_ACTIVE_SIGNER.name)
    ? reader.string(KEEPER_STELLAR_ACTIVE_SIGNER)
    : null;
  const stellarRpcOverride = reader.url(STELLAR_RPC_URL);
  const stellarHistoricalRpcUrl = reader.has(STELLAR_HISTORICAL_RPC_URL.name)
    ? reader.url(STELLAR_HISTORICAL_RPC_URL)
    : null;
  const startLedgerOverride = reader.has(STELLAR_START_LEDGER.name)
    ? reader.integer(STELLAR_START_LEDGER)
    : null;
  const pageSize = reader.integer(STELLAR_EVENT_PAGE_SIZE);
  const stellarPollIntervalMs = reader.integer(STELLAR_POLL_INTERVAL_MS);
  const evmPollIntervalMs = reader.integer(EVM_POLL_INTERVAL_MS);
  const evmFinalityMode = reader.choice(EVM_FINALITY_MODE);
  const evmFinalityAllowFallback = reader.boolean(EVM_FINALITY_ALLOW_FALLBACK);
  const logRange = reader.integer(EVM_LOG_RANGE);
  const destinationRpcUrls = destinationVerificationRpcUrls(reader, network);
  const reorgDepthOverride = reader.has(EVM_REORG_DEPTH.name)
    ? reader.integer(EVM_REORG_DEPTH)
    : null;

  const absoluteDeployments = deploymentsPath === "" ? "" : resolvePath(cwd, deploymentsPath);
  const deploymentRecord = readDeployments(reader, read, absoluteDeployments, network);
  const deployments = deploymentRecord.deployments;
  const indexer = planIndexer(reader, {
    network,
    deployments,
    enabled: indexerEnabled,
    stellarRpcOverride,
    stellarHistoricalRpcUrl,
    startLedgerOverride,
    pageSize,
    stellarPollIntervalMs,
    evmPollIntervalMs,
    evmFinalityMode,
    evmFinalityAllowFallback,
    logRange,
    reorgDepthOverride,
    env,
  });

  const inferredDeploymentMode = inferDeploymentMode({
    indexerEnabled,
    railsEnabled,
    keeperEnabled,
  });
  const deploymentMode: DeploymentMode = reader.has(DEPLOYMENT_MODE.name)
    ? reader.choice(DEPLOYMENT_MODE)
    : inferredDeploymentMode;
  if (deploymentMode !== "custom" && deploymentMode !== inferredDeploymentMode) {
    reader.reject(
      DEPLOYMENT_MODE,
      `is ${deploymentMode}, but the enabled components require ${inferredDeploymentMode}; use custom only when this combination is intentional`,
    );
  }

  const readinessPolicy = resolveReadinessPolicy({
    mode: deploymentMode,
    indexerEnabled,
    railsEnabled,
    keeperEnabled,
    overrides: {
      ...(reader.has(READINESS_DB_POLICY.name)
        ? { database: reader.choice(READINESS_DB_POLICY) }
        : {}),
      ...(reader.has(READINESS_INDEXER_POLICY.name)
        ? { indexer: reader.choice(READINESS_INDEXER_POLICY) }
        : {}),
      ...(reader.has(READINESS_RAILS_POLICY.name)
        ? { rails: reader.choice(READINESS_RAILS_POLICY) }
        : {}),
      ...(reader.has(READINESS_KEEPER_POLICY.name)
        ? { keeper: reader.choice(READINESS_KEEPER_POLICY) }
        : {}),
    },
  });

  const freshnessMaxScanLagMs = reader.integer(FRESHNESS_MAX_SCAN_LAG_MS);
  const freshnessMaxProofBacklogCount = reader.integer(FRESHNESS_MAX_PROOF_BACKLOG_COUNT);
  const freshnessMaxProofBacklogAgeMs = reader.integer(FRESHNESS_MAX_PROOF_BACKLOG_AGE_MS);
  const freshnessLanes = reader.has(FRESHNESS_LANE_TARGETS.name)
    ? parseLaneTargets(reader, reader.string(FRESHNESS_LANE_TARGETS))
    : {};

  const expectedRevision = reader.has(DEPLOYMENT_REVISION.name)
    ? reader.string(DEPLOYMENT_REVISION)
    : null;
  if (expectedRevision !== null && !/^[0-9a-fA-F]{7,40}$/.test(expectedRevision))
    reader.reject(DEPLOYMENT_REVISION, "must be a hexadecimal Git commit revision");

  const resolved: ResolvedConfig = {
    nodeEnv,
    deploymentEnvironment,
    databaseEnvironment,
    databaseRole,
    logLevel,
    http: { host, port },
    databaseUrl,
    apiDatabaseUrl,
    redisUrl,
    network,
    deploymentsFile: absoluteDeployments,
    deployments,
    activeProviderLanes: deploymentRecord.activeProviderLanes,
    destinationVerification: { evmRpcUrls: destinationRpcUrls },
    indexer,
    rails: {
      enabled: railsEnabled,
      irisUrl: irisOverride === "" ? IRIS_API[network] : irisOverride,
      axelarUrl: axelarOverride === "" ? AXELARSCAN_API[network] : axelarOverride,
      pollIntervalMs: railPollIntervalMs,
      batchSize: railBatchSize,
      providerConcurrency: railProviderConcurrency,
      destinationRpcConcurrency: railDestinationRpcConcurrency,
      recheckAfterMs: railRecheckAfterMs,
      maxCheckFailures: railMaxCheckFailures,
    },
    keeper: {
      enabled: keeperEnabled,
      pollIntervalMs: keeperPollIntervalMs,
      concurrency: keeperConcurrency,
      stellarSecret: keeperStellarSecret,
      stellarSecrets: keeperStellarSecrets,
      activeSigner: keeperActiveSigner,
      paused: keeperPaused,
      dailyCapStroops: keeperDailyCapStroops,
      ledgerCapStroops: keeperLedgerCapStroops,
      ledgerWindowLedgers: keeperLedgerWindowLedgers,
      overrideStroops: keeperOverrideStroops,
      overrideReason: keeperOverrideReason,
    },
    deploymentMode,
    readinessPolicy,
    freshnessSlo: {
      defaults: {
        maxSourceScanLagMs: freshnessMaxScanLagMs,
        maxProofBacklogCount: freshnessMaxProofBacklogCount,
        maxProofBacklogAgeMs: freshnessMaxProofBacklogAgeMs,
      },
      lanes: freshnessLanes,
    },
    shutdownTimeoutMs,
    schemaVersion,
    buildRevision,
    cctpProofRetentionDays,
    catchUpBudgetMs,
    catchUpEnabled,
    indexerLeaseTtlMs,
    indexerLeaseOwnerId,
  };
  const entries = buildProvenanceEntries(reader, resolved, expectedRevision);
  // Every value and selected revision is validated before the public report escapes.
  reader.finish();
  const configDigest = computeConfigDigest(entries);
  return {
    ...resolved,
    configDigest,
    configProvenance: createProvenanceReport(entries, configDigest),
  };
}

type ResolvedConfig = Omit<AppConfig, "configDigest" | "configProvenance">;

function canonicalJson(value: unknown): string {
  const canonical = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(canonical);
    if (typeof item !== "object" || item === null) return item;
    return Object.fromEntries(
      Object.entries(item)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  };
  return JSON.stringify(canonical(value));
}

/** Explicit projection: URLs, opaque strings, paths and process identity never enter it. */
function buildProvenanceEntries(
  reader: EnvReader,
  config: ResolvedConfig,
  expectedRevision: string | null,
): ConfigProvenanceEntry[] {
  const entries: ConfigProvenanceEntry[] = [];
  const add = (
    name: string,
    value: string | number | boolean,
    source?: ConfigSource,
    conflict?: string,
  ): void => {
    entries.push({
      name,
      value: String(value),
      source: source ?? (reader.has(name) ? "env" : "default"),
      ...(conflict === undefined ? {} : { conflict }),
    });
  };
  const endpoint = (name: string, source: ConfigSource, conflict?: string): void => {
    entries.push({
      name,
      source,
      value: "omitted",
      effective: false,
      ...(conflict === undefined ? {} : { conflict }),
    });
  };
  add("NODE_ENV", config.nodeEnv);
  add("VERCEL_ENV", config.deploymentEnvironment);
  add("HYPERION_DATABASE_ENV", config.databaseEnvironment);
  add("HYPERION_DATABASE_ROLE", config.databaseRole);
  add("LOG_LEVEL", config.logLevel);
  add("HTTP_PORT", config.http.port);
  add("HYPERION_NETWORK", config.network);
  add("DEPLOYMENT_MODE", config.deploymentMode);
  add("INDEXER_ENABLED", config.indexer.enabled);
  add("RAILS_ENABLED", config.rails.enabled);
  add("KEEPER_ENABLED", config.keeper.enabled);
  add("SHUTDOWN_TIMEOUT_MS", config.shutdownTimeoutMs);
  add("SCHEMA_VERSION", config.schemaVersion);
  add("CATCH_UP_ENABLED", config.catchUpEnabled);
  if (config.catchUpEnabled) add("CATCH_UP_BUDGET_MS", config.catchUpBudgetMs);
  for (const [dependency, value] of Object.entries(config.readinessPolicy))
    add(
      `READINESS_${dependency.toUpperCase() === "DATABASE" ? "DB" : dependency.toUpperCase()}_POLICY`,
      value,
    );

  const selected = [
    config.indexer.stellar?.chain,
    ...config.indexer.evm.map((watch) => watch.chain),
  ]
    .filter((chain): chain is ChainKey => chain !== undefined)
    .sort();
  const revisions: Record<string, string> = {};
  for (const chain of selected) {
    const deployment = config.deployments.networks[chain];
    if (deployment === undefined) continue;
    if (!/^[0-9a-fA-F]{7,40}$/.test(deployment.commit)) {
      reader.reject(
        DEPLOYMENTS_FILE,
        "selected deployment commit must be a hexadecimal Git revision",
      );
      continue;
    }
    revisions[chain] = deployment.commit.toLowerCase();
    add(`DEPLOYMENT_ROUTER_${envSuffixFor(chain)}`, deployment.router, "deployment");
    add(`DEPLOYMENT_REVISION_${envSuffixFor(chain)}`, revisions[chain], "deployment");
    const tokens: readonly (EvmTokenDeployment | StellarTokenDeployment)[] = isStellarDeployment(
      deployment,
    )
      ? Object.values(deployment.tokens)
      : Object.values(deployment.tokens);
    for (const token of tokens) {
      const address = "sacId" in token ? token.sacId : token.address;
      add(
        `DEPLOYMENT_TOKEN_${envSuffixFor(chain)}_${address}`,
        canonicalJson({
          address,
          decimals: token.decimals,
          flowLimit: token.flowLimit,
          routes: [...token.routes].sort(),
        }),
        "deployment",
      );
    }
    // Only validated chain/route/address identities, never arbitrary deployment metadata.
    for (const [route, address] of Object.entries(deployment.adapters))
      if (
        Object.values(RouteKind).some((kind) => String(kind) === route) &&
        typeof address === "string"
      )
        add(
          `DEPLOYMENT_ADAPTER_${envSuffixFor(chain)}_${route.toUpperCase().replaceAll("-", "_")}`,
          address,
          "deployment",
        );
  }
  for (const lane of config.activeProviderLanes) {
    add(
      `ACTIVE_PROVIDER_LANE_${lane.route.toUpperCase().replaceAll("-", "_")}_${envSuffixFor(lane.destination)}`,
      "active",
      "deployment",
    );
  }
  const commits = [...new Set(Object.values(revisions))];
  add(
    "DEPLOYMENT_REVISION",
    commits.length === 1 ? (commits[0] ?? "") : canonicalJson(revisions),
    selected.length > 0 ? "deployment" : "default",
    expectedRevision !== null && commits.some((commit) => commit !== expectedRevision.toLowerCase())
      ? "DEPLOYMENT_REVISION expectation conflicts with selected deployment records; selected bytes are unchanged"
      : undefined,
  );

  const stellar = config.indexer.stellar;
  if (stellar !== null) {
    endpoint("STELLAR_RPC_URL", reader.has("STELLAR_RPC_URL") ? "env" : "default");
    if (config.indexer.enabled) {
      const deployment = config.deployments.networks[stellar.chain];
      const ledger =
        deployment !== undefined && isStellarDeployment(deployment)
          ? deployment.deployedAt.ledger
          : null;
      add(
        "STELLAR_START_LEDGER",
        stellar.startLedger,
        reader.has("STELLAR_START_LEDGER") ? "env" : "deployment",
        ledger !== null && ledger !== stellar.startLedger
          ? "overrides deployment record start ledger"
          : undefined,
      );
      add("STELLAR_EVENT_PAGE_SIZE", stellar.pageSize);
      add("STELLAR_POLL_INTERVAL_MS", stellar.pollIntervalMs);
    }
  }
  for (const watch of config.indexer.evm) {
    const suffix = envSuffixFor(watch.chain);
    const single = `EVM_RPC_URL_${suffix}`,
      multiple = `EVM_RPC_URLS_${suffix}`;
    endpoint(
      reader.has(multiple) ? multiple : single,
      reader.has(multiple) || reader.has(single) ? "env" : "default",
      reader.has(multiple) && reader.has(single) ? `overrides ${single}` : undefined,
    );
    if (reader.has(multiple) && reader.has(single))
      endpoint(single, "env", `ignored because ${multiple} is selected`);
    if (config.indexer.enabled) {
      add(`EVM_START_BLOCK_${suffix}`, String(watch.startBlock), "deployment");
      add(
        `EVM_DEPLOYMENT_REVISION_${suffix}`,
        watch.deploymentRevision ?? 1,
        reader.has(`EVM_DEPLOYMENT_REVISION_${suffix}`) ? "env" : "default",
      );
      add(`EVM_CONFIRMATIONS_${suffix}`, watch.confirmations, "default");
      add(
        `EVM_REORG_DEPTH_BLOCKS_${suffix}`,
        watch.reorgDepth,
        reader.has("EVM_REORG_DEPTH_BLOCKS") ? "env" : "default",
      );
      add("EVM_POLL_INTERVAL_MS", watch.pollIntervalMs);
      add("EVM_FINALITY_MODE", watch.finalityMode ?? "confirmations");
      add("EVM_FINALITY_ALLOW_FALLBACK", watch.allowFinalityFallback ?? false);
      add("EVM_LOG_RANGE", watch.logRange);
    }
  }
  for (const chain of DESTINATION_VERIFICATION_CHAINS) {
    const name = destinationRpcUrlsOverrideSpec(chain).name;
    endpoint(name, reader.provided(name) ? "env" : "default");
  }
  if (config.indexer.enabled) add("INDEXER_LEASE_TTL_MS", config.indexerLeaseTtlMs);
  if (config.rails.enabled) {
    endpoint("IRIS_API_URL", reader.has("IRIS_API_URL") ? "env" : "default");
    endpoint("AXELAR_API_URL", reader.has("AXELAR_API_URL") ? "env" : "default");
    add("RAIL_POLL_INTERVAL_MS", config.rails.pollIntervalMs);
    add("RAIL_BATCH_SIZE", config.rails.batchSize);
    add("RAIL_PROVIDER_CONCURRENCY", config.rails.providerConcurrency);
    add("RAIL_DESTINATION_RPC_CONCURRENCY", config.rails.destinationRpcConcurrency);
    add("RAIL_RECHECK_AFTER_MS", config.rails.recheckAfterMs);
    add("RAIL_MAX_CHECK_FAILURES", config.rails.maxCheckFailures);
  }
  add("CCTP_PROOF_RETENTION_DAYS", config.cctpProofRetentionDays);
  if (config.keeper.enabled) {
    add("KEEPER_POLL_INTERVAL_MS", config.keeper.pollIntervalMs);
    add("KEEPER_CONCURRENCY", config.keeper.concurrency);
  }
  const defaults = config.freshnessSlo.defaults;
  add("FRESHNESS_MAX_SCAN_LAG_MS", defaults.maxSourceScanLagMs);
  add("FRESHNESS_MAX_PROOF_BACKLOG_COUNT", defaults.maxProofBacklogCount);
  add("FRESHNESS_MAX_PROOF_BACKLOG_AGE_MS", defaults.maxProofBacklogAgeMs);
  // Resolve only supported lane names; arbitrary operator keys cannot become public strings.
  const chainNames = chainsFor(config.network).map((chain) => chain.key);
  for (const origin of chainNames) {
    for (const lane of [origin, ...chainNames.map((destination) => `${origin}->${destination}`)]) {
      const override = config.freshnessSlo.lanes[lane];
      if (override === undefined) continue;
      const effective = { ...defaults, ...override };
      if (canonicalJson(effective) !== canonicalJson(defaults))
        add(`FRESHNESS_TARGET_${lane}`, canonicalJson(effective), "env");
    }
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

export function computeConfigDigest(entries: readonly ConfigProvenanceEntry[]): string {
  const effective: Record<string, string> = {};
  for (const entry of entries) {
    if (entry.effective === false) continue;
    effective[entry.name] = entry.value;
  }
  const sortedKeys = Object.keys(effective).sort();
  const sortedObj: Record<string, string> = {};
  for (const key of sortedKeys) {
    sortedObj[key] = effective[key] ?? "";
  }
  return createHash("sha256").update(JSON.stringify(sortedObj)).digest("hex");
}

function createProvenanceReport(
  entries: readonly ConfigProvenanceEntry[],
  digest: string,
): ConfigProvenanceReport {
  const report = [...entries] as ConfigProvenanceEntry[] & {
    digest?: string;
    configDigest?: string;
    provenance?: readonly ConfigProvenanceEntry[];
  };
  Object.defineProperty(report, "digest", {
    value: digest,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(report, "configDigest", {
    value: digest,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(report, "provenance", {
    value: report,
    enumerable: false,
    configurable: true,
  });
  return Object.freeze(report);
}

function isAppConfig(input: unknown): input is AppConfig {
  return typeof input === "object" && input !== null && "configProvenance" in input;
}

export function configProvenance(input?: AppConfig | LoadOptions): ConfigProvenanceReport {
  if (isAppConfig(input)) {
    return input.configProvenance;
  }
  return loadConfig(input).configProvenance;
}

function parseLaneTargets(
  reader: EnvReader,
  raw: string,
): Readonly<Record<string, Partial<LaneFreshnessTarget>>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    reader.reject(
      FRESHNESS_LANE_TARGETS,
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    reader.reject(FRESHNESS_LANE_TARGETS, "expected a JSON object mapping lane names to targets");
    return {};
  }

  const result: Record<string, Partial<LaneFreshnessTarget>> = {};
  for (const [lane, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      reader.reject(FRESHNESS_LANE_TARGETS, `lane '${lane}' must be an object`);
      continue;
    }
    const entry = value as Record<string, unknown>;
    const target: {
      maxSourceScanLagMs?: number;
      maxProofBacklogCount?: number;
      maxProofBacklogAgeMs?: number;
    } = {};

    if (entry.maxSourceScanLagMs !== undefined) {
      if (typeof entry.maxSourceScanLagMs !== "number" || entry.maxSourceScanLagMs < 1_000) {
        reader.reject(
          FRESHNESS_LANE_TARGETS,
          `lane '${lane}'.maxSourceScanLagMs must be a number >= 1000`,
        );
      } else {
        target.maxSourceScanLagMs = entry.maxSourceScanLagMs;
      }
    }
    if (entry.maxProofBacklogCount !== undefined) {
      if (
        typeof entry.maxProofBacklogCount !== "number" ||
        !Number.isInteger(entry.maxProofBacklogCount) ||
        entry.maxProofBacklogCount < 0
      ) {
        reader.reject(
          FRESHNESS_LANE_TARGETS,
          `lane '${lane}'.maxProofBacklogCount must be an integer >= 0`,
        );
      } else {
        target.maxProofBacklogCount = entry.maxProofBacklogCount;
      }
    }
    if (entry.maxProofBacklogAgeMs !== undefined) {
      if (typeof entry.maxProofBacklogAgeMs !== "number" || entry.maxProofBacklogAgeMs < 1_000) {
        reader.reject(
          FRESHNESS_LANE_TARGETS,
          `lane '${lane}'.maxProofBacklogAgeMs must be a number >= 1000`,
        );
      } else {
        target.maxProofBacklogAgeMs = entry.maxProofBacklogAgeMs;
      }
    }
    result[lane] = target;
  }
  return result;
}

const EMPTY_SET: DeploymentSet = { schemaVersion: 1, generatedAt: "", networks: {} };

interface LoadedDeploymentRecord {
  readonly deployments: DeploymentSet;
  readonly activeProviderLanes: readonly ActiveProviderLane[];
}

function readDeployments(
  reader: EnvReader,
  read: (path: string) => string,
  path: string,
  network: NetworkMode,
): LoadedDeploymentRecord {
  if (path === "") return { deployments: EMPTY_SET, activeProviderLanes: [] };

  let text: string;
  try {
    text = read(path);
  } catch {
    // The path is in the message on purpose. A relative path resolved against the wrong working
    // directory is the single most common way this fails, and the resolved absolute path is the
    // thing that makes it obvious.
    reader.reject(DEPLOYMENTS_FILE, `cannot be read at ${path}`);
    return { deployments: EMPTY_SET, activeProviderLanes: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    reader.reject(DEPLOYMENTS_FILE, `is not valid JSON: ${messageOf(error)}`);
    return { deployments: EMPTY_SET, activeProviderLanes: [] };
  }

  try {
    // Validated rather than cast. An address with a transposed character parses fine as a string
    // and turns into a watcher reading an empty contract for a week without complaining.
    const deployments = parseDeploymentSet(parsed);
    return {
      deployments,
      activeProviderLanes: readActiveProviderLanes(reader, parsed, deployments, network),
    };
  } catch (error) {
    const detail =
      error instanceof DeploymentFormatError
        ? error.message
        : `is not a deployment set: ${messageOf(error)}`;
    reader.reject(DEPLOYMENTS_FILE, detail);
    return { deployments: EMPTY_SET, activeProviderLanes: [] };
  }
}

function readActiveProviderLanes(
  reader: EnvReader,
  raw: unknown,
  deployments: DeploymentSet,
  network: NetworkMode,
): ActiveProviderLane[] {
  if (typeof raw !== "object" || raw === null) return [];
  const rawNetworks = (raw as Record<string, unknown>).networks;
  if (typeof rawNetworks !== "object" || rawNetworks === null) return [];

  const lanes = new Map<string, ActiveProviderLane>();
  const add = (route: ActiveProviderLane["route"], destination: unknown, path: string): void => {
    if (
      typeof destination !== "string" ||
      !isChainKey(destination) ||
      !isDestinationVerificationChain(destination) ||
      CHAINS[destination].network !== network
    ) {
      reader.reject(DEPLOYMENTS_FILE, `${path} must name a supported ${network} destination chain`);
      return;
    }
    lanes.set(`${route}:${destination}`, { route, destination });
  };

  for (const [chain, deployment] of Object.entries(deployments.networks)) {
    const rawDeployment = (rawNetworks as Record<string, unknown>)[chain];
    if (typeof rawDeployment !== "object" || rawDeployment === null) continue;
    const record = rawDeployment as Record<string, unknown>;
    const activation =
      typeof record.activation === "object" && record.activation !== null
        ? (record.activation as Record<string, unknown>)
        : null;
    if (activation?.status !== "active") continue;

    if (RouteKind.AxelarIts in deployment.adapters) {
      add("axelar-its", record.peerChain, `$.networks.${chain}.peerChain`);
    }

    if (RouteKind.Cctp in deployment.adapters) {
      const cctp =
        typeof activation.cctp === "object" && activation.cctp !== null
          ? (activation.cctp as Record<string, unknown>)
          : null;
      if (cctp?.status !== "active") continue;
      if (Array.isArray(cctp.destinations) && cctp.destinations.length > 0) {
        cctp.destinations.forEach((destination, index) => {
          add(
            "cctp",
            destination,
            `$.networks.${chain}.activation.cctp.destinations[${String(index)}]`,
          );
        });
      } else {
        add("cctp", record.peerChain, `$.networks.${chain}.peerChain`);
      }
    }
  }

  return [...lanes.values()].sort(
    (left, right) =>
      left.route.localeCompare(right.route) || left.destination.localeCompare(right.destination),
  );
}

interface PlanInput {
  readonly network: NetworkMode;
  readonly deployments: DeploymentSet;
  readonly enabled: boolean;
  readonly stellarRpcOverride: string;
  readonly stellarHistoricalRpcUrl: string | null;
  readonly startLedgerOverride: number | null;
  readonly pageSize: number;
  readonly stellarPollIntervalMs: number;
  readonly evmPollIntervalMs: number;
  readonly evmFinalityMode: "confirmations" | "finalized";
  readonly evmFinalityAllowFallback: boolean;
  readonly logRange: number;
  readonly reorgDepthOverride: number | null;
  readonly env: Readonly<Record<string, string | undefined>>;
}

function destinationVerificationRpcUrls(
  reader: EnvReader,
  network: NetworkMode,
): Record<DestinationVerificationChain, readonly string[]> {
  const supported = new Set(chainsFor(network).map((chain) => chain.key));
  const result = {} as Record<DestinationVerificationChain, readonly string[]>;
  for (const chain of DESTINATION_VERIFICATION_CHAINS) {
    const spec = destinationRpcUrlsOverrideSpec(chain);
    if (!reader.provided(spec.name)) {
      result[chain] = [CHAINS[chain].defaultRpcUrl];
      continue;
    }
    if (!supported.has(chain)) {
      reader.reject(spec, `is only supported for testnet destination verification`);
      result[chain] = [CHAINS[chain].defaultRpcUrl];
      continue;
    }
    const urls = reader.urls(spec);
    if (urls.length > MAX_DESTINATION_RPC_ENDPOINTS) {
      reader.reject(spec, `supports at most ${MAX_DESTINATION_RPC_ENDPOINTS} endpoints`);
    }
    result[chain] = urls.length > 0 ? urls : [CHAINS[chain].defaultRpcUrl];
  }
  return result;
}

function planIndexer(reader: EnvReader, input: PlanInput): IndexerConfig {
  // Stand down if either input this depends on already failed. A missing HYPERION_NETWORK makes
  // `choice` fall back to the first mode, which makes every chain in a testnet record look like it
  // belongs to the wrong network, and the result was two faults blaming
  // HYPERION_DEPLOYMENTS_FILE for a file that was fine. A cascading fault is worse than a silent
  // one: it sends somebody to edit the wrong thing, confidently.
  if (reader.failed(HYPERION_NETWORK) || reader.failed(DEPLOYMENTS_FILE)) {
    return { enabled: input.enabled, stellar: null, evm: [] };
  }

  const allowed = new Set(chainsFor(input.network).map((entry: Chain) => entry.key));
  let stellar: StellarWatchConfig | null = null;
  const evm: EvmWatchConfig[] = [];

  // Gathered first and reported once. Refused rather than ignored, because a testnet record
  // quietly watched by a mainnet process is how an operator ends up confident about numbers that
  // describe the wrong network. One fault naming every wrong chain beats one fault per chain:
  // there is a single thing to fix, which is the record or the network variable, not three.
  const wrongNetwork = Object.keys(input.deployments.networks).filter(
    (key) => !allowed.has(key as ChainKey),
  );
  if (wrongNetwork.length > 0) {
    reader.reject(
      DEPLOYMENTS_FILE,
      `names ${wrongNetwork.join(", ")}, which is not a ${input.network} chain. Split the record or change HYPERION_NETWORK.`,
    );
  }

  const stellarDeployment = Object.values(input.deployments.networks).find(
    (deployment) => isStellarDeployment(deployment) && RouteKind.AxelarIts in deployment.adapters,
  );
  if (stellarDeployment !== undefined) {
    // Direct ITS payouts use the deployed protocol service, not a Hyperion EVM router.
    // Restrict admission to valid receiver metadata on this network; receipt verification
    // independently checks the actual destination service, peer, token and payment.
    const hasReceiver = chainsFor(input.network).some((chain) => {
      if (!isEvmChain(chain)) return false;
      const receiver = RAIL_CONTRACTS[chain.key]?.axelar?.interchainTokenService;
      return (
        receiver !== undefined &&
        /^0x[0-9a-fA-F]{40}$/.test(receiver) &&
        !/^0x0{40}$/.test(receiver)
      );
    });
    if (!hasReceiver) {
      reader.reject(
        DEPLOYMENTS_FILE,
        "enables axelar-its without a supported deployed destination receiver; admission is blocked until receiver metadata is present",
      );
    }
  }

  for (const [key, deployment] of Object.entries(input.deployments.networks)) {
    const chainKey = key as ChainKey;
    // The validator only ever assigns a defined deployment, so the entry is present whenever the
    // key is. Anything in the record naming a chain for another network was already reported.
    if (!allowed.has(chainKey)) continue;

    const chain = CHAINS[chainKey];
    if (isStellarDeployment(deployment) && isStellarChain(chain)) {
      if (stellar !== null) {
        reader.reject(
          DEPLOYMENTS_FILE,
          "holds two Stellar deployments, and there is one Stellar per network",
        );
        continue;
      }
      if (deployment.networkPassphrase !== chain.networkPassphrase) {
        // A passphrase mismatch means the record was written against a different network than it
        // claims, and a signature from one is worthless on the other.
        reader.reject(
          DEPLOYMENTS_FILE,
          `has a network passphrase for ${chainKey} that does not match the chain registry`,
        );
        continue;
      }
      stellar = {
        chain: chainKey,
        rpcUrl: input.stellarRpcOverride === "" ? chain.defaultRpcUrl : input.stellarRpcOverride,
        historicalRpcUrl: input.stellarHistoricalRpcUrl,
        networkPassphrase: chain.networkPassphrase,
        routerContractId: deployment.router,
        startLedger: input.startLedgerOverride ?? deployment.deployedAt.ledger,
        pageSize: input.pageSize,
        pollIntervalMs: input.stellarPollIntervalMs,
      };
      continue;
    }

    if (isEvmDeployment(deployment) && isEvmChain(chain)) {
      if (deployment.chainId !== chain.chainId) {
        reader.reject(
          DEPLOYMENTS_FILE,
          `says ${chainKey} is chain id ${deployment.chainId}, and the chain registry says ${chain.chainId}`,
        );
        continue;
      }
      const override = rpcOverrideSpec(chainKey);
      const urlsOverride = rpcUrlsOverrideSpec(chainKey);
      let rpcUrls: readonly string[];
      if (reader.has(urlsOverride.name)) {
        rpcUrls = reader.urls(urlsOverride);
      } else if (reader.has(override.name)) {
        rpcUrls = reader.urls(override);
      } else {
        rpcUrls = [chain.defaultRpcUrl];
      }
      const rpcUrl = rpcUrls[0] ?? chain.defaultRpcUrl;
      evm.push({
        chain: chainKey,
        chainId: chain.chainId,
        rpcUrl,
        rpcUrls,
        routerAddress: deployment.router,
        startBlock: BigInt(deployment.deployedAt.blockNumber),
        deploymentRevision: reader.integer(evmDeploymentRevisionSpec(chainKey)),
        confirmations: chain.confirmations,
        finalityMode: input.evmFinalityMode,
        allowFinalityFallback: input.evmFinalityAllowFallback,
        // The chain's own confirmations is the right default per chain: one on Arc, where
        // Malachite finality is genuinely final, and twelve on Ethereum, where it is not.
        reorgDepth: input.reorgDepthOverride ?? chain.confirmations,
        logRange: input.logRange,
        pollIntervalMs: input.evmPollIntervalMs,
      });
      continue;
    }

    reader.reject(
      DEPLOYMENTS_FILE,
      `describes ${chainKey} as a ${deployment.family} deployment, and the chain registry says it is ${chain.family}`,
    );
  }

  // Stable order so logs and the ready check read the same way on every boot.
  evm.sort((a, b) => a.chain.localeCompare(b.chain));
  return { enabled: input.enabled, stellar, evm };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
