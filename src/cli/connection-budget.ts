import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  type ConnectionBudgetFixture,
  verifyConnectionBudgetFixture,
} from "../db/connection-budget.js";

function main(): void {
  const fixturePath = resolve(process.argv[2] ?? "test/fixtures/connection-budgets.json");
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as ConnectionBudgetFixture;
  const results = verifyConnectionBudgetFixture(fixture);

  for (const result of results) {
    process.stdout.write(
      `${result.name}: ${result.instances} ${result.kind} instance(s) x ${result.connectionsPerInstance} connections = ${result.maximumOpenConnections}/${result.databaseBudget} open-connection budget\n`,
    );
  }
}

main();
