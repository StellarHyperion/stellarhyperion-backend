import { describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { EvmBackfillManager, MAX_BACKFILL_BLOCKS } from "../../src/chains/evm/backfill.js";
import type { EvmWatchConfig } from "../../src/config/config.js";
import type { Transactional } from "../../src/db/pool.js";
import {
  ANVIL_CHAIN_ID,
  ANVIL_HEAD,
  ANVIL_HISTORY,
  ANVIL_ROUTER,
  ANVIL_START_BLOCK,
  FakeEvmClient,
} from "../evm-fakes.js";
import { capturingLogger } from "../stellar-fakes.js";

const CONFIG: EvmWatchConfig = {
  chain: "local",
  chainId: ANVIL_CHAIN_ID,
  rpcUrl: "https://provider.invalid",
  rpcUrls: ["https://provider.invalid"],
  routerAddress: ANVIL_ROUTER,
  startBlock: ANVIL_START_BLOCK,
  confirmations: 0,
  reorgDepth: 5,
  logRange: 2000,
  pollIntervalMs: 1000,
};

const READ_ONLY_DB: Transactional = {
  query: () => {
    throw new Error("preview must not query the database");
  },
  transaction: () => {
    throw new Error("preview must not mutate the database");
  },
};

describe("read-only EVM backfill preview from transaction neighborhood", () => {
  it("resolves a fixture receipt to a bounded block window intersected with deployment activation without scanning", async () => {
    const sample = ANVIL_HISTORY[0];
    expect(sample).toBeDefined();
    const client = new FakeEvmClient({ head: ANVIL_HEAD });
    const manager = new EvmBackfillManager(
      [CONFIG],
      READ_ONLY_DB,
      capturingLogger().logger,
      () => client,
    );

    const plan = await manager.previewFromTransaction(CONFIG.chain, sample!.transactionHash, {
      radius: 20n,
    });

    // Fixture log is in block 10, startBlock is 3, head is 35 -> [max(0, 3), min(30, 35)] = [3, 30].
    expect(plan).toEqual({
      mode: "read_only_preview",
      chain: CONFIG.chain,
      routerAddress: CONFIG.routerAddress,
      txHash: sample!.transactionHash,
      receiptBlock: sample!.blockNumber.toString(),
      deploymentStartBlock: ANVIL_START_BLOCK.toString(),
      radius: "20",
      from: ANVIL_START_BLOCK.toString(),
      to: (sample!.blockNumber + 20n).toString(),
      blockCount: (sample!.blockNumber + 20n - ANVIL_START_BLOCK + 1n).toString(),
      executed: false,
      noOp: false,
      exclusions: [],
      pressure: "small",
    });
    expect(client.logQueries).toEqual([]);
    expect(client.blockQueries).toEqual([]);
  });

  it("clamps the upper bound to the confirmed head", async () => {
    const sample = ANVIL_HISTORY[0]!;
    const client = new FakeEvmClient({ head: sample.blockNumber + 5n });
    const manager = new EvmBackfillManager(
      [{ ...CONFIG, confirmations: 2 }],
      READ_ONLY_DB,
      capturingLogger().logger,
      () => client,
    );

    const plan = await manager.previewFromTransaction(CONFIG.chain, sample.transactionHash, {
      radius: 10n,
    });

    // Confirmed head is (block 10 + 5) - 2 = 13.
    expect(plan.from).toBe(ANVIL_START_BLOCK.toString());
    expect(plan.to).toBe((sample.blockNumber + 3n).toString());
    expect(plan.executed).toBe(false);
    expect(plan.noOp).toBe(false);
    expect(plan.pressure).toBe("small");
    expect(client.logQueries).toEqual([]);
  });

  it("reports neighborhoods that precede deployment activation or exceed the backfill bound", async () => {
    const preActivationTx = ("0x" + "11".repeat(32)) as Hex;
    const client = new FakeEvmClient({
      head: 50n,
      receipts: { [preActivationTx]: 1n },
    });
    const manager = new EvmBackfillManager(
      [{ ...CONFIG, startBlock: 10n }],
      READ_ONLY_DB,
      capturingLogger().logger,
      () => client,
    );

    const preActivation = await manager.previewFromTransaction(CONFIG.chain, preActivationTx, {
      radius: 5n,
    });
    expect(preActivation.noOp).toBe(true);
    expect(preActivation.exclusions).toContainEqual(
      expect.objectContaining({ reason: "deployment_birth" }),
    );

    await expect(
      manager.previewFromTransaction(CONFIG.chain, ANVIL_HISTORY[0]!.transactionHash, {
        radius: MAX_BACKFILL_BLOCKS,
      }),
    ).rejects.toThrow("bounded window");
  });
});
