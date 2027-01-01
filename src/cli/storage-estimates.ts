import { loadConfig } from "../config/config.js";
import { Database } from "../db/pool.js";

const KNOWN_TABLES = [
  "pending_claim",
  "outbound_transfer",
  "rail_status",
  "transfer_event",
] as const;

async function run(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      "Usage: db:storage-estimates\nReads estimated row and relation sizes for known tables. No mutations are performed.\n",
    );
    return;
  }
  const config = loadConfig();
  const db = Database.open(config.databaseUrl, {
    applicationName: "hyperion-storage-estimates",
    readOnly: true,
    maxConnections: 1,
  });
  try {
    const estimates = [];
    for (const table of KNOWN_TABLES) {
      try {
        const result = await db.query(
          `SELECT
             $1::text AS table_name,
             reltuples::bigint AS estimated_rows,
             pg_table_size(c.oid) AS table_bytes,
             pg_indexes_size(c.oid) AS index_bytes,
             pg_total_relation_size(c.oid) AS total_bytes,
             'estimate' AS count_kind
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relname = $1`,
          [table],
        );
        if (result.rows.length === 0) {
          estimates.push({ table, unavailable: true, detail: "relation not found" });
        } else {
          estimates.push(result.rows[0]);
        }
      } catch (error) {
        estimates.push({
          table,
          unavailable: true,
          detail: error instanceof Error ? error.message : "permission or catalog access denied",
        });
      }
    }
    process.stdout.write(`${JSON.stringify({ estimateKind: "PostgreSQL catalog estimates", tables: estimates }, null, 2)}\n`);
  } finally {
    await db.close();
  }
}

await run().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : "storage estimate failed"}\n`);
  process.exitCode = 1;
});
