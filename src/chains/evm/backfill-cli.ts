import { readFile } from "node:fs/promises";
import { loadConfig } from "../../config/config.js";
import { Database, type Transactional } from "../../db/pool.js";
import { createLogger } from "../../logging/logger.js";
import {
  EvmBackfillManager,
  buildEvmBackfillPlanManifest,
  previewEvmBackfillPlanManifest,
  serializeEvmBackfillPlanManifest,
} from "./backfill.js";

function decimalBlock(value: string | undefined, label: string): bigint {
  if (!value || !/^(0|[1-9]\d{0,19})$/.test(value) || BigInt(value) > (1n << 64n) - 2n)
    throw new Error(`${label} must be a decimal integer of at most 20 digits.`);
  return BigInt(value);
}

const READ_ONLY_DB: Transactional = {
  query: () => Promise.reject(new Error("read-only preview does not query the database")),
  transaction: () => Promise.reject(new Error("read-only preview does not mutate the database")),
};

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const [command, owner, first, from, to] = args;
  if (command === "--help") {
    process.stdout.write(
      "Usage: evm:backfill -- start <owner> <chain> <from> <to> | resume <owner> <job-id> | cancel <owner> <job-id>\n" +
        "       evm:backfill -- export <chain> <from> <to> | preview <manifest-file>\n",
    );
    return;
  }
  if (command === "export") {
    const [chain, fromArg, toArg] = args.slice(1);
    if (!chain || !fromArg || !toArg)
      throw new Error("Use --help for the local operator command format.");
    const config = loadConfig();
    const manifest = buildEvmBackfillPlanManifest(
      config.indexer.evm,
      chain,
      decimalBlock(fromArg, "From block"),
      decimalBlock(toArg, "To block"),
    );
    process.stdout.write(serializeEvmBackfillPlanManifest(manifest));
    return;
  }
  if (command === "preview" || command === "import") {
    const [file] = args.slice(1);
    if (!file) throw new Error("Use --help for the local operator command format.");
    const config = loadConfig();
    const manifest = await readFile(file, "utf8");
    const preview = previewEvmBackfillPlanManifest(manifest, config.indexer.evm);
    process.stdout.write(`${JSON.stringify(preview)}\n`);
    return;
  }
  if (!owner || !first || !["start", "resume", "cancel"].includes(command ?? ""))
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
