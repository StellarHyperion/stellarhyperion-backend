import { Queue } from "bullmq";

import { loadConfig } from "../config/config.js";
import { parseKeeperSummaryArguments, summarizeKeeperJob } from "./job-summary.js";
import { createKeeperRedis, KEEPER_QUEUE_NAME } from "./queue.js";

const HELP = `Usage: npm run keeper:summary -- --job-id <id>

Print a read-only, shareable JSON summary of one retained keeper job: its public job kind,
terminal failure category and safe next action. Queue configuration, payloads and raw error
details are never printed. Exit codes: 0 summary printed, 3 job not found, 2 invalid arguments,
1 Redis unavailable.
`;

async function main(): Promise<void> {
  let args: { jobId: string } | null;
  try {
    args = parseKeeperSummaryArguments(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : "Invalid arguments"}\n\n${HELP}`,
    );
    process.exitCode = 2;
    return;
  }
  if (args === null) {
    process.stdout.write(HELP);
    return;
  }

  const config = loadConfig();
  const redis = createKeeperRedis(config.redisUrl);
  let queue: Queue | undefined;
  try {
    await redis.connect();
    queue = new Queue(KEEPER_QUEUE_NAME, { connection: redis });
    const summary = await summarizeKeeperJob(queue, args.jobId);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    if (summary.status === "not_found") process.exitCode = 3;
  } catch {
    process.stderr.write(
      "Keeper job summary is unavailable; verify Redis is reachable from this host.\n",
    );
    process.exitCode = 1;
  } finally {
    await queue?.close();
    redis.disconnect();
  }
}

await main();
