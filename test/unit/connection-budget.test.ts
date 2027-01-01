import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  ConnectionBudgetExceededError,
  type ConnectionBudgetFixture,
  deriveMaximumOpenConnections,
  verifyConnectionBudgetFixture,
} from "../../src/db/connection-budget.js";

const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/connection-budgets.json", import.meta.url), "utf8"),
) as ConnectionBudgetFixture;

describe("PostgreSQL connection budget examples", () => {
  it("loads fixture-driven serverless and continuous sizing", () => {
    expect(
      verifyConnectionBudgetFixture(fixture).map((result) => result.maximumOpenConnections),
    ).toEqual([20, 20]);
  });

  it("derives the maximum open connections for all pools and instances", () => {
    expect(
      deriveMaximumOpenConnections({
        name: "continuous",
        kind: "continuous",
        instances: 3,
        pools: [
          { name: "writer", maxConnections: 10 },
          { name: "api", maxConnections: 10 },
        ],
        databaseBudget: 60,
      }),
    ).toMatchObject({
      connectionsPerInstance: 20,
      maximumOpenConnections: 60,
    });
  });

  it("fails when a published example exceeds its database budget", () => {
    expect(() =>
      verifyConnectionBudgetFixture({
        databaseBudget: 20,
        examples: [
          {
            name: "too-many-serverless",
            kind: "serverless",
            instances: 11,
            pools: [{ name: "api", maxConnections: 2 }],
            databaseBudget: 20,
          },
        ],
      }),
    ).toThrow(ConnectionBudgetExceededError);
  });

  it("rejects an example whose stated budget exceeds the fixture budget", () => {
    expect(() =>
      verifyConnectionBudgetFixture({
        databaseBudget: 20,
        examples: [
          {
            name: "oversized-budget",
            kind: "continuous",
            instances: 1,
            pools: [{ name: "writer", maxConnections: 10 }],
            databaseBudget: 21,
          },
        ],
      }),
    ).toThrow("fixture database budget");
  });
});
