import { describe, expect, it } from "vitest";

import { isIrisResponsePayload } from "../../src/rails/cctp/iris.js";
import { scrubIrisFixture } from "../tooling/cctp-iris-fixture.js";

describe("CCTP Iris fixture scrubber", () => {
  it("preserves supported Iris response shapes while removing raw material and URLs", () => {
    const input = {
      data: [
        {
          status: "complete",
          eventNonce: "42",
          message: `0x${"11".repeat(32)}`,
          messageBytes: `0x${"22".repeat(32)}`,
          rawMessage: `0x${"33".repeat(32)}`,
          attestation: `0x${"44".repeat(32)}`,
          signature: `0x${"55".repeat(32)}`,
          attestationSignature: `0x${"66".repeat(32)}`,
          timestamp: "2026-12-17T00:00:00.000Z",
          fastAttestation: {
            signature: "secret fast signature",
            attestation: "secret fast attestation",
            timestamp: "2026-12-17T00:01:00.000Z",
            status: "complete",
            url: "https://provider.invalid/attestation",
          },
          decodedMessage: {
            decodedMessageBody: {
              expirationBlock: "12345",
              recipient: "not in Iris diagnostic schema",
            },
          },
          providerUrl: "https://user:password@provider.invalid/path?key=secret",
          unrecognized: "drop this",
        },
      ],
      pagination: {
        page: 1,
        pageSize: 10,
        total: 1,
        next: "https://provider.invalid/next?page=2",
      },
    };

    const result = scrubIrisFixture(input);
    const serialized = JSON.stringify(result);

    expect(isIrisResponsePayload(result)).toBe(true);
    expect(result).toEqual({
      data: [
        {
          status: "complete",
          eventNonce: "42",
          timestamp: "2026-12-17T00:00:00.000Z",
          fastAttestation: {
            timestamp: "2026-12-17T00:01:00.000Z",
            status: "complete",
          },
          decodedMessage: {
            decodedMessageBody: { expirationBlock: "12345" },
          },
        },
      ],
      pagination: { page: 1, pageSize: 10, total: 1 },
    });
    expect(serialized).not.toContain("0x");
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("https://");
  });

  it("redacts URL text deterministically and keeps the sanitized envelope valid", () => {
    const payload = {
      messages: [
        {
          status: "pending_confirmations",
          delayReason: "provider detail at https://provider.invalid/path?token=secret",
        },
      ],
      sourceTxHash: "https://provider.invalid/source",
    };

    const first = scrubIrisFixture(payload);
    const second = scrubIrisFixture(payload);

    expect(first).toEqual(second);
    expect(first).toEqual({
      messages: [
        {
          status: "pending_confirmations",
          delayReason: `provider detail at ${"[redacted URL]"}`,
        },
      ],
      sourceTxHash: "[redacted URL]",
    });
    expect(isIrisResponsePayload(first)).toBe(true);
  });

  it("rejects malformed envelopes and excessive candidate counts", () => {
    expect(() => scrubIrisFixture({ messages: "not an array" })).toThrow(
      "recognized Iris response payload",
    );
    expect(() =>
      scrubIrisFixture({
        messages: Array.from({ length: 257 }, () => ({ status: "complete" })),
      }),
    ).toThrow("message candidates");
  });
});
