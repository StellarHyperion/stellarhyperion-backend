import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/config.js";
import {
  revalidateItsDeliveryProofs,
  resolveAxelarChainKey,
} from "../../src/rails/axelar/delivery.js";
import { completeEnv } from "../helpers.js";

describe("Axelar chain alias normalization for evidence queries", () => {
  it("maps canonical and accepted alias spellings to the same configured route key", () => {
    const config = loadConfig({ env: completeEnv() });

    expect(resolveAxelarChainKey("sepolia", config.network)).toBe("sepolia");
    expect(resolveAxelarChainKey("ethereum-sepolia", config.network)).toBe("sepolia");
    expect(resolveAxelarChainKey("Ethereum-Sepolia", config.network)).toBe("sepolia");

    expect(resolveAxelarChainKey("stellar-testnet", config.network)).toBe("stellar-testnet");
    expect(resolveAxelarChainKey("stellar-2026-q1-2", config.network)).toBe("stellar-testnet");
  });

  it("keeps an unrecognized alias unsupported instead of falling back to another network", () => {
    const config = loadConfig({ env: completeEnv() });

    expect(resolveAxelarChainKey("ethereum", config.network)).toBeNull();
    expect(resolveAxelarChainKey("stellar", config.network)).toBeNull();
    expect(resolveAxelarChainKey("base", config.network)).toBeNull();
    expect(resolveAxelarChainKey("unknown-chain", config.network)).toBeNull();
  });

  it("uses the same configured route for canonical and alias destination_chain values during evidence revalidation", async () => {
    const config = loadConfig({ env: completeEnv() });
    const seen: string[] = [];
    const makeDb = (destinationChain: string) =>
      ({
        query(sql: string) {
          if (sql.startsWith("SELECT id, transfer_id")) {
            return Promise.resolve({
              rowCount: 1,
              rows: [
                {
                  id: "1",
                  transfer_id: "1",
                  destination_chain: destinationChain,
                  execution_tx_hash: `0x${"ab".repeat(32)}`,
                  receipt_block: "10",
                  receipt_block_hash: `0x${"cd".repeat(32)}`,
                },
              ],
            });
          }
          return Promise.resolve({ rowCount: 1, rows: [{ id: "1" }] });
        },
        transaction<T>(fn: (tx: { query: (sql: string) => Promise<unknown> }) => Promise<T>) {
          return fn({
            query: (sql: string) => {
              if (sql.includes("FOR UPDATE SKIP LOCKED"))
                return Promise.resolve({ rowCount: 1, rows: [{ id: "1" }] });
              if (sql.includes("UPDATE axelar_delivery_evidence"))
                return Promise.resolve({ rowCount: 0, rows: [] });
              return Promise.resolve({ rowCount: 1, rows: [] });
            },
          });
        },
      }) as never;

    const options = {
      clientForChain: (chainKey: string) => {
        seen.push(chainKey);
        return {
          getChainId() {
            return Promise.resolve(11155111);
          },
          getBlock(): Promise<{ readonly hash: `0x${string}` }> {
            return Promise.resolve({ hash: `0x${"cd".repeat(32)}` });
          },
          getTransactionReceipt(): Promise<{
            readonly status: "success";
            readonly blockNumber: bigint;
            readonly blockHash: `0x${string}`;
            readonly transactionHash: `0x${string}`;
          }> {
            return Promise.resolve({
              status: "success",
              blockNumber: 10n,
              blockHash: `0x${"cd".repeat(32)}`,
              transactionHash: `0x${"ab".repeat(32)}`,
            });
          },
        };
      },
    };

    await revalidateItsDeliveryProofs(config, makeDb("sepolia"), 10, options);
    await revalidateItsDeliveryProofs(config, makeDb("ethereum-sepolia"), 10, options);

    expect(seen).toEqual(["sepolia", "sepolia"]);
  });

  it("does not fall back to another network when an evidence query names an unrecognized alias", async () => {
    const config = loadConfig({ env: completeEnv() });
    const db = {
      query(sql: string) {
        if (sql.startsWith("SELECT id, transfer_id")) {
          return Promise.resolve({
            rowCount: 1,
            rows: [
              {
                id: "1",
                transfer_id: "1",
                destination_chain: "ethereum", // mainnet name, not configured testnet route
                execution_tx_hash: `0x${"ab".repeat(32)}`,
                receipt_block: "10",
                receipt_block_hash: `0x${"cd".repeat(32)}`,
              },
            ],
          });
        }
        return Promise.resolve({ rowCount: 1, rows: [] });
      },
      transaction() {
        throw new Error("should not open transaction for unsupported chain");
      },
    } as never;

    await expect(revalidateItsDeliveryProofs(config, db, 10)).rejects.toThrow(
      "Axelar proof names an unsupported destination chain.",
    );
  });
});
