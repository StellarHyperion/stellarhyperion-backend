import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

import {
  keeperConfigurationMode,
  logKeeperConfigurationMode,
  type KeeperConfigurationMode,
} from "../../src/keeper/worker.js";
import { loadConfig } from "../../src/config/config.js";
import { completeEnv } from "../helpers.js";
import { capturingLogger } from "../stellar-fakes.js";

describe("keeper configuration mode startup diagnostics", () => {
  it.each([
    [{ KEEPER_ENABLED: "false" }, "disabled"],
    [{ KEEPER_ENABLED: "true", KEEPER_STELLAR_SECRET: undefined }, "dry-run"],
    [
      { KEEPER_ENABLED: "true", KEEPER_STELLAR_SECRET: Keypair.random().secret() },
      "signing-enabled",
    ],
  ] as const)("reports %s as %s", (env, expected: KeeperConfigurationMode) => {
    const config = loadConfig({ env: completeEnv(env) });
    expect(keeperConfigurationMode(config)).toBe(expected);
  });

  it("logs each local mode without printing a seed", () => {
    const secret = Keypair.random().secret();
    for (const [env, expected] of [
      [{ KEEPER_ENABLED: "false" }, "disabled"],
      [{ KEEPER_ENABLED: "true", KEEPER_STELLAR_SECRET: undefined }, "dry-run"],
      [{ KEEPER_ENABLED: "true", KEEPER_STELLAR_SECRET: secret }, "signing-enabled"],
    ] as const) {
      const config = loadConfig({ env: completeEnv(env) });
      const { logger, lines } = capturingLogger();
      const mode = logKeeperConfigurationMode(config, logger);
      expect(mode).toBe(expected);
      expect(lines.at(-1)).toMatchObject({
        message: "keeper configuration initialized",
        keeperMode: expected,
      });
      expect(JSON.stringify(lines)).not.toContain(secret);
    }
  });
});
