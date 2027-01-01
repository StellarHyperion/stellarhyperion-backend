/**
 * Offline sha256 checksum manifest for packaged SQL migrations.
 *
 * Reads migration files only; never connects to PostgreSQL.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  MIGRATION_MANIFEST_FILENAME,
  MigrationManifestError,
  buildMigrationManifest,
  compareMigrationManifest,
  formatMigrationManifestDifferences,
  readMigrationManifest,
  serializeMigrationManifest,
} from "../db/migration-manifest.js";

export interface MigrationManifestCliIo {
  readonly stdout: (output: string) => void;
  readonly stderr: (output: string) => void;
}

const USAGE =
  "Usage: migration:manifest --write | --check [--migrations-dir <path>] [--manifest <path>]\n" +
  "Generates or verifies the offline sha256 checksum manifest of packaged SQL migrations.\n" +
  "No PostgreSQL connection is used.\n";

export function runMigrationManifestCli(
  argv: readonly string[],
  io: MigrationManifestCliIo = {
    stdout: (output) => process.stdout.write(output),
    stderr: (output) => process.stderr.write(output),
  },
): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.stdout(USAGE);
    return 0;
  }

  let mode: "write" | "check" | null = null;
  let migrationsDirectory = resolve(process.cwd(), "migrations");
  let manifestPath = resolve(process.cwd(), MIGRATION_MANIFEST_FILENAME);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--write" || arg === "--check") {
      const next = arg === "--write" ? "write" : "check";
      if (mode !== null && mode !== next) {
        io.stderr("Error: choose exactly one of --write or --check\n");
        return 2;
      }
      mode = next;
    } else if (arg === "--migrations-dir" || arg === "--manifest") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        io.stderr(`Error: ${arg} requires a path\n`);
        return 2;
      }
      if (arg === "--migrations-dir") migrationsDirectory = resolve(process.cwd(), value);
      else manifestPath = resolve(process.cwd(), value);
      index += 1;
    } else {
      io.stderr(`Error: unknown option: ${arg ?? ""}\n`);
      return 2;
    }
  }
  if (mode === null) {
    io.stderr("Error: specify --write or --check\n");
    return 2;
  }

  try {
    if (mode === "write") {
      const manifest = buildMigrationManifest(migrationsDirectory);
      writeFileSync(manifestPath, serializeMigrationManifest(manifest), "utf8");
      io.stdout(
        `Wrote ${manifestPath} with ${manifest.migrations.length} migrations (sha256 ${manifest.digest}).\n`,
      );
      return 0;
    }
    const manifest = readMigrationManifest(manifestPath);
    const differences = compareMigrationManifest(manifest, migrationsDirectory);
    if (differences.length === 0) {
      io.stdout(
        `${manifestPath} matches the packaged migrations (${manifest.migrations.length} files, sha256 ${manifest.digest}).\n`,
      );
      return 0;
    }
    io.stderr(formatMigrationManifestDifferences(differences, manifestPath));
    return 1;
  } catch (error) {
    if (error instanceof MigrationManifestError) {
      io.stderr(`Error: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;

if (invokedDirectly) {
  process.exitCode = runMigrationManifestCli(process.argv.slice(2));
}
