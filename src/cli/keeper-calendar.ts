import { loadConfig } from "../config/config.js";
import { Database } from "../db/pool.js";

async function run(): Promise<void> {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    process.stdout.write(
      "Usage: keeper:calendar\nExports unsigned estimated TTL maintenance windows from read-only database entries. No signer is acquired.\n",
    );
    return;
  }
  const config = loadConfig();
  const db = Database.open(config.databaseUrl, {
    applicationName: "hyperion-keeper-calendar",
    readOnly: true,
    maxConnections: 1,
  });
  try {
    const claimRows = await db.query(
      "SELECT chain, COUNT(*)::text AS count FROM pending_claim WHERE NOT settled GROUP BY chain",
    );
    const transferRows = await db.query(
      "SELECT origin_chain AS chain, COUNT(*)::text AS count FROM outbound_transfer GROUP BY origin_chain",
    );
    const now = Date.now();
    const cadenceMs = 5 * 60 * 1000;
    const result = {
      signed: false,
      signerAcquired: false,
      uncertainty: "Estimated windows; network TTL state and RPC response completeness may change the schedule.",
      generatedAt: new Date(now).toISOString(),
      estimatedWindows: [
        ...claimRows.rows.map((row) => ({
          kind: "pending_claim",
          chain: String(row.chain),
          sampledEntries: Number(row.count),
          estimatedMaintenanceAt: new Date(now + cadenceMs).toISOString(),
        })),
        ...transferRows.rows.map((row) => ({
          kind: "outbound_transfer",
          chain: String(row.chain),
          sampledEntries: Number(row.count),
          estimatedMaintenanceAt: new Date(now + cadenceMs).toISOString(),
        })),
      ],
    };
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await db.close();
  }
}

await run().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : "keeper calendar failed"}\n`);
  process.exitCode = 1;
});
