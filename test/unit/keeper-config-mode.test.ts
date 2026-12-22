import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

import {
  keeperConfigurationMode,
  type KeeperConfigurationMode,
} from "../../src/keeper/worker.js";
import { loadConfig } from "../../src/config/config.js";
import { completeEnv } from "../helpers.js";

describe("keeper configuration mode startup diagnostics", () => {
  it.each([
    [{ KEEPER_ENABLED: "false" }, "disabled"],
    [{ KEEPER_ENABLED: "true", KEEPER_STELLAR_SECRET: undefined }, "dry-run"],
    [
      { KEEPER_ENABLED: "true", KEEPER_STELLAR_SECRET: Keypair.random().secret() },
      "signing-enabled",
    ],
  ] as const)(
    "reports %s as %s",
    (env, expected: KeeperConfigurationMode) => {
      const config = loadConfig({ env: completeEnv(env) });
      expect(keeperConfigurationMode(config)).toBe(expected);
    },
  );
});
