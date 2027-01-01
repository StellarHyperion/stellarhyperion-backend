/**
 * Offline JSON inventory of checked-in migrations.
 *
 * Reads migration files only; never connects to PostgreSQL.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { buildMigrationInventory } from "../db/migration-inventory.js";

export interface MigrationInventoryCliIo {
  readonly stdout: (output: string) => void;
  readonly stderr: (output: string) => void;
}

export async function runMigrationInventoryCli(
  argv: readonly string[],
  io: MigrationInventoryCliIo = {
    stdout: (output) => process.stdout.write(output),
    stderr: (output) => process.stderr.write(output),
  },
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.stdout(
      "Usage: npm run migration:inventory -- [--migrations-dir <path>]\n" +
        "Prints a JSON inventory of checked-in migration ordering and SQL relation references.\n" +
        "No PostgreSQL connection is used; unknown relations are reported as unresolved.\n",
    );
    return 0;
  }

  let migrationsDir = resolve(process.cwd(), "migrations");
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--migrations-dir") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        io.stderr("Error: --migrations-dir requires a path\n");
        return 2;
      }
      migrationsDir = resolve(process.cwd(), value);
      index += 1;
    } else {
      io.stderr(`Error: unknown option: ${arg ?? ""}\n`);
      return 2;
    }
  }

  const inventory = await buildMigrationInventory(migrationsDir);
  io.stdout(`${JSON.stringify(inventory, null, 2)}\n`);
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;

if (invokedDirectly) {
  process.exitCode = await runMigrationInventoryCli(process.argv.slice(2));
}
