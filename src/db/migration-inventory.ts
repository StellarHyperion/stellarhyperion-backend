/**
 * Offline inventory of checked-in SQL migrations.
 *
 * Reads migration files only; never connects to PostgreSQL. Unknown relations are reported as
 * unresolved rather than inferred from a live database.
 */
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

export const MIGRATION_FILE_PATTERN = /^\d{13}_[a-z0-9-]+\.sql$/;

export interface MigrationSqlReference {
  readonly relation: string;
  readonly statement: string;
  readonly resolved: boolean;
}

export interface MigrationInventoryEntry {
  readonly file: string;
  readonly name: string;
  readonly order: number;
  readonly references: readonly MigrationSqlReference[];
}

export interface MigrationInventory {
  readonly directory: string;
  readonly ordered: true;
  readonly migrations: readonly MigrationInventoryEntry[];
  readonly unresolvedRelations: readonly string[];
}

const STATEMENT_PATTERNS: readonly { readonly statement: string; readonly pattern: RegExp }[] = [
  {
    statement: "create_table",
    pattern: /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z_"][\w".]*)/gi,
  },
  {
    statement: "alter_table",
    pattern: /\bALTER\s+TABLE\s+(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?([a-zA-Z_"][\w".]*)/gi,
  },
  { statement: "drop_table", pattern: /\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([a-zA-Z_"][\w".]*)/gi },
  { statement: "insert_into", pattern: /\bINSERT\s+INTO\s+([a-zA-Z_"][\w".]*)/gi },
  { statement: "update", pattern: /\bUPDATE\s+(?:ONLY\s+)?([a-zA-Z_"][\w".]*)/gi },
  { statement: "delete_from", pattern: /\bDELETE\s+FROM\s+(?:ONLY\s+)?([a-zA-Z_"][\w".]*)/gi },
  { statement: "from", pattern: /\bFROM\s+(?:ONLY\s+)?([a-zA-Z_"][\w".]*)/gi },
  { statement: "join", pattern: /\bJOIN\s+(?:ONLY\s+)?([a-zA-Z_"][\w".]*)/gi },
  {
    statement: "create_index_on",
    pattern:
      /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?[a-zA-Z_"][\w".]*\s+ON\s+(?:ONLY\s+)?([a-zA-Z_"][\w".]*)/gi,
  },
  { statement: "references", pattern: /\bREFERENCES\s+([a-zA-Z_"][\w".]*)/gi },
  { statement: "truncate", pattern: /\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?([a-zA-Z_"][\w".]*)/gi },
];

const IGNORED_RELATIONS = new Set([
  "select",
  "lateral",
  "unnest",
  "generate_series",
  "values",
  "only",
]);

function normalizeRelation(token: string): string | null {
  const cleaned = token.trim().replace(/[;,()]+$/g, "");
  if (cleaned === "" || cleaned.startsWith("(")) return null;
  const parts = cleaned
    .split(".")
    .map((part) => part.trim().replace(/^"(.*)"$/s, "$1"))
    .filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  const normalized = parts.join(".").toLowerCase();
  if (IGNORED_RELATIONS.has(normalized)) return null;
  if (cleaned.includes("(")) return null;
  if (!/^[a-z_"][a-z0-9_".]*$/i.test(cleaned)) return null;
  return normalized;
}

function stripSqlComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

function collectReferences(source: string): Omit<MigrationSqlReference, "resolved">[] {
  const sql = stripSqlComments(source);
  const refs: Omit<MigrationSqlReference, "resolved">[] = [];
  const seen = new Set<string>();
  for (const { statement, pattern } of STATEMENT_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of sql.matchAll(pattern)) {
      const relation = normalizeRelation(match[1] ?? "");
      if (relation === null) continue;
      const key = `${statement}:${relation}`;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({ relation, statement });
    }
  }
  return refs;
}

function collectDefinedRelations(source: string): Set<string> {
  const sql = stripSqlComments(source);
  const defined = new Set<string>();
  const patterns = [
    /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z_"][\w".]*)/gi,
    /\bCREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+([a-zA-Z_"][\w".]*)/gi,
    /\bCREATE\s+MATERIALIZED\s+VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z_"][\w".]*)/gi,
    /\bCREATE\s+SEQUENCE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z_"][\w".]*)/gi,
    /\bCREATE\s+TYPE\s+([a-zA-Z_"][\w".]*)/gi,
  ];
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    for (const match of sql.matchAll(pattern)) {
      const relation = normalizeRelation(match[1] ?? "");
      if (relation !== null) defined.add(relation);
    }
  }
  return defined;
}

export async function buildMigrationInventory(
  migrationsDir = resolve(process.cwd(), "migrations"),
): Promise<MigrationInventory> {
  const files = (await readdir(migrationsDir))
    .filter((name) => MIGRATION_FILE_PATTERN.test(name))
    .sort((a, b) => a.localeCompare(b));

  const sources = await Promise.all(
    files.map(async (file) => ({
      file,
      name: file.slice(0, -4),
      source: await readFile(resolve(migrationsDir, file), "utf8"),
    })),
  );

  // Resolve only against relations explicitly created by checked-in migrations.
  // Anything else is reported unresolved (not inferred from a database/catalog).
  const defined = new Set<string>();
  for (const entry of sources) {
    for (const relation of collectDefinedRelations(entry.source)) defined.add(relation);
  }

  const unresolved = new Set<string>();
  const migrations = sources.map((entry, index) => {
    const references = collectReferences(entry.source).map((ref) => {
      const resolved = defined.has(ref.relation);
      if (!resolved) unresolved.add(ref.relation);
      return { ...ref, resolved };
    });
    return {
      file: entry.file,
      name: entry.name,
      order: index + 1,
      references,
    };
  });

  return {
    directory: migrationsDir,
    ordered: true,
    migrations,
    unresolvedRelations: [...unresolved].sort(),
  };
}
