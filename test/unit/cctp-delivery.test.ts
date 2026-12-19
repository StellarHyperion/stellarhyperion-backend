import { StrKey } from "@stellar/stellar-sdk";
import { RouteKind, toHex } from "@hyperion/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, encodeEventTopics, hexToBytes, type Hex } from "viem";
import type * as Viem from "viem";
import { loadConfig } from "../../src/config/config.js";
import {
  inspectCctpDelivery,
  describeCctpProofChecks,
  revalidateCctpDeliveryProofs,
  type CctpProofCheckSummary,
} from "../../src/rails/cctp/delivery.js";
import type { PendingTransfer, RailReport } from "../../src/rails/types.js";
import { completeEnv } from "../helpers.js";
import {
  CCTP_RECEIPT_ABI,
  codeHashOf,
  cctpContractFingerprint,
  EIP1967_IMPLEMENTATION_SLOT,
  USDC_IMPLEMENTATION_SLOT,
  proxyImplementationAddress,
  evaluateCctpContractIdentity,
  cctpMessageIdentity,
  inspectCctpMessage,
  inspectCctpPayment,
  inspectCctpReplacementEquivalence,
  matchingCctpPayment,
  verifiedCctpMessage,
  type ExpectedCctpTransfer,
} from "../../src/rails/cctp/events.js";
import type { DeliveryLog } from "../../src/rails/axelar/events.js";
import { IrisClient, reportFor } from "../../src/rails/cctp/iris.js";
import { writeAttestation, writeInbound } from "../../src/chains/writers.js";
import type { Queryable, Transactional } from "../../src/db/pool.js";

const expected: ExpectedCctpTransfer = {
  sourceToken: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  sourceAdapter: "CARH6IA4TA5QAJNQG4B4I7N4336JEBS3GYLPZSEBUCWSNYTDRC7L3AHT",
  sourceMessenger: "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP",
  destinationDomain: 0,
  destinationMessenger: "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA",
  transmitter: "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275",
  token: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
  recipient: "0x1111111111111111111111111111111111111111",
  sourceAmount: 997000000n,
};
const nonce: Hex = `0x${"ab".repeat(32)}`;
const word = (address: string) => hexToBytes(`0x${address.slice(2).padStart(64, "0")}`);
function message() {
  const raw = new Uint8Array(148 + 228);
  const view = new DataView(raw.buffer);
  view.setUint32(0, 1);
  view.setUint32(4, 27);
  view.setUint32(8, expected.destinationDomain);
  raw.set(hexToBytes(nonce), 12);
  raw.set(StrKey.decodeContract(expected.sourceMessenger), 44);
  raw.set(word(expected.destinationMessenger), 76);
  view.setUint32(140, 2000);
  view.setUint32(144, 2000);
  view.setUint32(148, 1);
  raw.set(StrKey.decodeContract(expected.sourceToken), 152);
  raw.set(word(expected.recipient), 184);
  raw.set(word(`0x${(expected.sourceAmount / 10n).toString(16)}`), 216);
  raw.set(StrKey.decodeContract(expected.sourceAdapter), 248);
  raw.set(word(`0x${500000n.toString(16)}`), 280);
  raw.set(word(`0x${100000n.toString(16)}`), 312);
  return toHex(raw);
}
const raw = message();
const verified = verifiedCctpMessage(raw, expected);
if (!verified) throw new Error("Invalid test message.");
const received: DeliveryLog = {
  address: expected.transmitter as Hex,
  topics: encodeEventTopics({
    abi: CCTP_RECEIPT_ABI,
    eventName: "MessageReceived",
    args: { caller: expected.recipient as Hex, nonce, finalityThresholdExecuted: 2000 },
  }) as [Hex, ...Hex[]],
  data: encodeAbiParameters(
    [{ type: "uint32" }, { type: "bytes32" }, { type: "bytes" }],
    [27, verified.message.sender, verified.body],
  ),
  logIndex: 4,
};
const paid: DeliveryLog = {
  address: expected.token as Hex,
  topics: encodeEventTopics({
    abi: CCTP_RECEIPT_ABI,
    eventName: "Transfer",
    args: { from: `0x${"0".repeat(40)}`, to: expected.recipient as Hex },
  }) as [Hex, ...Hex[]],
  data: encodeAbiParameters([{ type: "uint256" }], [verified.amount]),
  logIndex: 3,
};
describe("CCTP forwarded destination proof", () => {
  it("fingerprints implementation upgrades while retaining direct contract hash semantics", () => {
    const first: Hex = `0x${"11".repeat(20)}`;
    const second: Hex = `0x${"22".repeat(20)}`;
    const old = cctpContractFingerprint("0x6000", [
      { slot: EIP1967_IMPLEMENTATION_SLOT, address: first, code: "0x6001" },
    ]);
    expect(cctpContractFingerprint("0x6000", [])).toBe(codeHashOf("0x6000"));
    expect(
      cctpContractFingerprint("0x6000", [
        { slot: EIP1967_IMPLEMENTATION_SLOT, address: first, code: "0x6002" },
      ]),
    ).not.toBe(old);
    expect(
      cctpContractFingerprint("0x6000", [
        { slot: EIP1967_IMPLEMENTATION_SLOT, address: second, code: "0x6001" },
      ]),
    ).not.toBe(old);
    expect(
      cctpContractFingerprint("0x6000", [
        { slot: USDC_IMPLEMENTATION_SLOT, address: first, code: "0x6001" },
      ]),
    ).not.toBe(old);
    expect(
      cctpContractFingerprint("0x6000", [
        { slot: EIP1967_IMPLEMENTATION_SLOT, address: first, code: undefined },
      ]),
    ).toBe(codeHashOf(undefined));
    expect(proxyImplementationAddress(`0x${"0".repeat(24)}${first.slice(2)}`)).toBe(first);
    expect(proxyImplementationAddress(`0x${"0".repeat(64)}`)).toBeNull();
    expect(() => proxyImplementationAddress(undefined)).toThrow("unavailable");
    expect(() => proxyImplementationAddress(`0x${"11".repeat(32)}`)).toThrow("malformed");
  });

  it("never labels missing durable baselines as verified", () => {
    expect(
      evaluateCctpContractIdentity({
        destinationChain: "sepolia",
        chainId: 11155111,
        blockNumber: 42n,
        blockHash: `0x${"ab".repeat(32)}`,
        txHash: `0x${"cd".repeat(32)}`,
        observations: [{ role: "usdc", address: expected.token, codeHash: codeHashOf("0x6000") }],
        baselines: new Map(),
      }),
    ).toMatchObject({ verdict: "mismatch", issues: ["usdc:baseline_missing"] });
  });
  it("binds contract code identity to the canonical proof block", () => {
    const observations = [
      {
        role: "token_messenger_v2" as const,
        address: expected.destinationMessenger,
        codeHash: codeHashOf("0x6000"),
      },
      {
        role: "message_transmitter_v2" as const,
        address: expected.transmitter,
        codeHash: codeHashOf("0x6001"),
      },
      { role: "usdc" as const, address: expected.token, codeHash: codeHashOf("0x6002") },
    ];
    const baseline = new Map(observations.map((observation) => [observation.role, observation]));
    expect(
      evaluateCctpContractIdentity({
        destinationChain: "sepolia",
        chainId: 11155111,
        blockNumber: 42n,
        blockHash: `0x${"ab".repeat(32)}`,
        txHash: `0x${"cd".repeat(32)}`,
        observations,
        baselines: baseline,
      }).verdict,
    ).toBe("verified");
    expect(
      evaluateCctpContractIdentity({
        destinationChain: "sepolia",
        chainId: 11155111,
        blockNumber: 42n,
        blockHash: `0x${"ab".repeat(32)}`,
        txHash: `0x${"cd".repeat(32)}`,
        observations: [
          { ...observations[0]!, codeHash: codeHashOf("0x6003") },
          ...observations.slice(1),
        ],
        baselines: baseline,
      }).verdict,
    ).toBe("unexpected_upgrade");
  });

  it("requires the exact attested message and an actual native-USDC mint after fees", () => {
    expect(verified.amount).toBe(99600000n);
    expect(verified.feeReconciliation).toEqual({
      burnedAmountSourceUnits: 997000000n,
      forwardingBudgetDestinationUnits: 500000n,
      executedDeductionDestinationUnits: 100000n,
      actualPayoutDestinationUnits: 99600000n,
    });
    expect(matchingCctpPayment([paid, received], raw, expected)).toBe(paid);
    expect(matchingCctpPayment([received], raw, expected)).toBeNull();
    expect(matchingCctpPayment([paid], raw, expected)).toBeNull();
    expect(inspectCctpPayment([received, received, paid], raw, expected).failure).toBe(
      "receipt_mismatch",
    );
    expect(inspectCctpPayment([received], raw, expected).failure).toBe("mint_missing");
    expect(inspectCctpPayment([paid], raw, expected).failure).toBe("receipt_missing");
    expect(
      inspectCctpPayment(
        [
          { ...paid, data: encodeAbiParameters([{ type: "uint256" }], [verified.amount + 1n]) },
          received,
        ],
        raw,
        expected,
      ).failure,
    ).toBe("amount_mismatch");
  });
  it.each([
    { label: "zero fee", maxFee: 500000n, feeExecuted: 0n },
    { label: "one-unit fee", maxFee: 500000n, feeExecuted: 1n },
    { label: "maximum valid fee", maxFee: 99700000n - 1n, feeExecuted: 99700000n - 1n },
  ])("reconciles an integer burn and mint at the $label boundary", ({ maxFee, feeExecuted }) => {
    const burnMessage = hexToBytes(raw);
    burnMessage.set(word(`0x${maxFee.toString(16)}`), 280);
    burnMessage.set(word(`0x${feeExecuted.toString(16)}`), 312);
    const boundaryRaw = toHex(burnMessage);
    const payout = expected.sourceAmount / 10n - feeExecuted;
    const result = inspectCctpMessage(boundaryRaw, expected);
    if (result.failure !== null) throw new Error(`Expected valid CCTP fixture: ${result.failure}`);

    expect(result.amount).toBe(payout);
    expect(result.feeReconciliation).toEqual({
      burnedAmountSourceUnits: expected.sourceAmount,
      forwardingBudgetDestinationUnits: maxFee,
      executedDeductionDestinationUnits: feeExecuted,
      actualPayoutDestinationUnits: payout,
    });

    const mint: DeliveryLog = {
      ...paid,
      data: encodeAbiParameters([{ type: "uint256" }], [payout]),
    };
    expect(matchingCctpPayment([mint], boundaryRaw, expected)).toBe(mint);
  });
  it.each(["sourceToken", "sourceAdapter", "sourceMessenger"] as const)(
    "binds the %s to the indexed source deployment",
    (field) => {
      const replacement = field === "sourceToken" ? expected.sourceAdapter : expected.sourceToken;
      expect(verifiedCctpMessage(raw, { ...expected, [field]: replacement })).toBeNull();
    },
  );
  it("reports bounded field-level diagnostics for domain, token, recipient, and amount mismatches", () => {
    const wrongSourceDomain = hexToBytes(raw);
    new DataView(wrongSourceDomain.buffer).setUint32(4, 6);
    expect(inspectCctpMessage(toHex(wrongSourceDomain), expected).failure).toBe(
      "source_domain_mismatch",
    );
    expect(inspectCctpMessage(raw, { ...expected, destinationDomain: 6 }).failure).toBe(
      "destination_domain_mismatch",
    );
    expect(
      inspectCctpMessage(raw, { ...expected, sourceToken: expected.sourceAdapter }).failure,
    ).toBe("token_mismatch");
    expect(inspectCctpMessage(raw, { ...expected, recipient: expected.token }).failure).toBe(
      "recipient_mismatch",
    );
    expect(
      inspectCctpMessage(raw, { ...expected, sourceAmount: expected.sourceAmount + 10n }).failure,
    ).toBe("amount_mismatch");
  });
  it.each([
    [280, expected.sourceAmount / 10n],
    [280, expected.sourceAmount / 10n + 1n],
    [312, 500001n],
    [312, expected.sourceAmount / 10n],
  ])("rejects inconsistent fee accounting at message offset %i", (offset, value) => {
    const changed = hexToBytes(raw);
    changed.set(word(`0x${value.toString(16)}`), offset);
    expect(inspectCctpMessage(toHex(changed), expected).failure).toBe("fee_mismatch");
  });
  it("rejects a seven-decimal burn that cannot be converted exactly", () => {
    expect(
      inspectCctpMessage(raw, { ...expected, sourceAmount: expected.sourceAmount + 1n }).failure,
    ).toBe("amount_mismatch");
  });
  it.each(["destinationMessenger", "recipient"] as const)("refuses a different %s", (field) => {
    expect(verifiedCctpMessage(raw, { ...expected, [field]: expected.token })).toBeNull();
  });
  it("refuses a different domain or source amount", () => {
    expect(verifiedCctpMessage(raw, { ...expected, destinationDomain: 6 })).toBeNull();
    expect(
      verifiedCctpMessage(raw, { ...expected, sourceAmount: expected.sourceAmount + 10n }),
    ).toBeNull();
  });
  it.each(["transmitter", "token"] as const)(
    "does not trust a log from another %s contract",
    (field) => {
      expect(
        matchingCctpPayment([paid, received], raw, { ...expected, [field]: expected.recipient }),
      ).toBeNull();
    },
  );
  it("refuses an ordinary transfer, incorrect payout and a different nonce", () => {
    const ordinary = {
      ...paid,
      topics: encodeEventTopics({
        abi: CCTP_RECEIPT_ABI,
        eventName: "Transfer",
        args: { from: expected.transmitter as Hex, to: expected.recipient as Hex },
      }) as [Hex, ...Hex[]],
    };
    expect(matchingCctpPayment([ordinary, received], raw, expected)).toBeNull();
    expect(
      matchingCctpPayment(
        [
          { ...paid, data: encodeAbiParameters([{ type: "uint256" }], [verified.amount + 1n]) },
          received,
        ],
        raw,
        expected,
      ),
    ).toBeNull();
    const changed = hexToBytes(raw);
    changed[12] = 1;
    expect(matchingCctpPayment([paid, received], toHex(changed), expected)).toBeNull();
  });
  it("refuses excessive fees and insufficient finality", () => {
    const changed = hexToBytes(raw);
    changed.set(word(`0x${600000n.toString(16)}`), 312);
    expect(verifiedCctpMessage(toHex(changed), expected)).toBeNull();
    expect(inspectCctpMessage(toHex(changed), expected).failure).toBe("fee_mismatch");
    const slow = hexToBytes(raw);
    new DataView(slow.buffer).setUint32(144, 1000);
    expect(verifiedCctpMessage(toHex(slow), expected)).toBeNull();
  });
  it("treats Circle's forward hash only as a candidate, never as delivered", () => {
    const txHash = `0x${"aa".repeat(32)}`;
    expect(reportFor({ status: "complete", forwardTxHash: txHash }).forwardTxHash).toBe(txHash);
    expect(reportFor({ status: "complete", forwardTxHash: txHash }).status).toBe("attested");
    expect(
      reportFor({ status: "complete", forwardTxHash: "invalid" }).forwardTxHash,
    ).toBeUndefined();
  });
  it("keeps full-width message identifiers and omits oversized provider payloads", () => {
    const reference = `0x${"ab".repeat(32)}`;
    const report = reportFor({
      status: "complete",
      eventNonce: reference,
      delayReason: "token=provider-secret",
      message: `0x${"ab".repeat(8192)}`,
    });
    expect(report.reference).toBe(reference);
    expect(report.railStatus).toBe("complete");
    expect(report.messageBytes).toBeNull();
  });
  it("tracks attestation versions by digest without retaining signature bytes", () => {
    const signature = `0x${"c1".repeat(65)}`;
    const report = reportFor({
      status: "fast_complete",
      message: raw,
      attestation: signature,
      attestationType: "fast",
    });
    expect(report.cctpMessageVersion?.attestationDigest).toMatch(/^0x[0-9a-f]{64}$/);
    expect(report.cctpMessageVersion?.attestationType).toBe("fast");
    expect(JSON.stringify(report.cctpMessageVersion)).not.toContain(signature);
  });
  it("persists only the bounded verification failure code with the attestation", async () => {
    let statement = "";
    let parameters: readonly unknown[] = [];
    const observedVersion = {
      messageNonce: nonce,
      messageDigest: cctpMessageIdentity(raw)!.digest,
      forwardTxHash: `0x${"12".repeat(32)}` as const,
      providerStatus: "expired" as const,
      attestationDigest: `0x${"34".repeat(32)}`,
      attestationType: "standard" as const,
      attestationTimestamp: null,
      expirationBlock: "18446744073709551616",
      observedAt: new Date("2026-11-19T09:00:00Z"),
    };
    const db: Queryable = {
      query(sql, values = []) {
        statement = sql;
        parameters = values;
        return Promise.resolve({ rows: [], rowCount: 1 });
      },
    };
    await writeAttestation(db, {
      transferId: 7n,
      route: 0,
      status: "pending",
      railStatus: "complete",
      railReference: `0x${"ab".repeat(32)}`,
      attestedAt: null,
      checkedAt: new Date("2026-11-19T09:00:00Z"),
      checkFailures: 0,
      lastError: null,
      retryAttempts: 0,
      nextAttemptAt: new Date("2026-11-19T09:01:00Z"),
      retryClass: null,
      verificationFailure: "recipient_mismatch",
      cctpMessageVersions: [observedVersion],
    });
    expect(statement).toContain("verification_failure = EXCLUDED.verification_failure");
    expect(statement).toContain("cctp_message_versions");
    expect(parameters[13]).toBe("recipient_mismatch");
    expect(parameters[15]).toBe(JSON.stringify([observedVersion]));
    expect(String(parameters[15])).not.toContain("signature");
  });
});

const evm = vi.hoisted(() => ({
  getChainId: vi.fn(),
  getTransactionReceipt: vi.fn(),
  getBlockNumber: vi.fn(),
  getBlock: vi.fn(),
  getCode: vi.fn(),
  getStorageAt: vi.fn(),
}));
vi.mock("viem", async (original) => ({
  ...(await original<typeof Viem>()),
  createPublicClient: () => evm,
}));

describe("CCTP full message identity", () => {
  /** Same bottom eight bytes, so the same displayed nonce, but a different full 32-byte nonce. */
  const sibling = (() => {
    const changed = hexToBytes(raw);
    changed[12] = 0x01;
    return toHex(changed);
  })();
  const displayed = BigInt(`0x${nonce.slice(-16)}`).toString();

  it("keeps two messages with the same displayed nonce distinct", () => {
    const first = cctpMessageIdentity(raw);
    const second = cctpMessageIdentity(sibling);
    expect(first?.nonce).toBe(nonce);
    expect(second?.nonce).not.toBe(first?.nonce);
    expect(second?.digest).not.toBe(first?.digest);
    expect(second?.nonce.slice(-16)).toBe(first?.nonce.slice(-16));

    const a = reportFor({ status: "complete", eventNonce: displayed, message: raw });
    const b = reportFor({ status: "complete", eventNonce: displayed, message: sibling });
    expect(a.reference).toBe(first?.nonce);
    expect(b.reference).toBe(second?.nonce);
    expect(a.messageDigest).toBe(first?.digest);
    expect(b.messageDigest).toBe(second?.digest);
    expect(a.reference).not.toBe(displayed);
  });

  it("gives an exact repeated message one identity", () => {
    expect(cctpMessageIdentity(raw)).toEqual(
      cctpMessageIdentity(raw.toUpperCase().replace("0X", "0x")),
    );
  });

  it("withholds a provider message whose nonce contradicts the provider reference", () => {
    const fullMismatch = reportFor({
      status: "complete",
      eventNonce: `0x${"cd".repeat(32)}`,
      message: raw,
    });
    expect(fullMismatch.messageBytes).toBeNull();
    expect(fullMismatch.messageNonce).toBeNull();
    expect(fullMismatch.reference).toBeNull();
    const shortMismatch = reportFor({ status: "complete", eventNonce: "1", message: raw });
    expect(shortMismatch.messageBytes).toBeNull();
    expect(shortMismatch.reference).toBeNull();
  });

  it("recognizes CCTP replacement semantics without permitting burn-body changes", () => {
    const changedCaller = hexToBytes(raw);
    changedCaller[108] = 1;
    const callerReplacement = toHex(changedCaller);
    expect(inspectCctpReplacementEquivalence(raw, callerReplacement)).toEqual({
      equivalent: true,
      failure: null,
    });

    const changedRecipient = hexToBytes(raw);
    changedRecipient[184] = 0x22;
    expect(inspectCctpReplacementEquivalence(raw, toHex(changedRecipient))).toEqual({
      equivalent: false,
      failure: "recipient_mismatch",
    });

    const changedFee = hexToBytes(raw);
    changedFee[311] = (changedFee[311] ?? 0) + 1;
    expect(inspectCctpReplacementEquivalence(raw, toHex(changedFee))).toEqual({
      equivalent: false,
      failure: "invalid_message",
    });
  });

  it("retains every message candidate returned for one source transaction", async () => {
    const fetch = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            messages: [
              { status: "complete", eventNonce: displayed, message: raw },
              { status: "complete", eventNonce: displayed, message: sibling },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    const result = await new IrisClient("testnet", { fetch }).look({
      transferId: 1n,
      route: RouteKind.Cctp,
      originChain: "stellar-testnet",
      destinationChain: "sepolia",
      nonce: 1n,
      originTx: "source-burn-tx",
      status: null,
      checkFailures: 0,
      retryAttempts: 0,
      delivered: false,
    });
    expect(result.kind).toBe("found");
    if (result.kind !== "found") return;
    expect(result.report.candidates?.map((candidate) => candidate.messageBytes)).toEqual([
      raw,
      sibling,
    ]);
    expect(result.report.candidates?.[0]?.cctpMessageVersion).toMatchObject({
      messageNonce: nonce,
      providerStatus: "attested",
      attestationDigest: null,
      expirationBlock: null,
    });
  });

  it("keeps an expired original auditable without making the transfer terminal", async () => {
    const fetch = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            messages: [{ status: "expired", eventNonce: displayed, message: raw }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    const result = await new IrisClient("testnet", { fetch }).look({
      transferId: 1n,
      route: RouteKind.Cctp,
      originChain: "stellar-testnet",
      destinationChain: "sepolia",
      nonce: 1n,
      originTx: "source-burn-tx",
      status: null,
      checkFailures: 0,
      retryAttempts: 0,
      delivered: false,
    });
    expect(result.kind).toBe("found");
    if (result.kind !== "found") return;
    expect(result.report.status).toBe("pending");
    expect(result.report.cctpMessageVersion?.providerStatus).toBe("expired");
  });

  describe("delivery association", () => {
    const base = loadConfig({ env: completeEnv() });
    const source = base.deployments.networks["stellar-testnet"];
    if (source?.family !== "stellar") throw new Error("Expected Stellar source deployment.");
    const config = {
      ...base,
      deployments: {
        ...base.deployments,
        networks: {
          ...base.deployments.networks,
          "stellar-testnet": {
            ...source,
            adapters: { ...source.adapters, [RouteKind.Cctp]: expected.sourceAdapter },
            tokens: {
              ...source.tokens,
              USDC: { ...source.tokens.USDC!, sacId: expected.sourceToken },
            },
          },
        },
      },
    };
    const hash: Hex = `0x${"ef".repeat(32)}`;
    const transfer: PendingTransfer = {
      transferId: 41n,
      route: RouteKind.Cctp,
      originChain: "stellar-testnet",
      destinationChain: "sepolia",
      nonce: 9001n,
      originTx: "source-burn-tx",
      status: "attested",
      checkFailures: 0,
      retryAttempts: 0,
      delivered: false,
    };
    const stored = {
      origin_chain: transfer.originChain,
      nonce: transfer.nonce.toString(),
      origin_tx: transfer.originTx,
      destination_chain: transfer.destinationChain,
      token: expected.sourceToken,
      net_amount: expected.sourceAmount.toString(),
      destination: `0x${expected.recipient.slice(2).padStart(64, "0")}`,
    };
    const identity = cctpMessageIdentity(raw)!;
    const report: RailReport = {
      status: "attested",
      railStatus: "complete",
      reference: identity.nonce,
      attestedAt: null,
      forwardTxHash: hash,
      messageBytes: raw,
      messageNonce: identity.nonce,
      messageDigest: identity.digest,
    };
    const database = (
      source: Record<string, unknown> | null,
      delivered: readonly Record<string, unknown>[] = [],
    ): Queryable => {
      const baselines = new Map<string, Record<string, unknown>>();
      return {
        query(sql: string, params: readonly unknown[] = []) {
          if (sql.includes("INSERT INTO cctp_contract_baseline")) {
            const role = String(params[1]);
            if (!baselines.has(role))
              baselines.set(role, { role, contract_address: params[2], code_hash: params[3] });
            return Promise.resolve({ rows: [], rowCount: 1 });
          }
          if (sql.includes("FROM cctp_contract_baseline"))
            return Promise.resolve({ rows: [...baselines.values()], rowCount: baselines.size });
          if (sql.includes("INSERT INTO cctp_contract_diagnostic"))
            return Promise.resolve({ rows: [], rowCount: 1 });
          return Promise.resolve(
            sql.includes("FROM inbound_delivery")
              ? { rows: [...delivered], rowCount: delivered.length }
              : { rows: source ? [source] : [], rowCount: source ? 1 : 0 },
          );
        },
      };
    };

    beforeEach(() => {
      evm.getChainId.mockResolvedValue(11155111);
      evm.getBlockNumber.mockResolvedValue(1000n);
      evm.getTransactionReceipt.mockResolvedValue({
        status: "success",
        blockNumber: 100n,
        transactionHash: hash,
        blockHash: hash,
        logs: [received, paid],
      });
      evm.getBlock.mockResolvedValue({ hash, timestamp: 1700000000n });
      evm.getCode.mockReset().mockResolvedValue("0x6000");
      evm.getStorageAt.mockReset().mockResolvedValue(`0x${"0".repeat(64)}`);
    });

    it("retries the complete CCTP proof on the secondary destination RPC", async () => {
      const withSecondary = {
        ...config,
        destinationVerification: {
          ...config.destinationVerification,
          evmRpcUrls: {
            ...config.destinationVerification.evmRpcUrls,
            sepolia: ["https://primary.example/private-key", "https://secondary.example/rpc"],
          },
        },
      };
      evm.getTransactionReceipt.mockRejectedValueOnce(new Error("primary unavailable"));

      const result = await inspectCctpDelivery(withSecondary, database(stored), transfer, report);

      expect(result.delivery).not.toBeNull();
      expect(evm.getTransactionReceipt).toHaveBeenCalledTimes(2);
    });

    it("does not produce CCTP delivery when all destination RPCs report another chain", async () => {
      const withSecondary = {
        ...config,
        destinationVerification: {
          ...config.destinationVerification,
          evmRpcUrls: {
            ...config.destinationVerification.evmRpcUrls,
            sepolia: ["https://primary.example/rpc", "https://secondary.example/rpc"],
          },
        },
      };
      evm.getChainId.mockResolvedValue(1);

      await expect(
        inspectCctpDelivery(withSecondary, database(stored), transfer, report),
      ).rejects.toMatchObject({ name: "DestinationVerificationRpcError" });
      expect(evm.getTransactionReceipt).not.toHaveBeenCalled();
    });

    it("records the full nonce and replays an exact repeat for the same transfer", async () => {
      const first = await inspectCctpDelivery(config, database(stored), transfer, report);
      expect(first.failure).toBeNull();
      expect(first.delivery?.row.railMessageId).toBe(identity.nonce);
      const repeat = await inspectCctpDelivery(
        config,
        database(stored, [{ source_transfer_id: "41" }]),
        transfer,
        report,
      );
      expect(repeat.failure).toBeNull();
      expect(repeat.delivery).toEqual(first.delivery);
    });

    it("verifies the active replacement receipt while retaining the expired original reference", async () => {
      const replacementBytes = hexToBytes(raw);
      replacementBytes[108] = 1;
      const replacement = toHex(replacementBytes);
      const replacementIdentity = cctpMessageIdentity(replacement);
      if (!replacementIdentity) throw new Error("Expected valid replacement identity");
      const withReplacement: RailReport = {
        ...report,
        candidates: [
          { ...report, status: "expired" },
          {
            ...report,
            status: "attested",
            messageBytes: replacement,
            messageNonce: replacementIdentity.nonce,
            messageDigest: replacementIdentity.digest,
          },
        ],
      };

      const result = await inspectCctpDelivery(config, database(stored), transfer, withReplacement);

      expect(result.delivery).not.toBeNull();
      if (!("storedEvidence" in result)) throw new Error("Expected stored CCTP proof evidence");
      expect(result.storedEvidence.messageBytes).toBe(replacement);
      expect(result.storedEvidence.messageDigest).toBe(replacementIdentity.digest);
    });

    it.each([
      [196, "recipient_mismatch"],
      [184, "invalid_message"],
    ])("does not deliver when a replacement changes recipient byte %s", async (offset, failure) => {
      const changedRecipient = hexToBytes(raw);
      // The bytes32 recipient starts at 184; its EVM address starts after 12 padding bytes.
      changedRecipient[offset] = 0x22;
      const replacement = toHex(changedRecipient);
      const replacementIdentity = cctpMessageIdentity(replacement);
      if (!replacementIdentity) throw new Error("Expected valid replacement identity");
      const withReplacement: RailReport = {
        ...report,
        candidates: [
          { ...report, status: "expired" },
          {
            ...report,
            status: "attested",
            messageBytes: replacement,
            messageNonce: replacementIdentity.nonce,
            messageDigest: replacementIdentity.digest,
          },
        ],
      };

      const result = await inspectCctpDelivery(config, database(stored), transfer, withReplacement);

      expect(result).toMatchObject({
        delivery: null,
        failure,
        proofEvidence: null,
      });
    });

    it("leaves unrecognized same-nonce replacement changes unresolved", async () => {
      const changedFee = hexToBytes(raw);
      changedFee[311] = (changedFee[311] ?? 0) + 1;
      const replacement = toHex(changedFee);
      const replacementIdentity = cctpMessageIdentity(replacement);
      if (!replacementIdentity) throw new Error("Expected valid replacement identity");
      const withReplacement: RailReport = {
        ...report,
        candidates: [
          { ...report, status: "expired" },
          {
            ...report,
            status: "attested",
            messageBytes: replacement,
            messageNonce: replacementIdentity.nonce,
            messageDigest: replacementIdentity.digest,
          },
        ],
      };

      const result = await inspectCctpDelivery(config, database(stored), transfer, withReplacement);

      expect(result).toMatchObject({
        delivery: null,
        failure: "invalid_message",
        proofEvidence: null,
      });
    });

    it("rejects a racing first-use code observation after rereading the immutable winner", async () => {
      const db = database(stored);
      let inserted = false;
      const racing: Queryable = {
        async query(sql, params = []) {
          if (!inserted && sql.includes("INSERT INTO cctp_contract_baseline")) {
            inserted = true;
            await db.query(sql, [
              params[0],
              params[1],
              params[2],
              codeHashOf("0x6001"),
              params[4],
              params[5],
            ]);
          }
          return db.query(sql, params);
        },
      };
      const result = await inspectCctpDelivery(config, racing, transfer, report);
      expect(inserted).toBe(true);
      expect(result).toMatchObject({
        delivery: null,
        failure: "configuration_unavailable",
        proofEvidence: null,
      });
    });

    it.each([EIP1967_IMPLEMENTATION_SLOT, USDC_IMPLEMENTATION_SLOT])(
      "detects a USDC implementation upgrade through slot %s",
      async (slot) => {
        const implementation: Hex = `0x${"12".repeat(20)}`;
        let implementationCode: Hex = "0x6001";
        evm.getStorageAt.mockImplementation(
          ({ address, slot: requested }: { address: Hex; slot: Hex }) =>
            Promise.resolve(
              address.toLowerCase() === expected.token.toLowerCase() && requested === slot
                ? `0x${"0".repeat(24)}${implementation.slice(2)}`
                : `0x${"0".repeat(64)}`,
            ),
        );
        evm.getCode.mockImplementation(({ address }: { address: Hex }) =>
          Promise.resolve(address === implementation ? implementationCode : "0x6000"),
        );
        const db = database(stored);
        expect((await inspectCctpDelivery(config, db, transfer, report)).delivery).not.toBeNull();
        implementationCode = "0x6002";
        expect(await inspectCctpDelivery(config, db, transfer, report)).toMatchObject({
          delivery: null,
          failure: "configuration_unavailable",
        });
        expect(evm.getStorageAt).toHaveBeenCalledWith({
          address: expected.token,
          slot,
          blockNumber: 100n,
        });
        expect(evm.getCode).toHaveBeenCalledWith({ address: implementation, blockNumber: 100n });
      },
    );

    it("rejects empty implementation code without seeding its baseline", async () => {
      const implementation: Hex = `0x${"12".repeat(20)}`;
      evm.getStorageAt.mockResolvedValue(`0x${"0".repeat(24)}${implementation.slice(2)}`);
      evm.getCode.mockImplementation(({ address }: { address: Hex }) =>
        Promise.resolve(address === implementation ? "0x" : "0x6000"),
      );
      const db = database(stored);
      expect(await inspectCctpDelivery(config, db, transfer, report)).toMatchObject({
        delivery: null,
        failure: "configuration_unavailable",
      });
      expect(
        (await db.query("SELECT role, contract_address, code_hash FROM cctp_contract_baseline"))
          .rows,
      ).toHaveLength(0);
    });

    it("rechecks canonical block identity after reading implementation code", async () => {
      evm.getBlock
        .mockResolvedValueOnce({ hash, timestamp: 1700000000n })
        .mockResolvedValueOnce({ hash: `0x${"aa".repeat(32)}`, timestamp: 1700000000n });
      const db = database(stored);
      expect(await inspectCctpDelivery(config, db, transfer, report)).toMatchObject({
        delivery: null,
        failure: "non_canonical_receipt",
      });
      expect(
        (await db.query("SELECT role, contract_address, code_hash FROM cctp_contract_baseline"))
          .rows,
      ).toHaveLength(0);
    });

    it("never re-associates a message already delivered for another transfer", async () => {
      const result = await inspectCctpDelivery(
        config,
        database(stored, [{ source_transfer_id: "40" }]),
        transfer,
        report,
      );
      expect(result).toMatchObject({ delivery: null, failure: "message_already_delivered" });
    });

    it("matches the complete source intent when unrelated candidates share the source tx", async () => {
      const result = await inspectCctpDelivery(config, database(stored), transfer, {
        ...report,
        candidates: [{ ...report, messageBytes: "0x01" }, report],
      });
      expect(result.failure).toBeNull();
      expect(result.delivery?.row.railMessageId).toBe(identity.nonce);
    });

    it("keeps duplicate complete candidates unverified", async () => {
      const result = await inspectCctpDelivery(config, database(stored), transfer, {
        ...report,
        candidates: [report, report],
      });
      expect(result).toMatchObject({ delivery: null, failure: "invalid_message" });
    });

    it("refuses a report whose bound digest or nonce differs from the message bytes", async () => {
      for (const changed of [
        { ...report, messageDigest: `0x${"00".repeat(32)}` },
        { ...report, messageNonce: `0x${"00".repeat(32)}` },
      ]) {
        expect(
          (await inspectCctpDelivery(config, database(stored), transfer, changed)).failure,
        ).toBe("invalid_message");
      }
    });

    it.each([
      ["origin_chain", "ethereum"],
      ["nonce", "9002"],
      ["origin_tx", "another-burn-tx"],
      ["destination_chain", "base-sepolia"],
    ])("requires the stored %s burn binding", async (column, value) => {
      const result = await inspectCctpDelivery(
        config,
        database({ ...stored, [column]: value }),
        transfer,
        report,
      );
      expect(result).toMatchObject({ delivery: null, failure: "source_transfer_missing" });
    });

    it("requires the source row to exist on the CCTP route", async () => {
      expect((await inspectCctpDelivery(config, database(null), transfer, report)).failure).toBe(
        "source_transfer_missing",
      );
    });

    it("exposes canonical proof evidence with bounded public references on success", async () => {
      const result = await inspectCctpDelivery(config, database(stored), transfer, report);
      expect(result.failure).toBeNull();
      expect(result.delivery).not.toBeNull();
      if (result.proofEvidence === null) throw new Error("Expected successful delivery");
      expect(result.proofEvidence.txHash).toBe(hash);
      expect(result.proofEvidence.blockNumber).toBe("100");
      expect(typeof result.proofEvidence.blockNumber).toBe("string");
      expect(result.proofEvidence.blockHash).toBe(hash);
      expect(result.proofEvidence.messageNonce).toBe(identity.nonce);
      expect(result.proofEvidence.messageDigest).toBe(identity.digest);
      // mintAmount is an integer string — no floating point
      expect(result.proofEvidence.mintAmount).toBe("99600000");
      expect(typeof result.proofEvidence.mintAmount).toBe("string");
      expect(result.proofEvidence.destinationChain).toBe("sepolia");
      expect(result.storedEvidence.receiptLogIndex).toBe(4);
      expect(result.storedEvidence.verificationContext).toMatchObject({
        schema: "cctp-proof-verification/v1",
        chainId: 11155111,
        sourceDomain: 27,
        destinationDomain: expected.destinationDomain,
        destinationMessenger: expected.destinationMessenger,
        messageTransmitter: expected.transmitter,
        token: expected.token,
        recipient: expected.recipient,
        sourceAmount: expected.sourceAmount.toString(),
        requiredConfirmations: 3,
        observedConfirmations: "901",
        receiptChecks: [
          "successful_transaction",
          "canonical_block_hash",
          "exact_message_received_event",
          "native_usdc_mint_from_zero_address",
        ],
      });
      // No credential or adapter address leaks
      const serialized = JSON.stringify(result.proofEvidence);
      expect(serialized).not.toMatch(/apiKey|secret|password|sourceAdapter|CARH6I/i);
    });

    it("does not set proofEvidence when delivery fails", async () => {
      const result = await inspectCctpDelivery(
        config,
        database(stored, [{ source_transfer_id: "40" }]),
        transfer,
        report,
      );
      expect(result.proofEvidence).toBeNull();
      expect(result.failure).toBe("message_already_delivered");
    });

    it("reopens a confirmed delivery when its saved destination block is orphaned", async () => {
      const evidence = {
        id: "71",
        transfer_id: "41",
        destination_chain: "sepolia",
        tx_hash: hash,
        block_number: "100",
        block_hash: hash,
        mint_log_index: "3",
        receipt_log_index: 4,
        message_nonce: identity.nonce,
        message_digest: identity.digest,
        message_bytes: raw,
        token: expected.token.toLowerCase(),
        recipient: expected.recipient.toLowerCase(),
        amount: verified.amount.toString(),
        source_binding: {
          originChain: transfer.originChain,
          nonce: transfer.nonce.toString(),
          originTx: transfer.originTx,
          destinationChain: transfer.destinationChain,
          token: expected.sourceToken,
          amount: expected.sourceAmount.toString(),
          destination: stored.destination,
        },
      };
      let evidenceStatus = "canonical";
      let inboundExists = true;
      let reopened = false;
      const base = database(stored, [{ source_transfer_id: "41" }]);
      const db: Transactional = {
        async query(sql, params = []) {
          if (sql.includes("FROM cctp_delivery_evidence WHERE status = 'canonical'"))
            return { rows: evidenceStatus === "canonical" ? [evidence] : [], rowCount: 1 };
          if (sql.includes("FROM outbound_transfer WHERE id = $1 AND route = $2"))
            return { rows: [{ id: "41", route: RouteKind.Cctp, ...stored }], rowCount: 1 };
          if (sql.includes("DELETE FROM inbound_delivery")) {
            inboundExists = false;
            return { rows: [], rowCount: 1 };
          }
          if (sql.includes("UPDATE rail_attestation SET status = 'attested'")) {
            reopened = true;
            return { rows: [], rowCount: 1 };
          }
          if (sql.includes("FROM inbound_delivery")) {
            return inboundExists
              ? base.query(sql, params)
              : Promise.resolve({ rows: [], rowCount: 0 });
          }
          if (sql.includes("UPDATE cctp_delivery_evidence SET status = 'orphaned'")) {
            evidenceStatus = "orphaned";
            return { rows: [{ id: "71" }], rowCount: 1 };
          }
          if (sql.includes("SELECT id FROM outbound_transfer WHERE id = $1 FOR UPDATE"))
            return { rows: [{ id: "41" }], rowCount: 1 };
          return base.query(sql, params);
        },
        transaction(work) {
          return work(this);
        },
      };
      evm.getBlock.mockResolvedValueOnce({
        hash: `0x${"aa".repeat(32)}`,
        timestamp: 1700000000n,
      });

      const count = await revalidateCctpDeliveryProofs(config, db, 10);

      expect(count).toBe(1);
      expect(evidenceStatus).toBe("orphaned");
      expect(inboundExists).toBe(false);
      expect(reopened).toBe(true);
      expect(evm.getTransactionReceipt).toHaveBeenCalledWith({ hash });
    });

    it("retains a canonical proof's exact integer amount and token during revalidation", async () => {
      const evidence = {
        id: "72",
        transfer_id: "41",
        destination_chain: "sepolia",
        tx_hash: hash,
        block_number: "100",
        block_hash: hash,
        mint_log_index: "3",
        receipt_log_index: 4,
        message_nonce: identity.nonce,
        message_digest: identity.digest,
        message_bytes: raw,
        token: expected.token.toLowerCase(),
        recipient: expected.recipient.toLowerCase(),
        amount: verified.amount.toString(),
        source_binding: {
          originChain: transfer.originChain,
          nonce: transfer.nonce.toString(),
          originTx: transfer.originTx,
          destinationChain: transfer.destinationChain,
          token: expected.sourceToken,
          amount: expected.sourceAmount.toString(),
          destination: stored.destination,
        },
      };
      let markedCanonical = false;
      const base = database(stored, [{ source_transfer_id: "41" }]);
      const db: Transactional = {
        async query(sql, params = []) {
          if (sql.includes("FROM cctp_delivery_evidence WHERE status = 'canonical'"))
            return { rows: [evidence], rowCount: 1 };
          if (sql.includes("FROM outbound_transfer WHERE id = $1 AND route = $2"))
            return { rows: [{ id: "41", route: RouteKind.Cctp, ...stored }], rowCount: 1 };
          if (sql.includes("UPDATE cctp_delivery_evidence SET last_revalidated_at = now()")) {
            markedCanonical = true;
            expect(evidence.amount).toBe("99600000");
            expect(evidence.token).toBe(expected.token.toLowerCase());
            return { rows: [], rowCount: 1 };
          }
          return base.query(sql, params);
        },
        transaction(work) {
          return work(this);
        },
      };

      const count = await revalidateCctpDeliveryProofs(config, db, 10);

      expect(count).toBe(0);
      expect(markedCanonical).toBe(true);
      expect(evm.getTransactionReceipt).toHaveBeenCalledWith({ hash });
    });
  });
});

describe("CCTP proof check summary (describeCctpProofChecks)", () => {
  const candidateForwardTx = `0x${"aa".repeat(32)}` as const;
  const baseReport: RailReport = {
    status: "attested",
    railStatus: "complete",
    reference: null,
    attestedAt: null,
  };

  it("lists forward_tx_missing and message_missing when both are absent", () => {
    const summary = describeCctpProofChecks(baseReport, null);
    expect(summary.hasForwardTxHash).toBe(false);
    expect(summary.hasMessageBytes).toBe(false);
    expect(summary.hasMessageIdentity).toBe(false);
    expect(summary.missingChecks).toContain("forward_tx_missing");
    expect(summary.missingChecks).toContain("message_missing");
    expect(summary.evidence).toBeNull();
  });

  it("sets hasForwardTxHash when a valid 0x hash is present", () => {
    const summary = describeCctpProofChecks(
      { ...baseReport, forwardTxHash: candidateForwardTx },
      null,
    );
    expect(summary.hasForwardTxHash).toBe(true);
    expect(summary.missingChecks).not.toContain("forward_tx_missing");
  });

  it("sets hasMessageBytes when valid hex message bytes are present", () => {
    const summary = describeCctpProofChecks({ ...baseReport, messageBytes: raw }, null);
    expect(summary.hasMessageBytes).toBe(true);
    expect(summary.missingChecks).not.toContain("message_missing");
  });

  it("sets hasMessageIdentity only when both nonce and digest are present alongside message bytes", () => {
    const id = cctpMessageIdentity(raw);
    if (!id) throw new Error("Expected valid test message identity");
    const withIdentity = describeCctpProofChecks(
      { ...baseReport, messageBytes: raw, messageNonce: id.nonce, messageDigest: id.digest },
      null,
    );
    expect(withIdentity.hasMessageIdentity).toBe(true);

    const withoutNonce = describeCctpProofChecks(
      { ...baseReport, messageBytes: raw, messageDigest: id.digest },
      null,
    );
    expect(withoutNonce.hasMessageIdentity).toBe(false);
  });

  it("surfaces a secondary durable failure not already in missingChecks", () => {
    const summary = describeCctpProofChecks(
      { ...baseReport, forwardTxHash: candidateForwardTx, messageBytes: raw },
      "receipt_reverted",
    );
    expect(summary.missingChecks).toContain("receipt_reverted");
    expect(summary.missingChecks).not.toContain("forward_tx_missing");
    expect(summary.missingChecks).not.toContain("message_missing");
  });

  it("does not duplicate forward_tx_missing or message_missing when already in missingChecks", () => {
    const summary = describeCctpProofChecks(baseReport, "forward_tx_missing");
    const count = summary.missingChecks.filter((c) => c === "forward_tx_missing").length;
    expect(count).toBe(1);
  });

  it("produces an empty missingChecks list when all ingredients are present", () => {
    const id = cctpMessageIdentity(raw);
    if (!id) throw new Error("Expected valid test message identity");
    const summary = describeCctpProofChecks(
      {
        ...baseReport,
        forwardTxHash: candidateForwardTx,
        messageBytes: raw,
        messageNonce: id.nonce,
        messageDigest: id.digest,
      },
      null,
    );
    expect(summary.missingChecks).toHaveLength(0);
    expect(summary.hasForwardTxHash).toBe(true);
    expect(summary.hasMessageBytes).toBe(true);
    expect(summary.hasMessageIdentity).toBe(true);
  });

  it("never lets a provider status alone establish delivery — evidence is always null", () => {
    // Even with attested status and a known nonce, describeCctpProofChecks never sets evidence.
    const id = cctpMessageIdentity(raw);
    if (!id) throw new Error("Expected valid test message identity");
    const summary = describeCctpProofChecks(
      {
        ...baseReport,
        status: "attested",
        forwardTxHash: candidateForwardTx,
        messageBytes: raw,
        messageNonce: id.nonce,
        messageDigest: id.digest,
      },
      null,
    );
    // The only allowed source of evidence is inspectCctpDelivery with a live EVM receipt.
    expect(summary.evidence).toBeNull();
  });

  it("omits oversized or malformed message bytes from hasMessageBytes", () => {
    const oversized = describeCctpProofChecks(
      { ...baseReport, messageBytes: `0x${"ab".repeat(4097)}` },
      null,
    );
    expect(oversized.hasMessageBytes).toBe(false);

    const malformed = describeCctpProofChecks({ ...baseReport, messageBytes: "not-hex" }, null);
    expect(malformed.hasMessageBytes).toBe(false);
  });

  it("summary output contains only bounded public references, no credentials", () => {
    const summary: CctpProofCheckSummary = describeCctpProofChecks(
      {
        ...baseReport,
        forwardTxHash: candidateForwardTx,
        messageBytes: raw,
      },
      "amount_mismatch",
    );
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toMatch(/apiKey|token=|secret|password|authorization/i);
    // The failure code itself is bounded — it's one of the allow-listed enum values
    expect(summary.missingChecks).toContain("amount_mismatch");
  });
});

describe("CCTP pending transfer proof check regression", () => {
  const candidateForwardTx = `0x${"aa".repeat(32)}` as const;
  /**
   * Verifies that a report without forwardTxHash or messageBytes shows the right
   * missing checks without touching the database — mirrors what the pass does when
   * it records forward_tx_missing or message_missing without consuming check_failures.
   */
  it("forward_tx_missing is retryable and does not expose internal fields", () => {
    const summary = describeCctpProofChecks(
      {
        status: "attested",
        railStatus: "complete",
        reference: null,
        attestedAt: null,
        // No forwardTxHash
        messageBytes: raw,
      },
      null,
    );
    expect(summary.hasForwardTxHash).toBe(false);
    expect(summary.hasMessageBytes).toBe(true);
    expect(summary.missingChecks).toEqual(["forward_tx_missing"]);
    expect(summary.evidence).toBeNull();
  });

  it("message_missing is retryable and both forward_tx and message checks are shown", () => {
    const summary = describeCctpProofChecks(
      {
        status: "attested",
        railStatus: "complete",
        reference: null,
        attestedAt: null,
        forwardTxHash: candidateForwardTx,
        // No messageBytes
      },
      null,
    );
    expect(summary.hasForwardTxHash).toBe(true);
    expect(summary.hasMessageBytes).toBe(false);
    expect(summary.missingChecks).toEqual(["message_missing"]);
    expect(summary.evidence).toBeNull();
  });

  it("provider status 'attested' with both ingredients still yields evidence:null until receipt confirmed", () => {
    const id = cctpMessageIdentity(raw);
    if (!id) throw new Error("Expected valid test message identity");
    const summary = describeCctpProofChecks(
      {
        status: "attested",
        railStatus: "complete",
        reference: id.nonce,
        attestedAt: new Date(),
        forwardTxHash: candidateForwardTx,
        messageBytes: raw,
        messageNonce: id.nonce,
        messageDigest: id.digest,
      },
      null,
    );
    // All ingredients present — missingChecks is empty — but evidence is still null
    // because confirming delivery requires inspectCctpDelivery with an EVM receipt.
    expect(summary.missingChecks).toHaveLength(0);
    expect(summary.evidence).toBeNull();
  });
  it("persists the CCTP fee reconciliation as integer base units with the indexed delivery", async () => {
    let statement = "";
    let parameters: readonly unknown[] = [];
    const db: Queryable = {
      query(sql, values = []) {
        statement = sql;
        parameters = values;
        return Promise.resolve({ rows: [], rowCount: 1 });
      },
    };
    await writeInbound(
      db,
      {
        chainKey: "sepolia",
        block: 100n,
        txHash: `0x${"11".repeat(32)}`,
        logIndex: 4,
        observedAt: new Date("2026-11-19T09:00:00Z"),
      },
      {
        sourceTransferId: 7n,
        route: RouteKind.Cctp,
        sourceChain: "stellar-testnet",
        sourceNonce: 8n,
        railMessageId: nonce,
        recipient: expected.recipient,
        token: expected.token,
        amount: 99600000n,
        delivered: true,
        claimId: null,
        cctpFeeReconciliation: verified.feeReconciliation,
      },
    );
    expect(statement).toContain("cctp_actual_payout_destination_units");
    expect(parameters.slice(15)).toEqual(["997000000", "500000", "100000", "99600000"]);
  });
});
