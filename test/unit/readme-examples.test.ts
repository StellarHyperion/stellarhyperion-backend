/**
 * Replays the README's curl examples against a fixture-backed API so a renamed route, a stale
 * port or an unsupported flag is reported by example name instead of discovered by a reader.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { loadConfig } from "../../src/config/config.js";
import type { Database } from "../../src/db/pool.js";
import { buildServer } from "../../src/http/server.js";
import { completeEnv } from "../helpers.js";
import { capturingLogger } from "../stellar-fakes.js";
import {
  extractCurlExamples,
  formatIssues,
  parseCurl,
  verifyCurlExamples,
} from "../tooling/readme-examples.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Fixture database: every query succeeds with an empty, well-formed result. */
class FixtureDb {
  query(text: string): Promise<{ rows: readonly Record<string, unknown>[]; rowCount: number }> {
    if (text.includes("/* historical_coverage_snapshot */"))
      return Promise.resolve({
        rows: [
          {
            snapshot: {
              historyGaps: { open: "0", reconciling: "0", reconciled: "0" },
              sources: [],
            },
          },
        ],
        rowCount: 1,
      });
    return Promise.resolve({ rows: [], rowCount: 0 });
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }
}

/** The origins a reader can reach: the rehearsal compose file's published API port on loopback. */
function rehearsalOrigins(): string[] {
  const compose = readFileSync(join(ROOT, "docker-compose.rehearsal.yml"), "utf8");
  const ports = [...compose.matchAll(/"127\.0\.0\.1:(\d+):8080"/g)].map((match) => match[1]);
  return ports.flatMap((port) => [`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
}

function fixtureServer() {
  return buildServer({
    config: loadConfig({ env: completeEnv() }),
    logger: capturingLogger().logger,
    db: new FixtureDb() as unknown as Database,
    readiness: [],
  });
}

describe("README curl examples", () => {
  const origins = rehearsalOrigins();

  it("finds the documented examples and the rehearsal API origin", () => {
    expect(origins.length).toBeGreaterThan(0);
    expect(
      extractCurlExamples(readFileSync(join(ROOT, "README.md"), "utf8")).length,
    ).toBeGreaterThan(0);
  });

  it("replays every README curl example against the fixture service", async () => {
    const examples = extractCurlExamples(readFileSync(join(ROOT, "README.md"), "utf8"));
    const app = fixtureServer();
    try {
      const issues = await verifyCurlExamples(examples, app, origins);
      expect(issues, `Stale README curl examples:\n${formatIssues(issues)}`).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("reports stale paths, flags and origins by example name", async () => {
    const markdown = [
      "## Probes",
      "```bash",
      "curl --fail http://127.0.0.1:58080/v1/no-such-route",
      "curl --fail --retry-all-errors http://127.0.0.1:58080/health",
      "curl -sS \\",
      "  http://127.0.0.1:9999/health",
      "```",
      "```json",
      '{ "curl": "not a command" }',
      "```",
    ].join("\n");
    const examples = extractCurlExamples(markdown);
    expect(examples.map((example) => example.name)).toEqual([
      "Probes › curl #1 (README.md:3)",
      "Probes › curl #2 (README.md:4)",
      "Probes › curl #3 (README.md:5)",
    ]);
    const app = fixtureServer();
    try {
      const issues = await verifyCurlExamples(examples, app, ["http://127.0.0.1:58080"]);
      expect(issues).toEqual([
        {
          example: "Probes › curl #1 (README.md:3)",
          problem: "stale path /v1/no-such-route: route not found",
        },
        {
          example: "Probes › curl #2 (README.md:4)",
          problem: 'unsupported or stale flag "--retry-all-errors"',
        },
        {
          example: "Probes › curl #3 (README.md:5)",
          problem: "stale origin http://127.0.0.1:9999; expected one of http://127.0.0.1:58080",
        },
      ]);
    } finally {
      await app.close();
    }
  });

  it("parses quoted headers, bundled short flags and read-only methods", () => {
    const parsed = parseCurl(
      `curl -fsS -H 'Accept: application/json' -X GET "http://127.0.0.1:58080/v1/transfers?limit=5"`,
      ["http://127.0.0.1:58080"],
    );
    expect(parsed).toMatchObject({
      method: "GET",
      fail: true,
      headers: { Accept: "application/json" },
    });
    expect(
      parseCurl("curl -X POST http://127.0.0.1:58080/v1/transfers", ["http://127.0.0.1:58080"]),
    ).toEqual({ problems: ["method POST is not a read-only API example"] });
  });
});
