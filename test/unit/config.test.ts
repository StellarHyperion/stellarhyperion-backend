import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { CHAINS } from "@hyperion/protocol";
import { loadConfig } from "../../src/config/config.js";
import { ConfigError } from "../../src/config/env.js";
import { completeEnv, TESTNET_DEPLOYMENTS } from "../helpers.js";

function faultNames(run: () => unknown): string[] {
  try {
    run();
  } catch (error) {
    if (error instanceof ConfigError) return error.faults.map((fault) => fault.name);
    throw error;
  }
  throw new Error("expected a ConfigError and got none");
}

describe("loadConfig", () => {
  it("loads an explicit bounded EVM activation revision", () => {
    const config = loadConfig({ env: completeEnv({ EVM_DEPLOYMENT_REVISION_SEPOLIA: "2" }) });
    expect(config.indexer.evm.find((watch) => watch.chain === "sepolia")?.deploymentRevision).toBe(
      2,
    );
    expect(() =>
      loadConfig({ env: completeEnv({ EVM_DEPLOYMENT_REVISION_SEPOLIA: "0" }) }),
    ).toThrow("EVM_DEPLOYMENT_REVISION_SEPOLIA");
  });
  it("does not require Redis for a disabled keeper", () => {
    const env = completeEnv({ KEEPER_ENABLED: "false" });
    delete env.REDIS_URL;
    const config = loadConfig({ env });
    expect(config.keeper.enabled).toBe(false);
    expect(config.redisUrl).toBe("");
  });

  it("reads a complete environment and a real deployment record", () => {
    const config = loadConfig({ env: completeEnv() });

    expect(config.network).toBe("testnet");
    expect(config.http.port).toBe(8080);
    expect(config.indexer.enabled).toBe(true);
    expect(config.rails.providerConcurrency).toBe(4);
    expect(config.rails.destinationRpcConcurrency).toBe(2);
  });

  it("accepts explicit rail provider and destination RPC concurrency budgets", () => {
    const config = loadConfig({
      env: completeEnv({
        RAIL_PROVIDER_CONCURRENCY: "3",
        RAIL_DESTINATION_RPC_CONCURRENCY: "1",
      }),
    });

    expect(config.rails.providerConcurrency).toBe(3);
    expect(config.rails.destinationRpcConcurrency).toBe(1);
    expect(() => loadConfig({ env: completeEnv({ RAIL_PROVIDER_CONCURRENCY: "0" }) })).toThrow(
      "RAIL_PROVIDER_CONCURRENCY",
    );
    expect(() =>
      loadConfig({ env: completeEnv({ RAIL_DESTINATION_RPC_CONCURRENCY: "0" }) }),
    ).toThrow("RAIL_DESTINATION_RPC_CONCURRENCY");
  });

  it("requires a preview database identity and read-only API role", () => {
    const config = loadConfig({
      env: completeEnv({
        VERCEL_ENV: "preview",
        HYPERION_DATABASE_ENV: "preview",
        INDEXER_ENABLED: "false",
        RAILS_ENABLED: "false",
        KEEPER_ENABLED: "false",
      }),
    });

    expect(config.deploymentEnvironment).toBe("preview");
    expect(config.databaseEnvironment).toBe("preview");
    expect(config.databaseRole).toBe("read-only");
  });

  it("rejects a preview that points at a production database", () => {
    expect(() =>
      loadConfig({
        env: completeEnv({ VERCEL_ENV: "preview", HYPERION_DATABASE_ENV: "production" }),
      }),
    ).toThrow(/HYPERION_DATABASE_ENV/);
  });

  it("rejects a deployment mode that disagrees with enabled components", () => {
    expect(() =>
      loadConfig({
        env: completeEnv({
          INDEXER_ENABLED: "false",
          RAILS_ENABLED: "false",
          KEEPER_ENABLED: "false",
          DEPLOYMENT_MODE: "all-in-one",
        }),
      }),
    ).toThrow(/DEPLOYMENT_MODE/);
  });

  it("rejects write-capable components with a read-only database role", () => {
    expect(() =>
      loadConfig({
        env: completeEnv({
          VERCEL_ENV: "production",
          HYPERION_DATABASE_ENV: "production",
          HYPERION_DATABASE_ROLE: "read-only",
        }),
      }),
    ).toThrow(/HYPERION_DATABASE_ROLE/);
  });

  it("names every missing variable at once rather than the first one", () => {
    const env = completeEnv();
    delete env.DATABASE_URL;
    delete env.REDIS_URL;
    delete env.HYPERION_NETWORK;

    const names = faultNames(() => loadConfig({ env }));

    // All three, because fixing configuration one restart at a time is what this avoids.
    expect(names).toEqual(["DATABASE_URL", "REDIS_URL", "HYPERION_NETWORK"]);
  });

  it("never puts a connection string in the failure message", () => {
    const secret = "postgres://hyperion:topsecretpassword@db.internal:5432/hyperion";
    const env = completeEnv({ DATABASE_URL: "not a url at all", REDIS_URL: secret });
    // The redis url is valid, so the fault is on DATABASE_URL, and that one is unprintable.
    const env2 = completeEnv({ DATABASE_URL: secret.replace("postgres://", "") });

    expect(() => loadConfig({ env })).toThrow(ConfigError);
    try {
      loadConfig({ env: env2 });
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).message).not.toContain("topsecretpassword");
      expect((error as ConfigError).message).toContain("DATABASE_URL");
    }
  });

  it("refuses a port outside the range a port can be", () => {
    expect(faultNames(() => loadConfig({ env: completeEnv({ HTTP_PORT: "70000" }) }))).toEqual([
      "HTTP_PORT",
    ]);
    expect(faultNames(() => loadConfig({ env: completeEnv({ HTTP_PORT: "eight" }) }))).toEqual([
      "HTTP_PORT",
    ]);
  });

  it("refuses a log level nobody has", () => {
    expect(faultNames(() => loadConfig({ env: completeEnv({ LOG_LEVEL: "verbose" }) }))).toEqual([
      "LOG_LEVEL",
    ]);
  });

  it("reports the resolved path when the deployment record is not there", () => {
    const env = completeEnv({ HYPERION_DEPLOYMENTS_FILE: "./nope/testnet.json" });
    try {
      loadConfig({ env, cwd: "/srv/hyperion" });
    } catch (error) {
      expect((error as ConfigError).message).toContain("/srv/hyperion/nope/testnet.json");
      return;
    }
    throw new Error("expected a ConfigError");
  });

  it("passes the deployment validator's own field path through", () => {
    const env = completeEnv();
    // A flow ceiling written as a JSON number rather than a string, which is the mistake somebody
    // makes once per deployment file. Patched as text so the fixture's own shape stays the thing
    // under test rather than whatever a cast let through.
    const broken = readFileSync(TESTNET_DEPLOYMENTS, "utf8").replace(
      '"flowLimit": "1000000000000"',
      '"flowLimit": 1000000000000',
    );

    try {
      loadConfig({ env, readFile: () => broken });
    } catch (error) {
      expect((error as ConfigError).message).toContain("$.networks.sepolia.tokens.USDC.flowLimit");
      return;
    }
    throw new Error("expected a ConfigError");
  });

  it("rejects an unknown deployment schema instead of treating it as current", () => {
    const deployment = JSON.parse(readFileSync(TESTNET_DEPLOYMENTS, "utf8")) as {
      schemaVersion: number;
    };
    deployment.schemaVersion = 2;

    expect(
      faultNames(() =>
        loadConfig({ env: completeEnv(), readFile: () => JSON.stringify(deployment) }),
      ),
    ).toContain("HYPERION_DEPLOYMENTS_FILE");
  });

  it("refuses a mainnet record while configured for testnet", () => {
    const env = completeEnv({ HYPERION_NETWORK: "mainnet" });
    try {
      loadConfig({ env });
    } catch (error) {
      const message = (error as ConfigError).message;
      // Both chains in the fixture are testnet chains, so both are named.
      expect(message).toContain("stellar-testnet");
      expect(message).toContain("sepolia");
      expect(message).toContain("not a mainnet chain");
      return;
    }
    throw new Error("expected a ConfigError");
  });
});

describe("watch plan", () => {
  it("takes the Stellar router and its start ledger from the record, not from a default", () => {
    const config = loadConfig({ env: completeEnv() });
    const stellar = config.indexer.stellar;

    expect(stellar).not.toBeNull();
    expect(stellar?.routerContractId).toBe(
      "CDVDU67TASWDY7ECUQWGPIIAYVLFYTGULAQVLMUEYRIBILVHKJHBCPSI",
    );
    expect(stellar?.startLedger).toBe(1_287_400);
    // The registry endpoint, because no override was set.
    expect(stellar?.rpcUrl).toBe("https://soroban-testnet.stellar.org");
  });

  it("takes each EVM chain's confirmations from the chain registry", () => {
    const config = loadConfig({ env: completeEnv() });
    const sepolia = config.indexer.evm.find((entry) => entry.chain === "sepolia");

    expect(sepolia?.chainId).toBe(11_155_111);
    expect(sepolia?.startBlock).toBe(9_412_880n);
    // Sepolia is three in the registry. Hard coding twelve here would be the backend inventing a
    // fact the shared package already owns.
    expect(sepolia?.confirmations).toBe(3);
    expect(sepolia?.reorgDepth).toBe(3);
  });

  it("lets an operator override one chain's RPC without touching the others", () => {
    const config = loadConfig({
      env: completeEnv({ EVM_RPC_URL_SEPOLIA: "https://sepolia.example.invalid/v1" }),
    });
    const sepolia = config.indexer.evm.find((entry) => entry.chain === "sepolia");

    expect(sepolia?.rpcUrl).toBe("https://sepolia.example.invalid/v1");
    expect(sepolia?.rpcUrls).toEqual(["https://sepolia.example.invalid/v1"]);
  });

  it("accepts multiple fallback RPC URLs for an EVM chain", () => {
    const config = loadConfig({
      env: completeEnv({
        EVM_RPC_URL_SEPOLIA:
          "https://sepolia1.example.invalid/v1, https://sepolia2.example.invalid/v2",
      }),
    });
    const sepolia = config.indexer.evm.find((entry) => entry.chain === "sepolia");

    expect(sepolia?.rpcUrl).toBe("https://sepolia1.example.invalid/v1");
    expect(sepolia?.rpcUrls).toEqual([
      "https://sepolia1.example.invalid/v1",
      "https://sepolia2.example.invalid/v2",
    ]);
  });

  it("uses registry defaults for delivery verification without watcher RPC overrides", () => {
    const config = loadConfig({ env: completeEnv({ INDEXER_ENABLED: "false" }) });

    expect(config.destinationVerification.evmRpcUrls.sepolia).toEqual([
      CHAINS.sepolia.defaultRpcUrl,
    ]);
    expect(config.destinationVerification.evmRpcUrls["base-sepolia"]).toEqual([
      CHAINS["base-sepolia"].defaultRpcUrl,
    ]);
    expect(config.destinationVerification.evmRpcUrls["arc-testnet"]).toEqual([
      CHAINS["arc-testnet"].defaultRpcUrl,
    ]);
  });

  it("accepts ordered destination-only endpoints independently for each supported chain", () => {
    const config = loadConfig({
      env: completeEnv({
        INDEXER_ENABLED: "false",
        EVM_DELIVERY_RPC_URLS_SEPOLIA:
          "https://private.example/rpc?key=one,https://backup.example/rpc?key=two",
        EVM_DELIVERY_RPC_URLS_BASE_SEPOLIA: "https://base.example/rpc",
        EVM_DELIVERY_RPC_URLS_ARC_TESTNET: "https://arc.example/rpc",
      }),
    });

    expect(config.destinationVerification.evmRpcUrls.sepolia).toEqual([
      "https://private.example/rpc?key=one",
      "https://backup.example/rpc?key=two",
    ]);
    expect(config.destinationVerification.evmRpcUrls["base-sepolia"]).toEqual([
      "https://base.example/rpc",
    ]);
    expect(config.destinationVerification.evmRpcUrls["arc-testnet"]).toEqual([
      "https://arc.example/rpc",
    ]);
    expect(config.indexer.evm.find((entry) => entry.chain === "sepolia")?.rpcUrls).not.toContain(
      "https://private.example/rpc?key=one",
    );
  });

  it.each([
    ["", "empty"],
    ["https://first.example/rpc,,https://last.example/rpc", "empty endpoint"],
    ["not a url", "malformed"],
    [
      "https://one.example/rpc,https://two.example/rpc,https://three.example/rpc,https://four.example/rpc",
      "unbounded list",
    ],
  ])("rejects %s destination RPC overrides (%s)", (value) => {
    expect(
      faultNames(() => loadConfig({ env: completeEnv({ EVM_DELIVERY_RPC_URLS_SEPOLIA: value }) })),
    ).toContain("EVM_DELIVERY_RPC_URLS_SEPOLIA");
  });

  it("rejects destination overrides for chains unsupported by the selected network", () => {
    expect(
      faultNames(() =>
        loadConfig({
          env: completeEnv({
            HYPERION_NETWORK: "mainnet",
            EVM_DELIVERY_RPC_URLS_SEPOLIA: "https://sepolia.example/rpc",
          }),
        }),
      ),
    ).toContain("EVM_DELIVERY_RPC_URLS_SEPOLIA");
  });

  it("refuses an override that is not a URL instead of falling back to the public endpoint", () => {
    expect(
      faultNames(() =>
        loadConfig({ env: completeEnv({ EVM_RPC_URL_SEPOLIA: "sepolia-node:8545" }) }),
      ),
    ).toEqual(["EVM_RPC_URL_SEPOLIA"]);
  });

  it("refuses a host and port typed without a scheme, which a bare URL parse accepts", () => {
    // The reason every URL variable declares its schemes. `new URL("sepolia-node:8545")` succeeds:
    // it reads as the scheme "sepolia-node" with an opaque body and no host at all. Without the
    // host and scheme checks this lands in viem on the first request, as a fetch error that names
    // nothing an operator can act on.
    expect(new URL("sepolia-node:8545").protocol).toBe("sepolia-node:");
    expect(new URL("sepolia-node:8545").host).toBe("");

    for (const bad of ["sepolia-node:8545", "127.0.0.1:8545", "localhost:8545"]) {
      expect(
        faultNames(() => loadConfig({ env: completeEnv({ EVM_RPC_URL_SEPOLIA: bad }) })),
        `expected ${bad} to be refused`,
      ).toEqual(["EVM_RPC_URL_SEPOLIA"]);
    }
  });

  it("refuses a URL whose scheme belongs to a different service", () => {
    // A redis url in DATABASE_URL parses, has a host, and would fail inside pg. Naming the
    // accepted schemes turns it into a startup failure that says which variable is wrong.
    expect(
      faultNames(() =>
        loadConfig({ env: completeEnv({ DATABASE_URL: "redis://127.0.0.1:6380" }) }),
      ),
    ).toEqual(["DATABASE_URL"]);
    expect(
      faultNames(() => loadConfig({ env: completeEnv({ REDIS_URL: "postgres://h/db" }) })),
    ).toEqual(["REDIS_URL"]);
  });

  it("accepts the schemes each service actually speaks", () => {
    const config = loadConfig({
      env: completeEnv({
        DATABASE_URL: "postgresql://hyperion:x@127.0.0.1:5433/hyperion",
        REDIS_URL: "rediss://127.0.0.1:6380",
      }),
    });
    expect(config.databaseUrl.startsWith("postgresql://")).toBe(true);
    expect(config.redisUrl.startsWith("rediss://")).toBe(true);
  });

  it("names a variable once, even when one mistake has several consequences", () => {
    // A missing HYPERION_NETWORK makes `choice` fall back to the first mode, which makes every
    // chain in a testnet record look like it belongs to the wrong network. Reporting that against
    // HYPERION_DEPLOYMENTS_FILE would send somebody to edit a file that is fine, so the derived
    // check stands down when its own inputs have already failed.
    const env = completeEnv();
    delete env.HYPERION_NETWORK;

    const names = faultNames(() => loadConfig({ env }));
    expect(names).toEqual(["HYPERION_NETWORK"]);
    expect(new Set(names).size).toBe(names.length);
  });

  it("refuses a record whose chain id disagrees with the registry", () => {
    const env = completeEnv();
    const record = readFileSync(TESTNET_DEPLOYMENTS, "utf8").replace(
      '"chainId": 11155111',
      '"chainId": 1',
    );

    try {
      loadConfig({ env, readFile: () => record });
    } catch (error) {
      expect((error as ConfigError).message).toContain("chain id 1");
      return;
    }
    throw new Error("expected a ConfigError");
  });

  it("refuses a record whose Stellar passphrase disagrees with the registry", () => {
    const env = completeEnv();
    const record = readFileSync(TESTNET_DEPLOYMENTS, "utf8").replace(
      "Test SDF Network ; September 2015",
      "Mainnet passphrase",
    );

    expect(() => loadConfig({ env, readFile: () => record })).toThrow(/HYPERION_DEPLOYMENTS_FILE/);
  });
});
