import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runMigrationManifestCli } from "../../src/cli/migration-manifest.js";
import {
  MIGRATION_MANIFEST_FILENAME,
  MigrationManifestError,
  buildMigrationManifest,
  compareMigrationManifest,
  formatMigrationManifestDifferences,
  parseMigrationManifest,
  readMigrationManifest,
  serializeMigrationManifest,
} from "../../src/db/migration-manifest.js";
import { packagedMigrationManifestProblem } from "../../src/db/schema.js";

const directories: string[] = [];

function tempMigrations(files: Readonly<Record<string, string>>): string {
  const directory = mkdtempSync(join(tmpdir(), "hyperion-migrations-"));
  directories.push(directory);
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(directory, name), sql);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const FIRST = "1790900000000_initial-schema.sql";
const SECOND = "1791000000000_cursor-block-hash.sql";

function cliHarness() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (output: string) => {
        stdout += output;
      },
      stderr: (output: string) => {
        stderr += output;
      },
    },
    output: () => ({ stdout, stderr }),
  };
}

describe("migration checksum manifest", () => {
  it("builds a deterministic ordered manifest from packaged SQL files", () => {
    const directory = tempMigrations({
      [SECOND]: "ALTER TABLE cursor ADD COLUMN hash text;\n",
      [FIRST]: "CREATE TABLE cursor (id bigint);\n",
      "notes.json": "{}",
    });
    const manifest = buildMigrationManifest(directory);
    expect(manifest.version).toBe(1);
    expect(manifest.algorithm).toBe("sha256");
    expect(manifest.migrations.map((entry) => entry.file)).toEqual([FIRST, SECOND]);
    expect(manifest.migrations.every((entry) => /^[0-9a-f]{64}$/.test(entry.sha256))).toBe(true);
    expect(buildMigrationManifest(directory)).toEqual(manifest);
    expect(serializeMigrationManifest(manifest)).toBe(`${JSON.stringify(manifest, null, 2)}\n`);
    expect(parseMigrationManifest(serializeMigrationManifest(manifest))).toEqual(manifest);
  });

  it("reports a changed historical migration with the file name and both digests", () => {
    const directory = tempMigrations({
      [FIRST]: "CREATE TABLE cursor (id bigint);\n",
      [SECOND]: "SELECT 1;\n",
    });
    const manifest = buildMigrationManifest(directory);
    writeFileSync(join(directory, FIRST), "CREATE TABLE cursor (id bigint, note text);\n");
    const differences = compareMigrationManifest(manifest, directory);
    expect(differences).toHaveLength(1);
    expect(differences[0]).toMatchObject({ file: FIRST, kind: "modified" });
    expect(differences[0]?.expected).toBe(manifest.migrations[0]?.sha256);
    expect(differences[0]?.actual).not.toBe(manifest.migrations[0]?.sha256);
    const report = formatMigrationManifestDifferences(differences);
    expect(report).toContain(`modified ${FIRST}`);
    expect(report).toContain(`manifest sha256: ${manifest.migrations[0]?.sha256 ?? ""}`);
    expect(report).toContain(`packaged sha256: ${differences[0]?.actual ?? ""}`);
  });

  it("reports added and removed migrations", () => {
    const directory = tempMigrations({ [FIRST]: "CREATE TABLE cursor (id bigint);\n" });
    const manifest = buildMigrationManifest(directory);
    const third = "1791100000000_new-step.sql";
    writeFileSync(join(directory, third), "SELECT 2;\n");
    unlinkSync(join(directory, FIRST));
    const differences = compareMigrationManifest(manifest, directory);
    expect(differences.map((difference) => [difference.file, difference.kind])).toEqual([
      [FIRST, "removed"],
      [third, "added"],
    ]);
  });

  it("rejects malformed, unsorted or tampered manifests", () => {
    const directory = tempMigrations({
      [FIRST]: "CREATE TABLE cursor (id bigint);\n",
      [SECOND]: "SELECT 1;\n",
    });
    const manifest = buildMigrationManifest(directory);
    expect(() => parseMigrationManifest("not json")).toThrow(MigrationManifestError);
    expect(() =>
      parseMigrationManifest(
        JSON.stringify({
          ...manifest,
          migrations: [...manifest.migrations].reverse(),
        }),
      ),
    ).toThrow(/not sorted/);
    const tampered = {
      ...manifest,
      migrations: manifest.migrations.map((entry, index) =>
        index === 0 ? { ...entry, sha256: "0".repeat(64) } : entry,
      ),
    };
    expect(() => parseMigrationManifest(JSON.stringify(tampered))).toThrow(
      /does not match its migration entries/,
    );
    expect(() => readMigrationManifest(join(directory, "absent.json"))).toThrow(
      /missing or unreadable/,
    );
  });

  it("writes and checks the manifest through the offline CLI", () => {
    const directory = tempMigrations({ [FIRST]: "CREATE TABLE cursor (id bigint);\n" });
    const manifestPath = join(directory, "cli-manifest.json");
    const write = cliHarness();
    expect(
      runMigrationManifestCli(
        ["--write", "--migrations-dir", directory, "--manifest", manifestPath],
        write.io,
      ),
    ).toBe(0);
    expect(readMigrationManifest(manifestPath).migrations).toHaveLength(1);

    const check = cliHarness();
    expect(
      runMigrationManifestCli(
        ["--check", "--migrations-dir", directory, "--manifest", manifestPath],
        check.io,
      ),
    ).toBe(0);
    expect(check.output().stdout).toContain("matches the packaged migrations");

    writeFileSync(join(directory, FIRST), "CREATE TABLE cursor (id bigint, changed boolean);\n");
    const failed = cliHarness();
    expect(
      runMigrationManifestCli(
        ["--check", "--migrations-dir", directory, "--manifest", manifestPath],
        failed.io,
      ),
    ).toBe(1);
    expect(failed.output().stderr).toContain(`modified ${FIRST}`);

    const invalid = cliHarness();
    expect(runMigrationManifestCli([], invalid.io)).toBe(2);
  });

  it("reports a stale manifest as a schema admission problem without a database", () => {
    const directory = tempMigrations({ [FIRST]: "CREATE TABLE cursor (id bigint);\n" });
    const manifestPath = join(directory, "schema-manifest.json");
    writeFileSync(manifestPath, serializeMigrationManifest(buildMigrationManifest(directory)));
    expect(packagedMigrationManifestProblem(directory, manifestPath)).toBeNull();
    writeFileSync(join(directory, FIRST), "CREATE TABLE cursor (id bigint, changed boolean);\n");
    const problem = packagedMigrationManifestProblem(directory, manifestPath);
    expect(problem).toContain(`modified ${FIRST}`);
    expect(problem).toContain("does not match the packaged SQL migrations");
  });

  it("matches the checked-in manifest to the packaged repository migrations", () => {
    const root = resolve(import.meta.dirname, "../..");
    const packaged = buildMigrationManifest(join(root, "migrations"));
    const checkedIn = parseMigrationManifest(
      readFileSync(join(root, MIGRATION_MANIFEST_FILENAME), "utf8"),
    );
    expect(checkedIn).toEqual(packaged);
  });
});
