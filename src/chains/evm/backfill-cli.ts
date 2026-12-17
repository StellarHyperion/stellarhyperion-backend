import type { Hex } from "viem";
import { loadConfig } from "../../config/config.js";
import { Database, type Transactional } from "../../db/pool.js";
import { createLogger } from "../../logging/logger.js";
import { EvmBackfillManager } from "./backfill.js";

const READ_ONLY_DB: Transactional = {
  query: () => Promise.reject(new Error("read-only preview does not query the database")),
  transaction: () => Promise.reject(new Error("read-only preview does not mutate the database")),
};

async function main(): Promise<void> {
  const [command, arg1, arg2, arg3, arg4] = process.argv.slice(2);
  if (command === "--help") {
    process.stdout.write(
      "Usage: evm:backfill -- start <owner> <chain> <from> <to> | resume <owner> <job-id> | cancel <owner> <job-id> | preview <chain> <tx-hash> [radius]\n",
    );
    return;
  }
  if (!arg1 || !arg2 || !["start", "resume", "cancel", "preview"].includes(command ?? ""))
    throw new Error("Use --help for the local operator command format.");
  const config = loadConfig();
  const controller = new AbortController();
  const cancelWaiting = () => {
    controller.abort();
  };
  process.on("SIGINT", cancelWaiting);
  process.on("SIGTERM", cancelWaiting);

  if (command === "preview") {
    try {
      if (arg3 !== undefined && !/^\d{1,6}$/.test(arg3)) {
        throw new Error("Preview radius must be a non-negative integer of at most 6 digits.");
      }
      const manager = new EvmBackfillManager(config.indexer.evm, READ_ONLY_DB, createLogger(config));
      const plan = await manager.previewFromTransaction(arg1, arg2 as Hex, {
        ...(arg3 === undefined ? {} : { radius: BigInt(arg3) }),
        signal: controller.signal,
      });
      process.stdout.write(`${JSON.stringify(plan)}\n`);
    } finally {
      process.off("SIGINT", cancelWaiting);
      process.off("SIGTERM", cancelWaiting);
    }
    return;
  }

  const owner = arg1;
  const first = arg2;
  const from = arg3;
  const to = arg4;
  const db = Database.open(config.databaseUrl, { applicationName: "hyperion-evm-backfill" });
  const manager = new EvmBackfillManager(config.indexer.evm, db, createLogger(config));
  try {
    let result;
    if (command === "start") {
      if (!from || !to || !/^\d{1,20}$/.test(from) || !/^\d{1,20}$/.test(to))
        throw new Error("Block bounds must be decimal integers of at most 20 digits.");
      const job = await manager.start(owner, first, BigInt(from), BigInt(to));
      process.stdout.write(`${JSON.stringify(job)}\n`);
      result = await manager.run(job.id, job.owner, controller.signal);
    } else if (command === "resume")
      result = await manager.resume(first, owner.trim(), controller.signal);
    else result = await manager.cancel(first, owner.trim());
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    process.off("SIGINT", cancelWaiting);
    process.off("SIGTERM", cancelWaiting);
    await db.close();
  }
}
await main();
