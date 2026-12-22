/**
 * Circle's Iris, which is where a CCTP transfer lives between the burn and the mint.
 *
 * Lookup is by the source transaction hash, which the indexer already has in
 * `outbound_transfer.origin_tx`. The alternative is deriving the message hash from the burn, and
 * there is no reason to: `GET /v2/messages/{domain}?transactionHash=` takes the hash directly, and
 * the `railRef` on a CCTP `BridgeOut` is a word of zeroes anyway.
 *
 * Three things measured against the sandbox rather than assumed, because all three change what the
 * code has to do:
 *
 * A 404 is the pending state. An unknown transaction comes back `404` with
 * `{"error":"Message not found for provided parameters"}`, and that is what every transfer looks
 * like for the first minute of its life. Classifying a 4xx as a failure the way the Soroban RPC
 * client does would make the normal case look broken and would spend the backoff on it. A 400,
 * `{"error":"Invalid source domain id"}`, genuinely is permanent.
 *
 * There are two error body shapes. The API reference documents `{code, message}` and the live
 * sandbox returns `{error}`. Both are read, because a client that only understands the documented
 * one reports "unparseable" for every real error it ever sees.
 *
 * A 429 is not an ordinary retry. Circle's documented behaviour is that exceeding forty requests a
 * second blocks *every* request for the next five minutes, so it is reported as its own error kind
 * with that wait attached, and the pass holds off rather than doubling from a second.
 *
 * Iris status versus verified CCTP completion (provider status is NOT final delivery evidence):
 *
 * | Iris/lookup observation | `look()` / `reportFor()` result | Backend meaning | Final evidence requirement |
 * | --- | --- | --- | --- |
 * | No message (HTTP 404, or 200 with no `messages`/`data`/`message`) | `{ kind: "missing" }` | Provider has no discoverable record for the source tx yet; normal early-life/transient indexing state. | No rail attestation and no destination payout proof. Keep polling/indexing; do not mark delivered. |
 * | Pending attestation (`status` pending/`pending_confirmations`, unknown, or attestation `"PENDING"`/absent) | `{ kind: "found", report.status: "pending" }` (`railStatus` carries sanitized provider status) | Circle sees the message but attestation is not usable/complete. | Not final. Backend may record pending rail state only; destination payout remains unproven until confirmed inbound delivery evidence exists. |
 * | Completed attestation (`status` complete/completed/attested/signed/fast_*) | `{ kind: "found", report.status: "attested" }` with message/attestation fields when present and valid | Circle reports an attested message/signature is available. | Not final payout proof. Attestation is provider-side rail evidence used for CCTP progression/verification, but backend delivery is finalized only from confirmed inbound destination evidence (indexed inbound delivery / destination tx + provenance), never from Iris status alone. |
 * | Finalized destination payout (USDC minted/received on destination) | Not representable by Iris (`reportFor` never returns `delivered`) | Provider status cannot prove destination execution/payout. | Backend final evidence requires confirmed destination-side delivery observation (`inbound_delivery` / transfer destination provenance marked delivered with confirmed tx/block/log evidence). Only that evidence makes the transfer delivered/settled in API state. |
 *
 * Notes:
 * - `failed`/`expired` provider states are mapped for rail diagnostics, but they are still provider
 *   observations; they do not create destination payout proof.
 * - A message selected after expired-candidate filtering can still be surfaced as pending when only
 *   expired candidates exist, so callers do not treat expiry metadata as a completed payout.
 *
 * Outcome latency is measured in `./outcome-latency.ts`, not here. Source-final-to-attestation is
 * Circle's interval and attestation-to-destination-verification is ours; they are summarized from
 * stored timestamps as two independent, identifier-free metrics. Iris status alone is never used
 * as either endpoint of a completed-outcome measurement.
 */
import { CHAINS, IRIS_API, isChainKey, type NetworkMode } from "@hyperion/protocol";
import { keccak256, type Hex } from "viem";

import type {
  PendingTransfer,
  RailClient,
  RailLookup,
  RailReport,
  AttestationStatus,
  CctpMessageVersionReference,
} from "../types.js";
import { RailError } from "../types.js";
import { sanitizeRailDiagnostic } from "../diagnostics.js";
import { cctpMessageIdentity } from "./events.js";

/** Circle's own status values. */
const PENDING = "pending_confirmations";
const COMPLETE = "complete";

const ATTESTED_STATUSES = new Set([
  "complete",
  "completed",
  "attested",
  "signed",
  "fast_complete",
  "fast_attested",
]);

const FAILED_STATUSES = new Set(["failed", "canceled", "cancelled"]);
const EXPIRED_STATUSES = new Set(["expired"]);

/** What Circle asks for after a 429, which it does not put in a header. */
const RATE_LIMIT_COOLDOWN_MS = 5 * 60_000;

/** Keep an untrusted provider response from consuming unbounded worker memory. */
export const MAX_IRIS_RESPONSE_BYTES = 2 * 1024 * 1024;
/** CCTP messages are fixed-format and small; this leaves room for future v2 fields. */
export const MAX_IRIS_MESSAGE_BYTES = 64 * 1024;
/** Attestations are signatures, not arbitrary provider documents. */
export const MAX_IRIS_ATTESTATION_BYTES = 128 * 1024;
/** Bound per-transaction parsing and full-identity verification work, including malformed entries. */
export const MAX_IRIS_MESSAGE_CANDIDATES = 256;
const MAX_IRIS_ERROR_BYTES = 16 * 1024;

export class IrisResourceLimitError extends RailError {
  readonly category = "provider_resource_limit";
  constructor(detail: string) {
    super("cctp", "permanent", `resource limit exceeded: ${detail}`);
  }
}

export interface FastAttestationMetadata {
  readonly signature?: unknown;
  readonly attestation?: unknown;
  readonly timestamp?: unknown;
  readonly attestationTimestamp?: unknown;
  readonly expirationBlock?: unknown;
  readonly status?: unknown;
}

export interface IrisMessage {
  readonly forwardTxHash?: unknown;
  readonly message?: unknown;
  readonly messageBytes?: unknown;
  readonly rawMessage?: unknown;
  readonly eventNonce?: unknown;
  readonly messageId?: unknown;
  readonly id?: unknown;
  readonly attestation?: unknown;
  readonly signature?: unknown;
  readonly attestationSignature?: unknown;
  readonly attestationTimestamp?: unknown;
  readonly attestedAt?: unknown;
  readonly timestamp?: unknown;
  readonly createdAt?: unknown;
  readonly status?: unknown;
  readonly delayReason?: unknown;
  readonly fastAttestation?: FastAttestationMetadata | null;
  readonly isFastTransfer?: unknown;
  readonly fastTransfer?: unknown;
  readonly attestationType?: unknown;
  // Both levels nullable, because the reference says `decodedMessage` is null when decoding
  // fails and `decodedMessageBody` is itself nullable inside it.
  readonly decodedMessage?: {
    readonly decodedMessageBody?: { readonly expirationBlock?: unknown } | null;
  } | null;
}

export function isIrisMessage(value: unknown): value is IrisMessage {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const msg = value as Record<string, unknown>;

  const recognizedKeys = [
    "forwardTxHash",
    "status",
    "message",
    "messageBytes",
    "rawMessage",
    "eventNonce",
    "messageId",
    "id",
    "attestation",
    "signature",
    "attestationSignature",
    "attestationTimestamp",
    "attestedAt",
    "timestamp",
    "createdAt",
    "delayReason",
    "fastAttestation",
    "isFastTransfer",
    "fastTransfer",
    "attestationType",
    "decodedMessage",
  ];
  if (!recognizedKeys.some((k) => k in msg)) return false;

  if ("status" in msg && msg.status !== null && typeof msg.status !== "string") return false;
  if ("message" in msg && msg.message !== null && typeof msg.message !== "string") return false;
  if ("messageBytes" in msg && msg.messageBytes !== null && typeof msg.messageBytes !== "string") {
    return false;
  }
  if ("rawMessage" in msg && msg.rawMessage !== null && typeof msg.rawMessage !== "string") {
    return false;
  }
  if ("attestation" in msg && msg.attestation !== null && typeof msg.attestation !== "string") {
    return false;
  }
  if ("signature" in msg && msg.signature !== null && typeof msg.signature !== "string") {
    return false;
  }
  if (
    "attestationSignature" in msg &&
    msg.attestationSignature !== null &&
    typeof msg.attestationSignature !== "string"
  ) {
    return false;
  }
  if (
    "eventNonce" in msg &&
    msg.eventNonce !== null &&
    typeof msg.eventNonce !== "string" &&
    typeof msg.eventNonce !== "number"
  ) {
    return false;
  }
  if (
    "fastAttestation" in msg &&
    msg.fastAttestation !== null &&
    (typeof msg.fastAttestation !== "object" || Array.isArray(msg.fastAttestation))
  ) {
    return false;
  }
  if (
    "decodedMessage" in msg &&
    msg.decodedMessage !== null &&
    (typeof msg.decodedMessage !== "object" || Array.isArray(msg.decodedMessage))
  ) {
    return false;
  }
  return true;
}

export interface IrisEnvelope {
  readonly messages?: readonly unknown[];
  readonly data?: readonly unknown[];
  readonly message?: unknown;
  readonly pagination?: unknown;
  readonly sourceTxHash?: unknown;
}

export type IrisResponsePayload = readonly unknown[] | IrisEnvelope;

export function isIrisResponsePayload(value: unknown): value is IrisResponsePayload {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return true;
  const obj = value as Record<string, unknown>;
  const hasMessages = "messages" in obj;
  const hasData = "data" in obj;
  const hasMessage = "message" in obj;
  if (!hasMessages && !hasData && !hasMessage) {
    return false;
  }
  if (hasMessages && !Array.isArray(obj.messages)) return false;
  if (hasData && !Array.isArray(obj.data)) return false;
  if (
    hasMessage &&
    obj.message !== null &&
    (typeof obj.message !== "object" || Array.isArray(obj.message))
  ) {
    return false;
  }
  if (
    "pagination" in obj &&
    (typeof obj.pagination !== "object" || obj.pagination === null || Array.isArray(obj.pagination))
  ) {
    return false;
  }
  return true;
}

export function isIrisEnvelope(value: IrisResponsePayload): value is IrisEnvelope {
  return !Array.isArray(value);
}

export interface IrisOptions {
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  /** Injected so the unit suite can answer without a network. */
  readonly fetch?: typeof globalThis.fetch;
  /** Injected clock for deterministic Retry-After scheduling. */
  readonly now?: () => number;
  readonly page?: number;
  readonly pageSize?: number;
  readonly providerId?: string;
}

export class IrisClient implements RailClient {
  readonly rail = "cctp";
  private readonly baseUrl: string;
  private readonly request: typeof globalThis.fetch;
  private readonly now: () => number;

  constructor(
    network: NetworkMode,
    private readonly options: IrisOptions = {},
  ) {
    // From the shared registry rather than a constant here. There is one description of where
    // Circle lives and the backend is not allowed its own opinion about it.
    this.baseUrl = (options.baseUrl ?? IRIS_API[network]).replace(/\/+$/, "");
    this.request = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
  }

  get providerId(): string | undefined {
    return this.options.providerId;
  }

  async look(transfer: PendingTransfer, signal?: AbortSignal): Promise<RailLookup> {
    const domain = domainFor(transfer.originChain);
    let url = `${this.baseUrl}/v2/messages/${String(domain)}?transactionHash=${transfer.originTx}`;
    if (this.options.page !== undefined) {
      url += `&page=${encodeURIComponent(String(this.options.page))}`;
    }
    if (this.options.pageSize !== undefined) {
      url += `&pageSize=${encodeURIComponent(String(this.options.pageSize))}`;
    }

    const response = await this.send(url, signal);

    if (response.status === 404) return { kind: "missing" };
    if (response.status === 429) {
      const retryAfter = response.headers.get("retry-after");
      let retryAfterMs = RATE_LIMIT_COOLDOWN_MS;
      if (retryAfter !== null) {
        const seconds = Number(retryAfter);
        if (Number.isFinite(seconds) && seconds >= 0) {
          retryAfterMs = Math.max(0, seconds * 1000);
        } else {
          const dateMs = Date.parse(retryAfter);
          if (Number.isFinite(dateMs)) retryAfterMs = Math.max(0, dateMs - this.now());
        }
      }
      throw new RailError(
        this.rail,
        "rateLimited",
        "rate limited, and Circle blocks every request for five minutes after one",
        retryAfterMs,
      );
    }
    if (!response.ok) {
      const detail = await describeError(response);
      // 5xx is worth another go. Any other 4xx was a bad request and will be bad the same way.
      const kind = response.status >= 500 ? "transient" : "permanent";
      throw new RailError(this.rail, kind, `http ${String(response.status)}: ${detail}`);
    }

    let body: unknown;
    try {
      body = await readJson(response, MAX_IRIS_RESPONSE_BYTES);
    } catch (cause) {
      if (cause instanceof RailError) throw cause;
      throw new RailError(this.rail, "transient", `response was not json: ${describe(cause)}`);
    }

    if (!isIrisResponsePayload(body)) {
      throw new RailError(this.rail, "transient", "invalid iris response payload format");
    }

    let rawList: readonly unknown[] = [];
    if (Array.isArray(body)) {
      rawList = body;
    } else if (isIrisEnvelope(body)) {
      if (Array.isArray(body.data) && body.data.length > 0) {
        rawList = body.data;
      } else if (Array.isArray(body.messages) && body.messages.length > 0) {
        rawList = body.messages;
      } else if (Array.isArray(body.data)) {
        rawList = body.data;
      } else if (Array.isArray(body.messages)) {
        rawList = body.messages;
      } else if (body.message !== undefined && body.message !== null) {
        rawList = [body.message];
      }
    }

    if (rawList.length > MAX_IRIS_MESSAGE_CANDIDATES) {
      throw new IrisResourceLimitError(`message candidates exceed ${MAX_IRIS_MESSAGE_CANDIDATES}`);
    }
    const messages = rawList.filter(isIrisMessage);
    if (rawList.length > 0 && messages.length === 0) {
      throw new RailError(this.rail, "transient", "invalid iris message in response payload");
    }
    const message = messages[0];
    // A 200 with no messages is the same situation as a 404 and both happen. Reporting it as a
    // failure would be reporting the normal case.
    if (message === undefined) return { kind: "missing" };

    for (const [index, candidate] of messages.entries()) {
      const limit = messageLimitViolation(candidate);
      if (limit !== null) {
        throw new IrisResourceLimitError(`${limit} (candidate ${String(index + 1)})`);
      }
    }

    const reports = messages.map(reportFor);
    const activeReports = reports.filter((candidate) => candidate.status !== "expired");
    const eligible = activeReports.length > 0 ? activeReports : reports;
    const selectedReport = eligible.reduce((best, candidate) =>
      compareReports(candidate, best) > 0 ? candidate : best,
    );
    const report =
      activeReports.length === 0
        ? { ...selectedReport, status: "pending" as const }
        : selectedReport;
    return {
      kind: "found",
      report: reports.length === 1 ? report : { ...report, candidates: reports },
    };
  }

  private async send(url: string, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 15_000);
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    try {
      return await this.request(url, {
        headers: { accept: "application/json" },
        signal: combined,
      });
    } catch (cause) {
      const aborted = signal?.aborted === true;
      const timedOut = !aborted && (timeout.aborted || isTimeoutError(cause));
      throw new RailError(
        this.rail,
        aborted ? "permanent" : "transient",
        aborted ? "cancelled" : timedOut ? "upstream timeout" : describe(cause),
      );
    }
  }
}

/**
 * Map one Iris message onto our vocabulary.
 *
 * Circle has two statuses and we have five, so three of ours cannot come from `status` and do not
 * pretend to. `delivered` comes from our own inbound index and never from here. `failed` has no
 * Iris equivalent at all. `expired` is read from the burn's own `expirationBlock`, which is the
 * only thing Circle offers that means a transfer will not complete as it stands.
 */
export function reportFor(message: IrisMessage): RailReport {
  const rawStatus =
    typeof message.status === "string"
      ? message.status
      : typeof message.fastAttestation?.status === "string"
        ? message.fastAttestation.status
        : "";
  const statusLower = rawStatus.toLowerCase();
  const delay = safeRailPart(message.delayReason);
  const nonce =
    typeof message.eventNonce === "string"
      ? safeReference(message.eventNonce)
      : typeof message.eventNonce === "number" && Number.isSafeInteger(message.eventNonce)
        ? String(message.eventNonce)
        : typeof message.messageId === "string"
          ? safeReference(message.messageId)
          : typeof message.id === "string"
            ? safeReference(message.id)
            : null;

  let mapped: AttestationStatus;
  if (ATTESTED_STATUSES.has(statusLower)) {
    mapped = "attested";
  } else if (FAILED_STATUSES.has(statusLower)) {
    mapped = "failed";
  } else if (EXPIRED_STATUSES.has(statusLower)) {
    mapped = "expired";
  } else {
    mapped = "pending";
  }

  const attested = mapped === "attested";

  const rawMessage =
    typeof message.message === "string"
      ? message.message
      : typeof message.messageBytes === "string"
        ? message.messageBytes
        : typeof message.rawMessage === "string"
          ? message.rawMessage
          : null;
  const candidateBytes = rawMessage !== null && rawMessage.length <= 8192 ? rawMessage : null;
  // Bind the provider record to the exact message it carries. A provider nonce that contradicts
  // the message's own full nonce means the record cannot be trusted to describe that message, so
  // the message is withheld rather than attributed to a reference it does not belong to.
  const identity = candidateBytes === null ? null : cctpMessageIdentity(candidateBytes);
  const eventNonce =
    typeof message.eventNonce === "string"
      ? safeReference(message.eventNonce)
      : typeof message.eventNonce === "number" && Number.isSafeInteger(message.eventNonce)
        ? String(message.eventNonce)
        : null;
  const consistent = identity === null || providerNonceMatches(eventNonce, identity.nonce);
  const messageBytes = consistent ? candidateBytes : null;
  const reference = identity !== null ? (consistent ? identity.nonce : null) : nonce;

  let attestationSignature: string | null = null;
  if (
    typeof message.attestation === "string" &&
    message.attestation.length > 0 &&
    message.attestation !== "PENDING" &&
    message.attestation.length <= 8192
  ) {
    attestationSignature = message.attestation;
  } else if (typeof message.signature === "string" && message.signature.length <= 8192) {
    attestationSignature = message.signature;
  } else if (
    typeof message.attestationSignature === "string" &&
    message.attestationSignature.length <= 8192
  ) {
    attestationSignature = message.attestationSignature;
  } else if (typeof message.fastAttestation === "object" && message.fastAttestation !== null) {
    const fast = message.fastAttestation;
    if (typeof fast.signature === "string" && fast.signature.length <= 8192) {
      attestationSignature = fast.signature;
    } else if (
      typeof fast.attestation === "string" &&
      fast.attestation !== "PENDING" &&
      fast.attestation.length <= 8192
    ) {
      attestationSignature = fast.attestation;
    }
  }

  let attestationTimestamp: Date | null = null;
  const rawTimestamp =
    message.attestationTimestamp ??
    message.attestedAt ??
    message.timestamp ??
    message.createdAt ??
    (typeof message.fastAttestation === "object" && message.fastAttestation !== null
      ? (message.fastAttestation.timestamp ?? message.fastAttestation.attestationTimestamp)
      : undefined);

  if (rawTimestamp instanceof Date) {
    attestationTimestamp = rawTimestamp;
  } else if (typeof rawTimestamp === "number") {
    attestationTimestamp = new Date(rawTimestamp < 1e11 ? rawTimestamp * 1000 : rawTimestamp);
  } else if (typeof rawTimestamp === "string") {
    const parsed = new Date(rawTimestamp);
    if (!Number.isNaN(parsed.getTime())) {
      attestationTimestamp = parsed;
    }
  }

  const isFast =
    message.isFastTransfer === true ||
    message.fastTransfer === true ||
    message.attestationType === "fast" ||
    statusLower.includes("fast") ||
    Boolean(message.fastAttestation);

  const forwardTxHash =
    typeof message.forwardTxHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(message.forwardTxHash)
      ? (message.forwardTxHash as `0x${string}`)
      : null;
  const observedAt = new Date();
  const expirationBlock = expirationBlockOf(message);
  const cctpMessageVersion: CctpMessageVersionReference | undefined =
    identity === null
      ? undefined
      : {
          messageNonce: identity.nonce,
          messageDigest: identity.digest,
          forwardTxHash,
          providerStatus: mapped,
          attestationDigest:
            attestationSignature !== null && /^0x(?:[0-9a-fA-F]{2})+$/.test(attestationSignature)
              ? keccak256(attestationSignature as Hex)
              : null,
          attestationType: attestationSignature === null ? null : isFast ? "fast" : "standard",
          attestationTimestamp,
          expirationBlock,
          observedAt,
        };

  const safeStatus = safeRailPart(rawStatus) ?? "unknown";
  let railStatus = delay === null ? safeStatus : `${safeStatus}/${delay}`;
  railStatus = appendExpiry(railStatus, message);

  return {
    ...(forwardTxHash === null ? {} : { forwardTxHash }),
    status: mapped,
    railStatus,
    reference,
    attestedAt: attested ? (attestationTimestamp ?? new Date()) : null,
    message: messageBytes,
    messageBytes,
    messageNonce: consistent ? (identity?.nonce ?? null) : null,
    messageDigest: consistent ? (identity?.digest ?? null) : null,
    attestation: attestationSignature,
    attestationSignature,
    attestationTimestamp,
    fastTransfer: isFast,
    ...(cctpMessageVersion === undefined ? {} : { cctpMessageVersion }),
  };
}

/**
 * Whether Circle's displayed reference agrees with the message's full nonce.
 *
 * Iris may show the full word or only the bottom eight bytes in decimal. The shortened form is
 * accepted as agreement but never used as an identity, because many full nonces share it.
 */
function providerNonceMatches(reference: string | null, fullNonce: string): boolean {
  if (reference === null) return true;
  if (/^0x[0-9a-fA-F]{64}$/.test(reference)) return reference.toLowerCase() === fullNonce;
  if (/^\d{1,78}$/.test(reference)) {
    const displayed = BigInt(`0x${fullNonce.slice(-16)}`);
    return BigInt(reference) === displayed;
  }
  return false;
}

function safeRailPart(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.length > 64 ||
    !/^[A-Za-z0-9_. -]+$/.test(value) ||
    /\b(?:api[_-]?key|token|secret|password|authorization|credential)\b/i.test(value)
  )
    return null;
  return value;
}

function safeReference(value: string): string | null {
  return value.length <= 256 &&
    /^(?:0x[0-9a-fA-F]{64}|\d{1,78}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/.test(
      value,
    )
    ? value
    : null;
}

/**
 * Show a fast transfer's expiry block without claiming to have judged it.
 *
 * `expired` is one of our five states and this client cannot decide it. `expirationBlock` is a
 * block number on the source chain, and comparing it against anything needs that chain's current
 * height, which this client has no connection to and should not open one for. Guessing would be
 * worse than not knowing in a specific way: a transfer wrongly marked expired is terminal, so it
 * stops being polled and stops being chased.
 *
 * So the number goes into the rail's own status string, where an operator can see it, and the
 * comparison waits for whoever has both numbers. The EVM watcher already tracks the height per
 * chain, so the natural home is the pass once it is given that.
 */
function appendExpiry(railStatus: string, message: IrisMessage): string {
  const expirationBlock = expirationBlockOf(message);
  return expirationBlock !== null && !railStatus.includes("expires@")
    ? `${railStatus} expires@${expirationBlock}`
    : railStatus;
}

function expirationBlockOf(message: IrisMessage): string | null {
  const raw =
    message.decodedMessage?.decodedMessageBody?.expirationBlock ??
    (typeof message.fastAttestation === "object" && message.fastAttestation !== null
      ? message.fastAttestation.expirationBlock
      : undefined);
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  try {
    if (typeof raw === "number" && !Number.isSafeInteger(raw)) return null;
    if (typeof raw === "string" && (raw.length > 78 || !/^\d+$/.test(raw))) return null;
    const block = BigInt(raw);
    return block > 0n ? block.toString() : null;
  } catch {
    return null;
  }
}

/** Updated and expanded CCTP domain mappings across ecosystems. */
export const CCTP_DOMAINS: Readonly<Record<string, number>> = {
  ethereum: 0,
  sepolia: 0,
  avalanche: 1,
  "avalanche-fuji": 1,
  fuji: 1,
  optimism: 2,
  "optimism-sepolia": 2,
  arbitrum: 3,
  "arbitrum-sepolia": 3,
  noble: 4,
  solana: 5,
  "solana-devnet": 5,
  base: 6,
  "base-sepolia": 6,
  polygon: 7,
  "polygon-amoy": 7,
  sui: 8,
  "sui-testnet": 8,
  aptos: 9,
  "aptos-testnet": 9,
  arc: 26,
  "arc-testnet": 26,
  stellar: 27,
  "stellar-testnet": 27,
};

/**
 * Which CCTP domain a chain is, read straight off the shared registry or updated domain mapping.
 *
 * Permanent rather than transient when there is none: a chain with no CCTP domain cannot have
 * burned through CCTP, so the transfer was filed under the wrong rail and retrying the lookup
 * will keep being wrong in the same way.
 */
export function domainFor(chainKey: string): number {
  const normalized = chainKey.toLowerCase();
  if (normalized in CCTP_DOMAINS) {
    const domain = CCTP_DOMAINS[normalized];
    if (domain !== undefined) return domain;
  }
  // Guarded rather than cast. The chain key arrives from a database column, so asserting it is a
  // registry key would turn a renamed chain into an undefined read three lines later.
  const domain = isChainKey(chainKey) ? CHAINS[chainKey].cctpDomain : null;
  if (domain === null) {
    throw new RailError(
      "cctp",
      "permanent",
      `${chainKey} has no CCTP domain in the chain registry, so it cannot have burned through CCTP`,
    );
  }
  return domain;
}

async function describeError(response: Response): Promise<string> {
  try {
    const body = (await readJson(response, MAX_IRIS_ERROR_BYTES)) as {
      error?: unknown;
      message?: unknown;
    };
    // Two shapes, both real: the reference documents `{code, message}` and the sandbox returns
    // `{error}`. Redact any sensitive details or credentials from provider responses.
    if (typeof body.error === "string")
      return sanitizeRailDiagnostic(body.error) ?? "no reason given";
    if (typeof body.message === "string")
      return sanitizeRailDiagnostic(body.message) ?? "no reason given";
    return "no reason given";
  } catch (error) {
    if (error instanceof IrisResourceLimitError) throw error;
    return "no reason given";
  }
}

async function readJson(response: Response, maxBytes: number): Promise<unknown> {
  if (response.body === null) {
    throw new SyntaxError("empty provider body");
  }

  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    await response.body.cancel().catch(() => undefined);
    throw new IrisResourceLimitError(`response exceeds ${maxBytes} bytes`);
  }

  const reader: ReadableStreamDefaultReader<unknown> = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array))
        throw new RailError("cctp", "transient", "invalid provider byte stream");
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new IrisResourceLimitError(`response exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

function messageLimitViolation(message: IrisMessage): string | null {
  const messageFields = [message.message, message.messageBytes, message.rawMessage];
  if (
    messageFields.some(
      (value) => typeof value === "string" && value.length > MAX_IRIS_MESSAGE_BYTES,
    )
  ) {
    return `message exceeds ${MAX_IRIS_MESSAGE_BYTES} characters`;
  }
  const attestationFields = [
    message.attestation,
    message.signature,
    message.attestationSignature,
    message.fastAttestation?.attestation,
    message.fastAttestation?.signature,
  ];
  if (
    attestationFields.some(
      (value) => typeof value === "string" && value.length > MAX_IRIS_ATTESTATION_BYTES,
    )
  ) {
    return `attestation exceeds ${MAX_IRIS_ATTESTATION_BYTES} characters`;
  }
  return null;
}

/**
 * Order candidate reports independent of the provider's response order.
 *
 * The newest observation wins so a replacement attestation outranks the older one whichever way
 * Circle lists them. When timestamps are missing or equal, a stable content key breaks the tie so
 * equivalent responses always select the same candidate.
 */
function compareReports(a: RailReport, b: RailReport): number {
  const aTime = a.attestationTimestamp?.getTime();
  const bTime = b.attestationTimestamp?.getTime();
  const aHasTime = typeof aTime === "number" && Number.isFinite(aTime);
  const bHasTime = typeof bTime === "number" && Number.isFinite(bTime);
  if (aHasTime !== bHasTime) return aHasTime ? 1 : -1;
  if (aHasTime && bHasTime && aTime !== bTime) return aTime - bTime;
  const aKey = reportTieBreakKey(a);
  const bKey = reportTieBreakKey(b);
  return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
}

function reportTieBreakKey(report: RailReport): string {
  const version = report.cctpMessageVersion;
  return JSON.stringify([
    report.messageDigest ?? "",
    report.messageNonce ?? "",
    report.reference ?? "",
    report.messageBytes ?? "",
    report.attestationSignature ?? "",
    report.railStatus,
    version?.messageDigest ?? "",
    version?.attestationDigest ?? "",
    version?.expirationBlock ?? "",
  ]);
}

function describe(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : String(cause);
  return sanitizeRailDiagnostic(raw) ?? "unknown error";
}

function isTimeoutError(cause: unknown): boolean {
  return cause instanceof Error && cause.name === "TimeoutError";
}

export interface CctpAttestationTimelineObservationInput {
  readonly messageNonce: string;
  readonly messageDigest: string;
  readonly forwardTxHash?: string | null;
  readonly providerStatus: AttestationStatus;
  readonly attestationDigest?: string | null;
  readonly attestationType?: "fast" | "standard" | null;
  readonly attestationTimestamp?: Date | string | null;
  readonly expirationBlock?: string | null;
  readonly observedAt: Date | string;
}

export interface CctpVerifiedEvidenceInput {
  readonly messageNonce: string;
  readonly messageDigest: string;
  readonly verifiedAt?: Date | string | null;
  readonly status?: string | null;
}

export interface CctpAttestationTimelineEntry {
  readonly messageNonce: string;
  readonly messageDigest: string;
  readonly forwardTxHash: `0x${string}` | null;
  readonly providerStatus: AttestationStatus;
  readonly attestationDigest: string | null;
  readonly attestationType: "fast" | "standard" | null;
  readonly attestationTimestamp: string | null;
  readonly expirationBlock: string | null;
  readonly observedAt: string;
}

export interface CctpVerifiedVersionSummary {
  readonly messageNonce: string;
  readonly messageDigest: string;
  readonly attestationDigest: string | null;
  readonly attestationType: "fast" | "standard" | null;
  readonly attestationTimestamp: string | null;
  readonly observedAt: string | null;
  readonly verifiedAt: string | null;
}

export interface CctpAttestationTimelineSummary {
  readonly observationCount: number;
  readonly replacementCount: number;
  readonly hasReplacementHistory: boolean;
  readonly firstDiscovery: CctpAttestationTimelineEntry | null;
  readonly lastObservation: CctpAttestationTimelineEntry | null;
  readonly verifiedVersion: CctpVerifiedVersionSummary | null;
}

function toIsoTimestamp(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeTimelineEntry(
  input: CctpAttestationTimelineObservationInput,
): CctpAttestationTimelineEntry | null {
  const observedAt = toIsoTimestamp(input.observedAt);
  if (observedAt === null) return null;
  const forwardTxHash =
    typeof input.forwardTxHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(input.forwardTxHash)
      ? (input.forwardTxHash as `0x${string}`)
      : null;
  return {
    messageNonce: input.messageNonce,
    messageDigest: input.messageDigest,
    forwardTxHash,
    providerStatus: input.providerStatus,
    attestationDigest: typeof input.attestationDigest === "string" ? input.attestationDigest : null,
    attestationType:
      input.attestationType === "fast" || input.attestationType === "standard"
        ? input.attestationType
        : null,
    attestationTimestamp: toIsoTimestamp(input.attestationTimestamp),
    expirationBlock: typeof input.expirationBlock === "string" ? input.expirationBlock : null,
    observedAt,
  };
}

/**
 * Summarize first discovery, last observation, and canonical verified version for a CCTP transfer
 * without emitting raw attestation signatures or full message payloads.
 */
export function summarizeCctpAttestationTimeline(
  observations: readonly CctpAttestationTimelineObservationInput[],
  verifiedEvidence: CctpVerifiedEvidenceInput | null = null,
): CctpAttestationTimelineSummary {
  const entries = observations
    .map(normalizeTimelineEntry)
    .filter((entry): entry is CctpAttestationTimelineEntry => entry !== null)
    .sort((left, right) => {
      const timeDiff = Date.parse(left.observedAt) - Date.parse(right.observedAt);
      if (timeDiff !== 0) return timeDiff;
      const digestDiff = left.messageDigest.localeCompare(right.messageDigest);
      if (digestDiff !== 0) return digestDiff;
      return (left.attestationDigest ?? "").localeCompare(right.attestationDigest ?? "");
    });

  const distinctMessages = new Set(entries.map((entry) => entry.messageDigest.toLowerCase())).size;
  const replacementCount = Math.max(0, distinctMessages - 1);
  const firstDiscovery = entries[0] ?? null;
  const lastObservation = entries.at(-1) ?? null;

  let verifiedVersion: CctpVerifiedVersionSummary | null = null;
  if (
    verifiedEvidence !== null &&
    (verifiedEvidence.status === undefined ||
      verifiedEvidence.status === null ||
      verifiedEvidence.status === "canonical")
  ) {
    const targetDigest = verifiedEvidence.messageDigest.toLowerCase();
    const matching = entries.filter((entry) => entry.messageDigest.toLowerCase() === targetDigest);
    const matched =
      matching.filter((entry) => entry.attestationDigest !== null).at(-1) ??
      matching.at(-1) ??
      null;
    verifiedVersion = {
      messageNonce: verifiedEvidence.messageNonce,
      messageDigest: verifiedEvidence.messageDigest,
      attestationDigest: matched?.attestationDigest ?? null,
      attestationType: matched?.attestationType ?? null,
      attestationTimestamp: matched?.attestationTimestamp ?? null,
      observedAt: matched?.observedAt ?? null,
      verifiedAt: toIsoTimestamp(verifiedEvidence.verifiedAt),
    };
  }

  return {
    observationCount: entries.length,
    replacementCount,
    hasReplacementHistory: distinctMessages > 1,
    firstDiscovery,
    lastObservation,
    verifiedVersion,
  };
}

export { PENDING as IRIS_PENDING, COMPLETE as IRIS_COMPLETE, RATE_LIMIT_COOLDOWN_MS };
