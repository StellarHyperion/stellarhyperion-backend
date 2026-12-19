import {
  isIrisMessage,
  isIrisResponsePayload,
  MAX_IRIS_MESSAGE_CANDIDATES,
  type IrisResponsePayload,
} from "../../src/rails/cctp/iris.js";

export const MAX_CCTP_FIXTURE_INPUT_BYTES = 2 * 1024 * 1024;
export const MAX_CCTP_FIXTURE_OUTPUT_BYTES = 1024 * 1024;
const MAX_FIXTURE_STRING_LENGTH = 512;
const REDACTED_URL = "[redacted URL]";
const REDACTED_OVERSIZED = "[redacted: oversized]";

const MESSAGE_FIELDS = [
  "forwardTxHash",
  "eventNonce",
  "messageId",
  "id",
  "status",
  "attestationTimestamp",
  "attestedAt",
  "timestamp",
  "createdAt",
  "delayReason",
  "isFastTransfer",
  "fastTransfer",
  "attestationType",
] as const;

const FAST_ATTESTATION_FIELDS = [
  "timestamp",
  "attestationTimestamp",
  "expirationBlock",
  "status",
] as const;

const PAGINATION_FIELDS = ["page", "pageSize", "total"] as const;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function scrubScalar(value: unknown): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  if (value.length > MAX_FIXTURE_STRING_LENGTH) return REDACTED_OVERSIZED;
  return value.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, REDACTED_URL);
}

function copySafeFields(input: JsonRecord, fields: readonly string[]): JsonRecord {
  const output: JsonRecord = {};
  for (const field of fields) {
    if (Object.hasOwn(input, field)) {
      const value = scrubScalar(input[field]);
      if (value !== undefined) output[field] = value;
    }
  }
  return output;
}

function scrubFastAttestation(value: unknown): unknown {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  return copySafeFields(value, FAST_ATTESTATION_FIELDS);
}

function scrubDecodedMessage(value: unknown): unknown {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;

  const output: JsonRecord = {};
  if (Object.hasOwn(value, "decodedMessageBody")) {
    const body = value.decodedMessageBody;
    if (body === null) {
      output.decodedMessageBody = null;
    } else if (isRecord(body)) {
      const expirationBlock = scrubScalar(body.expirationBlock);
      output.decodedMessageBody = expirationBlock === undefined ? {} : { expirationBlock };
    }
  }
  return output;
}

function scrubMessage(value: unknown): JsonRecord | undefined {
  if (!isIrisMessage(value) || !isRecord(value)) return undefined;
  const output = copySafeFields(value, MESSAGE_FIELDS);

  if (Object.hasOwn(value, "fastAttestation")) {
    const fastAttestation = scrubFastAttestation(value.fastAttestation);
    if (fastAttestation !== undefined) output.fastAttestation = fastAttestation;
  }
  if (Object.hasOwn(value, "decodedMessage")) {
    const decodedMessage = scrubDecodedMessage(value.decodedMessage);
    if (decodedMessage !== undefined) output.decodedMessage = decodedMessage;
  }
  return output;
}

function scrubMessages(value: readonly unknown[]): unknown[] {
  if (value.length > MAX_IRIS_MESSAGE_CANDIDATES) {
    throw new RangeError(
      `Iris fixture has more than ${MAX_IRIS_MESSAGE_CANDIDATES} message candidates`,
    );
  }
  return value.flatMap((message) => {
    const scrubbed = scrubMessage(message);
    return scrubbed === undefined ? [] : [scrubbed];
  });
}

function scrubPagination(value: unknown): JsonRecord | undefined {
  if (!isRecord(value)) return undefined;
  return copySafeFields(value, PAGINATION_FIELDS);
}

/**
 * Keep the Iris response envelope and safe diagnostic fields, omitting raw message bytes,
 * attestations, URL-bearing fields, and properties outside the provider shape.
 */
export function scrubIrisFixture(input: unknown): IrisResponsePayload {
  if (!isIrisResponsePayload(input)) {
    throw new TypeError("Input is not a recognized Iris response payload");
  }

  let output: IrisResponsePayload;
  if (Array.isArray(input)) {
    output = scrubMessages(input);
  } else if (isRecord(input)) {
    const envelope: Record<string, unknown> = {};
    if (Array.isArray(input.messages)) envelope.messages = scrubMessages(input.messages);
    if (Array.isArray(input.data)) envelope.data = scrubMessages(input.data);
    if (Object.hasOwn(input, "message")) {
      const message = input.message === null ? null : scrubMessage(input.message);
      if (message === undefined) {
        throw new TypeError("Iris fixture has an invalid singular message");
      }
      envelope.message = message;
    }
    if (Object.hasOwn(input, "pagination")) {
      const pagination = scrubPagination(input.pagination);
      if (pagination !== undefined) envelope.pagination = pagination;
    }
    if (Object.hasOwn(input, "sourceTxHash")) {
      const sourceTxHash = scrubScalar(input.sourceTxHash);
      if (sourceTxHash !== undefined) envelope.sourceTxHash = sourceTxHash;
    }
    output = envelope;
  } else {
    throw new TypeError("Input is not a recognized Iris response payload");
  }

  if (!isIrisResponsePayload(output)) {
    throw new TypeError("Scrubbed data does not preserve the Iris response shape");
  }
  const outputBytes = new TextEncoder().encode(JSON.stringify(output)).byteLength;
  if (outputBytes > MAX_CCTP_FIXTURE_OUTPUT_BYTES) {
    throw new RangeError(`Scrubbed Iris fixture exceeds ${MAX_CCTP_FIXTURE_OUTPUT_BYTES} bytes`);
  }
  return output;
}
