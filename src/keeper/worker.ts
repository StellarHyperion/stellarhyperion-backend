import type { WorkerPolicyStore } from "../runtime/worker-policy.js";
/**
 * Worker implementation for the keeper, integrating with the runner lifecycle.
 *
 * Exposes start, stop and readiness so `main.ts` and `runner.ts` treat the keeper identically
 * to chain watchers and rail pollers.
 */
import type { Logger } from "pino";
import { randomUUID } from "node:crypto";

import type { AppConfig } from "../config/config.js";
import type { Transactional } from "../db/pool.js";
import type { ReadinessReport, ReadinessSource } from "../runtime/readiness.js";
import { summarizeKeeperJob, type KeeperJobSummary } from "./job-summary.js";
import { startKeeperQueue, type KeeperHandle } from "./queue.js";
import { activateKeeperSigner } from "./signers.js";

export type KeeperConfigurationMode = "disabled" | "dry-run" | "signing-enabled";

export function keeperConfigurationMode(config: AppConfig): KeeperConfigurationMode {
  if (!config.keeper.enabled) return "disabled";
  if (config.keeper.stellarSecrets.length === 0) return "dry-run";
  return "signing-enabled";
}

export function logKeeperConfigurationMode(
  config: AppConfig,
  logger: Logger,
): KeeperConfigurationMode {
  const keeperMode = keeperConfigurationMode(config);
  logger.info({ keeperMode }, "keeper configuration initialized");
  return keeperMode;
}

export class KeeperWorker implements ReadinessSource {
  readonly name = "keeper";
  private handle: KeeperHandle | null = null;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private starting = false;
  private stopping = false;
  private failedError: string | null = null;
  private readonly signerLeaseOwnerId: string;

  constructor(
    private readonly config: AppConfig,
    private readonly db: Transactional,
    private readonly logger: Logger,
    private readonly workerPolicy?: WorkerPolicyStore,
  ) {
    this.signerLeaseOwnerId = `${this.config.indexerLeaseOwnerId}:${randomUUID()}`;
  }

  readiness(): ReadinessReport {
    if (!this.config.keeper.enabled) {
      return {
        name: this.name,
        state: "ready",
        detail: "disabled by configuration, so no automated upkeep tasks run on this replica",
      };
    }
    if (this.failedError !== null) {
      return {
        name: this.name,
        state: "degraded",
        detail: `keeper startup blocked: ${this.failedError}`,
      };
    }
    if (this.handle === null) {
      return {
        name: this.name,
        state: "degraded",
        detail: this.starting ? "connecting to Redis" : "not started yet",
      };
    }
    return {
      name: this.name,
      state: "ready",
      detail: "active on BullMQ with 2 scheduled Stellar upkeep jobs",
    };
  }

  start(): void {
    if (
      !this.config.keeper.enabled ||
      this.stopping ||
      this.handle !== null ||
      this.startPromise !== null
    ) {
      return;
    }
    this.starting = true;

    this.startPromise = Promise.resolve()
      .then(async () => {
        if (this.config.keeper.stellarSecrets.length > 0) {
          const signer = await activateKeeperSigner(this.db, this.config);
          this.logger.info(
            { signer: signer.publicKey, balance: signer.balance },
            "funded keeper signer ownership ready",
          );
        }
        return startKeeperQueue(
          {
            db: this.db,
            config: this.config,
            logger: this.logger,
            signerLeaseOwnerId: this.signerLeaseOwnerId,
            ...(this.workerPolicy === undefined ? {} : { workerPolicy: this.workerPolicy }),
          },
          this.config.redisUrl,
        );
      })
      .then(async (handle) => {
        if (this.stopping) {
          // Shutdown won the race with startup. Release the resources that just opened and
          // leave no worker handle behind for a later stop to leak.
          await handle.close();
          return;
        }
        this.handle = handle;
        this.logger.info("keeper BullMQ worker and queue ready");
      })
      .catch(() => {
        if (!this.stopping) {
          this.failedError =
            "signer ownership, balance, network or queue readiness could not be verified";
        }
        this.logger.error(
          "failed to start keeper queue; details omitted to protect configured credentials",
        );
      })
      .finally(() => {
        this.starting = false;
      });
  }

  /**
   * Read-only, shareable summary of one retained keeper job: public kind, terminal category and
   * safe next action. Queue configuration and raw failure details are never included.
   */
  async failedJobSummary(jobId: string): Promise<KeeperJobSummary> {
    if (this.handle === null) throw new Error("Keeper queue is not running on this replica.");
    return summarizeKeeperJob(this.handle.queue, jobId);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.stopPromise ??= (async () => {
      // Wait for an in-flight startup so it cannot open Redis after shutdown begins.
      if (this.startPromise !== null) await this.startPromise;
      if (this.handle !== null) {
        const handle = this.handle;
        this.handle = null;
        await handle.close();
      }
    })();
    await this.stopPromise;
  }
}
