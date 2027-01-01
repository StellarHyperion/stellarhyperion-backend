/**
 * Offline sha256 checksum manifest of packaged SQL migrations.
 *
 * Reads migration files only; never connects to PostgreSQL. Entries are ordered by file name and
 * hashed over the exact file bytes, so the manifest file is deterministic across machines and a
 * changed historical migration shows up as one digest line in review.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { MIGRATION_FILE_PATTERN } from "./migration-inventory.js";

export const MIGRATION_MANIFEST_FILENAME = "migrations-manifest.json";
export const MIGRATION_MANIFEST_VERSION = 1;
export const MIGRATION_MANIFEST_ALGORITHM = "sha256";

const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface MigrationChecksumEntry {
  readonly file: string;
  readonly sha256: string;
}

export interface MigrationChecksumManifest {
  readonly version: 1;
  readonly algorithm: "sha256";
  /** Digest of the ordered entry lines, so any single-file change also changes this value. */
  readonly digest: string;
  readonly migrations: readonly MigrationChecksumEntry[];
}

export type MigrationManifestDifferenceKind = "modified" | "removed" | "added";

export interface MigrationManifestDifference {
  readonly file: string;
  readonly kind: MigrationManifestDifferenceKind;
  /** Digest recorded in the manifest, or null when the file is not listed. */
  readonly expected: string | null;
  /** Digest of the packaged file, or null when the file is absent. */
  readonly actual: string | null;
}

export class MigrationManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationManifestError";
  }
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sha256Hex(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export function migrationManifestDigest(entries: readonly MigrationChecksumEntry[]): string {
  return sha256Hex(entries.map((entry) => `${entry.file}\t${entry.sha256}\n`).join(""));
}

export function listMigrationFiles(migrationsDirectory: string): readonly string[] {
  let names: string[];
  try {
    names = readdirSync(migrationsDirectory);
  } catch {
    throw new MigrationManifestError(`Migration directory is unreadable: ${migrationsDirectory}.`);
  }
  return names.filter((name) => MIGRATION_FILE_PATTERN.test(name)).sort(compareNames);
}

export function buildMigrationManifest(migrationsDirectory: string): MigrationChecksumManifest {
  const migrations = listMigrationFiles(migrationsDirectory).map((file) => ({
    file,
    sha256: sha256Hex(readFileSync(resolve(migrationsDirectory, file))),
  }));
  if (migrations.length === 0)
    throw new MigrationManifestError(`No packaged SQL migrations found in ${migrationsDirectory}.`);
  return {
    version: MIGRATION_MANIFEST_VERSION,
    algorithm: MIGRATION_MANIFEST_ALGORITHM,
    digest: migrationManifestDigest(migrations),
    migrations,
  };
}

export function serializeMigrationManifest(manifest: MigrationChecksumManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function parseMigrationManifest(source: string): MigrationChecksumManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new MigrationManifestError("Migration checksum manifest is not valid JSON.");
  }
  if (!isRecord(parsed))
    throw new MigrationManifestError("Migration checksum manifest must be a JSON object.");
  if (parsed.version !== MIGRATION_MANIFEST_VERSION)
    throw new MigrationManifestError(
      `Unsupported migration checksum manifest version: ${String(parsed.version)}.`,
    );
  if (parsed.algorithm !== MIGRATION_MANIFEST_ALGORITHM)
    throw new MigrationManifestError(
      `Unsupported migration checksum manifest algorithm: ${String(parsed.algorithm)}.`,
    );
  if (typeof parsed.digest !== "string" || !SHA256_HEX.test(parsed.digest))
    throw new MigrationManifestError("Migration checksum manifest digest is malformed.");
  if (!Array.isArray(parsed.migrations))
    throw new MigrationManifestError("Migration checksum manifest migrations must be an array.");

  const entries: MigrationChecksumEntry[] = [];
  const seen = new Set<string>();
  let previous: string | null = null;
  for (const raw of parsed.migrations as readonly unknown[]) {
    if (!isRecord(raw))
      throw new MigrationManifestError("Migration checksum manifest entries must be objects.");
    const { file, sha256 } = raw;
    if (typeof file !== "string" || !MIGRATION_FILE_PATTERN.test(file))
      throw new MigrationManifestError(
        `Migration checksum manifest entry has an invalid file name: ${String(file)}.`,
      );
    if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256))
      throw new MigrationManifestError(
        `Migration checksum manifest entry for ${file} has a malformed sha256 digest.`,
      );
    if (seen.has(file))
      throw new MigrationManifestError(`Migration checksum manifest lists ${file} more than once.`);
    if (previous !== null && compareNames(previous, file) >= 0)
      throw new MigrationManifestError(
        "Migration checksum manifest entries are not sorted by file name.",
      );
    seen.add(file);
    previous = file;
    entries.push({ file, sha256 });
  }
  const digest = migrationManifestDigest(entries);
  if (digest !== parsed.digest)
    throw new MigrationManifestError(
      "Migration checksum manifest digest does not match its migration entries; regenerate it with npm run migration:manifest.",
    );
  return {
    version: MIGRATION_MANIFEST_VERSION,
    algorithm: MIGRATION_MANIFEST_ALGORITHM,
    digest: parsed.digest,
    migrations: entries,
  };
}

export function readMigrationManifest(manifestPath: string): MigrationChecksumManifest {
  let source: string;
  try {
    source = readFileSync(manifestPath, "utf8");
  } catch {
    throw new MigrationManifestError(
      `Migration checksum manifest is missing or unreadable at ${manifestPath}; generate it with npm run migration:manifest.`,
    );
  }
  return parseMigrationManifest(source);
}

export function compareMigrationManifest(
  manifest: MigrationChecksumManifest,
  migrationsDirectory: string,
): readonly MigrationManifestDifference[] {
  const listed = new Map(manifest.migrations.map((entry) => [entry.file, entry.sha256]));
  const packaged = new Map(
    buildMigrationManifest(migrationsDirectory).migrations.map((entry) => [
      entry.file,
      entry.sha256,
    ]),
  );
  const differences: MigrationManifestDifference[] = [];
  for (const entry of manifest.migrations) {
    const actual = packaged.get(entry.file) ?? null;
    if (actual === null) {
      differences.push({ file: entry.file, kind: "removed", expected: entry.sha256, actual: null });
    } else if (actual !== entry.sha256) {
      differences.push({ file: entry.file, kind: "modified", expected: entry.sha256, actual });
    }
  }
  for (const [file, actual] of packaged) {
    if (!listed.has(file)) differences.push({ file, kind: "added", expected: null, actual });
  }
  return differences.sort((a, b) => compareNames(a.file, b.file));
}

export function formatMigrationManifestDifferences(
  differences: readonly MigrationManifestDifference[],
  manifestName = MIGRATION_MANIFEST_FILENAME,
): string {
  if (differences.length === 0) return "";
  const lines = [`${manifestName} does not match the packaged SQL migrations:`];
  for (const difference of differences) {
    if (difference.kind === "modified") {
      lines.push(
        `  modified ${difference.file}`,
        `    manifest sha256: ${difference.expected ?? "absent"}`,
        `    packaged sha256: ${difference.actual ?? "absent"}`,
      );
    } else if (difference.kind === "removed") {
      lines.push(
        `  removed ${difference.file} (listed in the manifest, absent from the packaged files)`,
        `    manifest sha256: ${difference.expected ?? "absent"}`,
      );
    } else {
      lines.push(
        `  added ${difference.file} (packaged, not listed in the manifest)`,
        `    packaged sha256: ${difference.actual ?? "absent"}`,
      );
    }
  }
  lines.push(
    "Run npm run migration:manifest to regenerate the manifest after reviewing the change.",
  );
  return `${lines.join("\n")}\n`;
}
