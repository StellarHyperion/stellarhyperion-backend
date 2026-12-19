import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Database } from "../../src/db/pool.js";
import { LATEST_ROUTE_HEALTH_QUERY } from "../../src/http/routes/routes.js";

const CONNECTION = process.env.TEST_DATABASE_URL;
const suite = CONNECTION === undefined ? describe.skip : describe;
const SCHEMA = `route_health_plan_${process.pid}_${Date.now()}`;

interface PlanNode {
  readonly "Node Type"?: unknown;
  readonly "Actual Rows"?: unknown;
  readonly "Actual Loops"?: unknown;
  readonly Plans?: unknown;
}

function isPlanNode(value: unknown): value is PlanNode {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scanRows(node: PlanNode): number[] {
  const rows: number[] = [];
  const nodeType = node["Node Type"];
  if (typeof nodeType === "string" && nodeType.endsWith(" Scan")) {
    const actualRows = node["Actual Rows"];
    const actualLoops = node["Actual Loops"];
    if (typeof actualRows === "number" && typeof actualLoops === "number") {
      rows.push(actualRows * actualLoops);
    }
  }

  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) {
      if (isPlanNode(child)) rows.push(...scanRows(child));
    }
  }
  return rows;
}

suite("route health query plan", () => {
  let db: Database;
  let schemaCreated = false;

  beforeAll(async () => {
    db = Database.open(CONNECTION ?? "", {
      applicationName: "hyperion-route-health-plan-test",
      maxConnections: 1,
    });
    await db.query(`CREATE SCHEMA "${SCHEMA}"`);
    schemaCreated = true;
    await db.query(`SET search_path TO "${SCHEMA}"`);
    await db.query("CREATE TABLE route_health (LIKE public.route_health INCLUDING ALL)");
  });

  afterAll(async () => {
    try {
      if (schemaCreated) await db.query(`DROP SCHEMA "${SCHEMA}" CASCADE`);
    } finally {
      await db.close();
    }
  });

  it("reports scan rows for the latest-per-tuple read after compacting skewed history", async () => {
    await db.query(
      `INSERT INTO route_health
         (sampled_at, origin_chain, destination_chain, route, token, available)
       SELECT TIMESTAMPTZ '2026-01-01 00:00:00+00' + sample_no * INTERVAL '1 second',
              'origin-' || tuple_no,
              'destination',
              tuple_no % 4,
              'token-' || tuple_no,
              true
         FROM generate_series(1, 16) AS tuples(tuple_no)
         CROSS JOIN LATERAL generate_series(
           1, CASE WHEN tuple_no = 1 THEN 5000 ELSE 4 END
         ) AS samples(sample_no)`,
    );
    await db.query(
      `WITH ranked AS (
         SELECT id,
                row_number() OVER (
                  PARTITION BY origin_chain, destination_chain, route, token
                  ORDER BY id DESC
                ) AS sample_rank
           FROM route_health
       )
       DELETE FROM route_health
        WHERE id IN (SELECT id FROM ranked WHERE sample_rank > 1)`,
    );
    await db.query("VACUUM (FULL, ANALYZE) route_health");

    const { rows: latestRows } = await db.query(LATEST_ROUTE_HEALTH_QUERY);
    expect(latestRows).toHaveLength(16);

    const { rows } = await db.query(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${LATEST_ROUTE_HEALTH_QUERY}`,
    );
    const explain = rows[0]?.["QUERY PLAN"];
    if (!Array.isArray(explain) || !isPlanNode(explain[0])) {
      throw new Error("PostgreSQL did not return a JSON query plan.");
    }
    const scannedRows = scanRows(explain[0]);
    expect(scannedRows.length).toBeGreaterThan(0);
    console.info(
      JSON.stringify({
        event: "route_health_query_plan_after_compaction",
        tuples: latestRows.length,
        scanRows: scannedRows.reduce((total, rowsScanned) => total + rowsScanned, 0),
        scanNodes: scannedRows,
        plan: explain[0],
      }),
    );
  });
});
