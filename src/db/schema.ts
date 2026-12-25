import { fileURLToPath } from "node:url";
import {
  MIGRATION_MANIFEST_FILENAME,
  MigrationManifestError,
  compareMigrationManifest,
  formatMigrationManifestDifferences,
  listMigrationFiles,
  readMigrationManifest,
} from "./migration-manifest.js";
import type { Queryable } from "./pool.js";

const MIGRATIONS_DIRECTORY = fileURLToPath(new URL("../../migrations/", import.meta.url));
const MIGRATION_MANIFEST_PATH = fileURLToPath(
  new URL(`../../${MIGRATION_MANIFEST_FILENAME}`, import.meta.url),
);

const REQUIRED_MIGRATIONS = listMigrationFiles(MIGRATIONS_DIRECTORY).map((file) =>
  file.slice(0, -4),
);
export const EXPECTED_SCHEMA_VERSION = REQUIRED_MIGRATIONS.at(-1) ?? "unavailable";
const MIGRATION_HISTORY_FOR_CURRENT_SCHEMA =
  "SELECT name FROM pgmigrations " +
  "WHERE tableoid = to_regclass(format('%I.pgmigrations', current_schema()))";

/** Returns null when the packaged SQL files match the reviewed checksum manifest, else the diff. */
export function packagedMigrationManifestProblem(
  migrationsDirectory = MIGRATIONS_DIRECTORY,
  manifestPath = MIGRATION_MANIFEST_PATH,
): string | null {
  try {
    const manifest = readMigrationManifest(manifestPath);
    const differences = compareMigrationManifest(manifest, migrationsDirectory);
    return differences.length === 0
      ? null
      : formatMigrationManifestDifferences(differences, MIGRATION_MANIFEST_FILENAME).trimEnd();
  } catch (error) {
    if (error instanceof MigrationManifestError) return error.message;
    throw error;
  }
}

const PACKAGED_MANIFEST_PROBLEM = packagedMigrationManifestProblem();

export class SchemaIncompatibleError extends Error {
  constructor(
    readonly expected: string,
    readonly applied: string | null,
    readonly reason: string | null = null,
  ) {
    super(
      reason === null
        ? `Database schema admission failed: this build requires ${expected}. Apply the shipped migrations with npm run migrate:up before startup; schema checks never run migrations.`
        : `Database schema admission failed: ${reason}\nRebuild this release from the verified commit; schema checks never run migrations.`,
    );
    this.name = "SchemaIncompatibleError";
  }
}
export async function checkSchemaCompatibility(
  db: Queryable,
  expectedVersion = EXPECTED_SCHEMA_VERSION,
): Promise<void> {
  if (PACKAGED_MANIFEST_PROBLEM !== null)
    throw new SchemaIncompatibleError(EXPECTED_SCHEMA_VERSION, null, PACKAGED_MANIFEST_PROBLEM);
  if (expectedVersion !== EXPECTED_SCHEMA_VERSION || REQUIRED_MIGRATIONS.length === 0)
    throw new SchemaIncompatibleError(EXPECTED_SCHEMA_VERSION, null);
  let rows;
  try {
    rows = (
      await db.query(`${MIGRATION_HISTORY_FOR_CURRENT_SCHEMA} ORDER BY name`)
    ).rows;
  } catch {
    throw new SchemaIncompatibleError(expectedVersion, null);
  }
  const applied = rows.map((row) => String(row.name));
  const required = new Set(REQUIRED_MIGRATIONS);
  const appliedSet = new Set(applied);
  const missing = REQUIRED_MIGRATIONS.filter((name) => !appliedSet.has(name));
  const unexpected = applied.filter((name) => !required.has(name));
  if (missing.length > 0 || unexpected.length > 0) {
    const reasons: string[] = [];
    if (missing.length > 0) reasons.push(`missing required migrations: ${missing.join(", ")}`);
    if (unexpected.length > 0)
      reasons.push(`newer or foreign migrations: ${unexpected.join(", ")}`);
    throw new SchemaIncompatibleError(expectedVersion, applied.at(-1) ?? null, reasons.join("; "));
  }
  if (REQUIRED_MIGRATIONS.some((name, index) => name !== applied[index]))
    throw new SchemaIncompatibleError(
      expectedVersion,
      applied.at(-1) ?? null,
      "migration history order differs from this build",
    );
}
