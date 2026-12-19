/**
 * EVM router logs, decoded into the rows the schema wants.
 *
 * Logs are fetched by address and never by topic, the same decision the Stellar side makes and for
 * the same reason: a topic filter only matches what it was told to match, so an event somebody adds
 * next month is dropped silently rather than reported. Here every log from the router is pulled and
 * dispatched on its decoded name, and a signature this build has never seen produces one warning
 * instead of a hole.
 *
 * Three asymmetries with the Soroban router shape the mapping, and all three are worth stating
 * because each one is a plausible place to get a column wrong:
 *
 *   - `BridgeIn` carries a `messageId`, which the Soroban event does not, even though the Soroban
 *     router guards replay on exactly that value. So `rail_message_id` is filled on this side and
 *     null on the other.
 *   - `BridgeIn` carries no `delivered` flag and no claim id. A parked delivery is instead two
 *     logs in one transaction: `ClaimParked` immediately followed by `BridgeIn`. The pairing is
 *     done here, because `inbound_delivery_claim` requires a row to claim either a delivery or a
 *     claim id and never both, and a `BridgeIn` read on its own would always look delivered.
 *   - `ClaimParked` carries no timestamp, where the Soroban event does. The contract sets
 *     `createdAt` to `block.timestamp`, so the block's own timestamp is the same number rather
 *     than an approximation of it.
 */
import { hyperionRouterAbi } from "@hyperion/protocol/abi";
import { decodeEventLog } from "viem";
import type { Hex } from "viem";
import type { BlockStamp, EvmClient, EvmReceipt, LogQuery, RawEvmLog } from "./client.js";

const MIN_PROVIDER_LOG_RANGE = 1n;
const RANGE_LIMIT_ERROR =
  /(?:too many (?:results|logs)|(?:result|log) limit|limit exceeded|exceed(?:ed|s)? (?:the )?(?:maximum|max|provider|query|response)|maximum (?:block )?range|block range (?:is )?too (?:wide|large)|query returned more than|response size (?:limit|exceeded)|more than \d+ results)/i;

export class EvmLogRangeLimitError extends Error {
  constructor(
    readonly fromBlock: bigint,
    readonly toBlock: bigint,
    cause: unknown,
  ) {
    super(
      `EVM provider rejected the minimum log range ${fromBlock.toString()}-${toBlock.toString()}.`,
      { cause },
    );
    this.name = "EvmLogRangeLimitError";
  }
}

/** Split only provider result/range-limit failures; other RPC failures retain their original error. */
export async function fetchEvmLogsAdaptive(
  client: Pick<EvmClient, "logs">,
  query: LogQuery,
  signal?: AbortSignal,
): Promise<readonly RawEvmLog[]> {
  if (query.fromBlock > query.toBlock) throw new RangeError("EVM log range is reversed.");
  signal?.throwIfAborted();
  try {
    const logs = await client.logs(query, signal);
    return uniqueSortedLogs(logs);
  } catch (error) {
    if (!isProviderLogRangeLimitError(error)) throw error;
    if (query.fromBlock === query.toBlock)
      throw new EvmLogRangeLimitError(query.fromBlock, query.toBlock, error);
    const midpoint = query.fromBlock + (query.toBlock - query.fromBlock) / 2n;
    if (midpoint < query.fromBlock || midpoint >= query.toBlock)
      throw new EvmLogRangeLimitError(query.fromBlock, query.toBlock, error);
    const left = await fetchEvmLogsAdaptive(client, { ...query, toBlock: midpoint }, signal);
    const right = await fetchEvmLogsAdaptive(
      client,
      { ...query, fromBlock: midpoint + MIN_PROVIDER_LOG_RANGE },
      signal,
    );
    return uniqueSortedLogs([...left, ...right]);
  }
}

export function isProviderLogRangeLimitError(error: unknown): boolean {
  const pending: unknown[] = [error];
  const visited = new Set<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === null || (typeof current !== "object" && typeof current !== "function")) {
      if (typeof current === "string" && RANGE_LIMIT_ERROR.test(current)) return true;
      continue;
    }
    if (visited.has(current)) continue;
    visited.add(current);
    const record = current as Record<string, unknown>;
    for (const key of ["message", "shortMessage", "details", "body", "reason"]) {
      const value = record[key];
      if (typeof value === "string" && RANGE_LIMIT_ERROR.test(value)) return true;
      if (value !== undefined) pending.push(value);
    }
    if (record.cause !== undefined) pending.push(record.cause);
  }
  return false;
}

/** Upper bound for a chain timestamp representable as a JavaScript Date (year 9999). */
export const MAX_EVM_BLOCK_TIMESTAMP_SECONDS = 253_402_300_799n;

/** Provider metadata that contradicts canonical block or transaction evidence. */
export class EvmBlockMetadataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvmBlockMetadataError";
  }
}

/** Canonical ordering for EVM logs: block, then log index, then transaction hash. */
export function compareEvmLogs(a: RawEvmLog, b: RawEvmLog): number {
  if (a.blockNumber < b.blockNumber) return -1;
  if (a.blockNumber > b.blockNumber) return 1;
  if (a.logIndex !== b.logIndex) return a.logIndex - b.logIndex;
  return a.transactionHash.toLowerCase().localeCompare(b.transactionHash.toLowerCase());
}

function uniqueSortedLogs(logs: readonly RawEvmLog[]): readonly RawEvmLog[] {
  const unique = new Map<string, RawEvmLog>();
  for (const log of logs) {
    const key = receiptLogKey(log);
    const existing = unique.get(key);
    if (existing === undefined) {
      unique.set(key, log);
      continue;
    }
    if (
      existing.removed !== log.removed ||
      (existing.blockHash?.toLowerCase() ?? null) !== (log.blockHash?.toLowerCase() ?? null) ||
      !sameLog(existing, log)
    )
      throw new EvmBlockMetadataError(
        `conflicting provider logs for block ${log.blockNumber.toString()} transaction ${log.transactionHash} log index ${String(log.logIndex)}`,
      );
  }
  return [...unique.values()].sort(compareEvmLogs);
}

/**
 * Validate block timestamps and log identities used for lifecycle ordering.
 *
 * A provider cannot supply an invalid timestamp, a timestamp that moves backwards between
 * blocks, a log whose block hash disagrees with the canonical block, or two logs at the same
 * block and log index. Any of those would make ordering or provenance depend on provider noise.
 */
export function validateEvmBlockTimestamps(
  logs: readonly RawEvmLog[],
  blocks: ReadonlyMap<bigint, BlockStamp>,
): void {
  let previous: { readonly block: bigint; readonly timestamp: bigint } | null = null;
  const orderedBlocks = [...blocks.entries()].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  for (const [blockNumber, stamp] of orderedBlocks) {
    if (blockNumber < 0n)
      throw new EvmBlockMetadataError(`invalid canonical block number ${blockNumber.toString()}`);
    if (typeof stamp.hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(stamp.hash))
      throw new EvmBlockMetadataError(
        `block ${blockNumber.toString()} has an invalid canonical hash`,
      );
    if (
      typeof stamp.timestamp !== "bigint" ||
      stamp.timestamp < 0n ||
      stamp.timestamp > MAX_EVM_BLOCK_TIMESTAMP_SECONDS
    )
      throw new EvmBlockMetadataError(
        `block ${blockNumber.toString()} has an invalid canonical timestamp`,
      );
    if (previous !== null && stamp.timestamp < previous.timestamp)
      throw new EvmBlockMetadataError(
        `block ${blockNumber.toString()} timestamp ${stamp.timestamp.toString()} is earlier than block ${previous.block.toString()} timestamp ${previous.timestamp.toString()}`,
      );
    previous = { block: blockNumber, timestamp: stamp.timestamp };
  }

  const positions = new Map<string, RawEvmLog>();
  for (const log of logs) {
    const stamp = blocks.get(log.blockNumber);
    if (
      stamp !== undefined &&
      log.blockHash !== undefined &&
      log.blockHash.toLowerCase() !== stamp.hash.toLowerCase()
    )
      throw new EvmBlockMetadataError(
        `log block hash ${log.blockHash} does not match canonical block ${log.blockNumber.toString()} hash ${stamp.hash}`,
      );
    if (log.removed) continue;
    const position = `${log.blockNumber.toString()}|${String(log.logIndex)}`;
    const existing = positions.get(position);
    if (existing !== undefined) {
      if (
        existing.transactionHash.toLowerCase() !== log.transactionHash.toLowerCase() ||
        (existing.blockHash?.toLowerCase() ?? null) !== (log.blockHash?.toLowerCase() ?? null) ||
        !sameLog(existing, log)
      )
        throw new EvmBlockMetadataError(
          `conflicting logs share block ${log.blockNumber.toString()} log index ${String(log.logIndex)}`,
        );
      continue;
    }
    positions.set(position, log);
  }
}

export type EvmReceiptBackingReason =
  "receipt_log_removed" | "receipt_log_mismatch" | "receipt_reverted";

export type EvmReceiptBacking =
  | { readonly kind: "accepted" }
  | { readonly kind: "rejected"; readonly reason: EvmReceiptBackingReason };

/** Contradictory provider evidence aborts the whole range instead of committing part of it. */
export class EvmReceiptConsistencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvmReceiptConsistencyError";
  }
}

/**
 * Bind every fetched router log to its successful canonical receipt log.
 *
 * Cross-evidence identity contradictions (missing receipt, failed block/tx identity or a receipt
 * log carrying another block's hash or transaction) throw so the caller commits nothing. A receipt
 * that exists but does not establish this log (removed/mismatched log content, or a reverted
 * transaction) is reported as rejected so the caller never materializes a transfer from it.
 */
export function verifyEvmLogReceipts(
  logs: readonly RawEvmLog[],
  blocks: ReadonlyMap<bigint, BlockStamp>,
  receipts: ReadonlyMap<string, EvmReceipt>,
): Map<string, EvmReceiptBacking> {
  const byHash = new Map<string, EvmReceipt>();
  for (const [key, receipt] of receipts) byHash.set(key.toLowerCase(), receipt);
  const results = new Map<string, EvmReceiptBacking>();
  for (const log of logs) {
    if (log.removed) continue;
    const key = receiptLogKey(log);
    const txHash = log.transactionHash.toLowerCase();
    const receipt = byHash.get(txHash);
    if (receipt === undefined)
      throw new EvmReceiptConsistencyError(
        `missing canonical transaction receipt for ${log.transactionHash}`,
      );
    if (receipt.transactionHash.toLowerCase() !== txHash)
      throw new EvmReceiptConsistencyError(
        `receipt transaction ${receipt.transactionHash} does not match ${log.transactionHash}`,
      );
    if (receipt.blockNumber !== log.blockNumber)
      throw new EvmReceiptConsistencyError(
        `receipt for ${log.transactionHash} is in block ${receipt.blockNumber.toString()}, not ${log.blockNumber.toString()}`,
      );
    const stamp = blocks.get(log.blockNumber);
    if (stamp === undefined)
      throw new EvmReceiptConsistencyError(
        `missing canonical block evidence for block ${log.blockNumber.toString()}`,
      );
    if (receipt.blockHash.toLowerCase() !== stamp.hash.toLowerCase())
      throw new EvmReceiptConsistencyError(
        `receipt block hash ${receipt.blockHash} does not match canonical block ${log.blockNumber.toString()}`,
      );
    if (
      log.blockHash !== undefined &&
      log.blockHash.toLowerCase() !== receipt.blockHash.toLowerCase()
    )
      throw new EvmReceiptConsistencyError(
        `log block hash ${log.blockHash} does not match receipt block hash ${receipt.blockHash}`,
      );
    for (const receiptLog of receipt.logs) {
      if (receiptLog.blockNumber !== receipt.blockNumber)
        throw new EvmReceiptConsistencyError(
          `receipt log block ${receiptLog.blockNumber.toString()} does not match receipt block ${receipt.blockNumber.toString()}`,
        );
      if (receiptLog.transactionHash.toLowerCase() !== txHash)
        throw new EvmReceiptConsistencyError(
          `receipt log transaction ${receiptLog.transactionHash} does not match ${receipt.transactionHash}`,
        );
      if (
        receiptLog.blockHash !== undefined &&
        receiptLog.blockHash.toLowerCase() !== receipt.blockHash.toLowerCase()
      )
        throw new EvmReceiptConsistencyError(
          `receipt log block hash ${receiptLog.blockHash} does not match receipt block hash ${receipt.blockHash}`,
        );
    }
    if (receipt.status !== "success") {
      results.set(key, { kind: "rejected", reason: "receipt_reverted" });
      continue;
    }
    const matches = receipt.logs.filter((entry) => entry.logIndex === log.logIndex);
    if (matches.length > 1)
      throw new EvmReceiptConsistencyError(
        `receipt for ${log.transactionHash} has duplicate log index ${String(log.logIndex)}`,
      );
    const match = matches[0];
    if (match === undefined) {
      results.set(key, { kind: "rejected", reason: "receipt_log_mismatch" });
      continue;
    }
    if (match.removed) {
      results.set(key, { kind: "rejected", reason: "receipt_log_removed" });
      continue;
    }
    if (!sameLog(log, match)) {
      results.set(key, { kind: "rejected", reason: "receipt_log_mismatch" });
      continue;
    }
    results.set(key, { kind: "accepted" });
  }

  // If one log in a transaction is not backed by the canonical receipt, none of that transaction's
  // logs may establish a transfer: pairing context would otherwise be incomplete.
  const rejectedByTx = new Map<string, EvmReceiptBackingReason>();
  for (const log of logs) {
    if (log.removed) continue;
    const backing = results.get(receiptLogKey(log));
    if (backing?.kind === "rejected") {
      const txHash = log.transactionHash.toLowerCase();
      if (!rejectedByTx.has(txHash)) rejectedByTx.set(txHash, backing.reason);
    }
  }
  for (const log of logs) {
    if (log.removed) continue;
    const key = receiptLogKey(log);
    const backing = results.get(key);
    const reason = rejectedByTx.get(log.transactionHash.toLowerCase());
    if (backing?.kind === "accepted" && reason !== undefined)
      results.set(key, { kind: "rejected", reason });
  }
  return results;
}

function sameLog(left: RawEvmLog, right: RawEvmLog): boolean {
  if (left.address.toLowerCase() !== right.address.toLowerCase()) return false;
  if (left.blockNumber !== right.blockNumber) return false;
  if (left.transactionHash.toLowerCase() !== right.transactionHash.toLowerCase()) return false;
  if (left.logIndex !== right.logIndex) return false;
  if (left.data.toLowerCase() !== right.data.toLowerCase()) return false;
  if (left.topics.length !== right.topics.length) return false;
  for (let index = 0; index < left.topics.length; index += 1) {
    if (left.topics[index]?.toLowerCase() !== right.topics[index]?.toLowerCase()) return false;
  }
  return true;
}

function receiptLogKey(
  log: Pick<RawEvmLog, "blockNumber" | "transactionHash" | "logIndex">,
): string {
  return `${log.blockNumber.toString()}|${log.transactionHash.toLowerCase()}|${String(log.logIndex)}`;
}

/** A 32 byte word of zeroes, which is how the router spells "no rail reference yet". */
const ZERO_WORD = `0x${"0".repeat(64)}` as const;

export interface DecodedLog {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

/** The parts of a log the decoder reads. Matches `RawEvmLog` without depending on it. */
export interface RouterLogInput {
  readonly data: Hex;
  readonly topics: [] | [Hex, ...Hex[]];
}

/** Null when the signature is not one this build knows, which the caller reports once. */
export function decodeRouterLog(log: RouterLogInput): DecodedLog | null {
  try {
    const decoded = decodeEventLog({
      abi: hyperionRouterAbi,
      data: log.data,
      topics: log.topics,
    });
    return {
      name: decoded.eventName,
      // Named arguments. Every event in this ABI names all of its inputs, which is what makes
      // viem hand back an object here rather than the positional array it uses for unnamed ones,
      // and it is why every mapper below reads by name.
      args: decoded.args,
    };
  } catch {
    return null;
  }
}

/** A bytes32 the router left empty, reported as absent rather than as a word of zeroes. */
export function wordOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.toLowerCase() === ZERO_WORD ? null : value.toLowerCase();
}

/** A uint64 unix second count as a `Date`, or null when the chain left it unset. */
export function secondsOrNull(value: unknown): Date | null {
  if (typeof value !== "bigint" && typeof value !== "number") return null;
  const seconds = Number(value);
  if (seconds <= 0) return null;
  return new Date(seconds * 1000);
}

export function requireBigint(args: Record<string, unknown>, name: string): bigint {
  const value = args[name];
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  throw new LogShapeError(name, `is not an integer, it is ${describe(value)}`);
}

export function requireNumber(args: Record<string, unknown>, name: string): number {
  const value = args[name];
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "bigint") return Number(value);
  throw new LogShapeError(name, `is not an integer, it is ${describe(value)}`);
}

export function requireAddress(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== "string") {
    throw new LogShapeError(name, `is not an address, it is ${describe(value)}`);
  }
  // Lowercased so one address has one spelling in the database. viem checksums what it decodes,
  // and a checksummed row next to a lowercased one is two rows to a query that compares them.
  return value.toLowerCase();
}

export function requireString(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== "string") {
    throw new LogShapeError(name, `is not a string, it is ${describe(value)}`);
  }
  return value;
}

export function requireBool(args: Record<string, unknown>, name: string): boolean {
  const value = args[name];
  if (typeof value !== "boolean") {
    throw new LogShapeError(name, `is not a boolean, it is ${describe(value)}`);
  }
  return value;
}

/** The `TokenConfig` tuple on `TokenRegistered`, which viem decodes as an object. */
export interface TokenConfig {
  readonly decimals: number;
  readonly flowLimit: bigint;
  readonly enabled: boolean;
}

export function requireTokenConfig(args: Record<string, unknown>): TokenConfig {
  const config = args.config;
  if (typeof config !== "object" || config === null) {
    throw new LogShapeError("config", `is not a tuple, it is ${describe(config)}`);
  }
  const fields = config as Record<string, unknown>;
  return {
    decimals: requireNumber(fields, "decimals"),
    flowLimit: requireBigint(fields, "flowLimit"),
    enabled: requireBool(fields, "enabled"),
  };
}

/**
 * A log this build recognises and cannot read.
 *
 * Loud rather than skipped, which is the same split the Soroban decoder makes. An unknown
 * signature is a contract newer than the indexer and a normal operational state; a known event
 * whose fields do not decode is a bug, and skipping it would lose a transfer.
 */
export class LogShapeError extends Error {
  constructor(field: string, reason: string) {
    super(`log field ${field} ${reason}`);
    this.name = "LogShapeError";
  }
}

/** The first topic, which is the event signature and the only thing to name an unknown log by. */
export function signatureOf(log: Pick<RouterLogInput, "topics">): Hex {
  return log.topics[0] ?? "0x";
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "absent";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}
