export type DeploymentKind = "serverless" | "continuous";

export interface ConnectionPoolSizing {
  readonly name: string;
  readonly maxConnections: number;
}

export interface ConnectionBudgetExample {
  readonly name: string;
  readonly kind: DeploymentKind;
  readonly instances: number;
  readonly pools: readonly ConnectionPoolSizing[];
  readonly databaseBudget: number;
}

export interface ConnectionBudgetFixture {
  readonly databaseBudget: number;
  readonly examples: readonly ConnectionBudgetExample[];
}

export interface ConnectionBudgetResult {
  readonly name: string;
  readonly kind: DeploymentKind;
  readonly instances: number;
  readonly connectionsPerInstance: number;
  readonly maximumOpenConnections: number;
  readonly databaseBudget: number;
}

export class ConnectionBudgetExceededError extends Error {
  readonly example: string;
  readonly maximumOpenConnections: number;
  readonly databaseBudget: number;

  constructor(example: string, maximumOpenConnections: number, databaseBudget: number) {
    super(
      `Connection budget exceeded for ${example}: ${maximumOpenConnections} maximum open connections exceeds the stated database budget of ${databaseBudget}.`,
    );
    this.name = "ConnectionBudgetExceededError";
    this.example = example;
    this.maximumOpenConnections = maximumOpenConnections;
    this.databaseBudget = databaseBudget;
  }
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new RangeError(`${label} must be a positive integer.`);
  return value;
}

/** Derives the worst-case open PostgreSQL sessions from deployed instances and pool limits. */
export function deriveMaximumOpenConnections(
  example: ConnectionBudgetExample,
): ConnectionBudgetResult {
  const instances = positiveInteger(example.instances, `${example.name}.instances`);
  const databaseBudget = positiveInteger(example.databaseBudget, `${example.name}.databaseBudget`);
  if (example.pools.length === 0)
    throw new RangeError(`${example.name}.pools must contain at least one pool.`);

  let connectionsPerInstance = 0;
  for (const pool of example.pools) {
    if (pool.name.trim().length === 0)
      throw new RangeError(`${example.name}.pools contains a pool without a name.`);
    connectionsPerInstance += positiveInteger(
      pool.maxConnections,
      `${example.name}.${pool.name}.maxConnections`,
    );
  }
  const maximumOpenConnections = instances * connectionsPerInstance;
  if (!Number.isSafeInteger(maximumOpenConnections))
    throw new RangeError(`${example.name} has an unrepresentable connection total.`);

  return {
    name: example.name,
    kind: example.kind,
    instances,
    connectionsPerInstance,
    maximumOpenConnections,
    databaseBudget,
  };
}

/** Verify all published sizing examples before a fixture or documented recommendation is used. */
export function verifyConnectionBudgetFixture(
  fixture: ConnectionBudgetFixture,
): readonly ConnectionBudgetResult[] {
  const totalBudget = positiveInteger(fixture.databaseBudget, "databaseBudget");
  if (fixture.examples.length === 0)
    throw new RangeError("database connection budget fixture must contain at least one example.");

  const results = fixture.examples.map(deriveMaximumOpenConnections);
  for (const result of results) {
    if (result.databaseBudget > totalBudget)
      throw new RangeError(
        `Connection budget for ${result.name} exceeds the fixture database budget of ${totalBudget}.`,
      );
    if (result.maximumOpenConnections > result.databaseBudget)
      throw new ConnectionBudgetExceededError(
        result.name,
        result.maximumOpenConnections,
        result.databaseBudget,
      );
  }
  return results;
}
