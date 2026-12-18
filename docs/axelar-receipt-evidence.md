# Axelar receipt evidence: operator examples

Axelar GMP status is candidate discovery, not proof that a recipient was paid. For a direct
Stellar-to-EVM ITS transfer, the backend records delivery only when a successful, sufficiently
confirmed destination receipt is canonical and contains both:

1. One `InterchainTransferReceived` event from the configured ITS, matching the expected command
   ID, token ID, source chain and address, recipient, and amount.
2. One ERC-20 `Transfer` from the token manager registered for that token ID to the expected
   recipient, for the exact expected amount.

The registered token and token-manager mapping are read at the receipt block. The examples below
are sanitized fixtures: transaction hashes, addresses, identifiers, and block values are masked.
They illustrate how to interpret the evidence without making live RPC calls; they are not
replayable chain data.

## 1. Unrelated token transfers

An EVM receipt can contain ordinary token transfers that are not the ITS payout. For example, a
`Transfer` can have the right recipient or amount but come from another token contract or another
sender. A transfer with no matching ITS event is also insufficient.

```json
{
  "receipt": {
    "status": "success",
    "transactionHash": "<unrelated-tx>",
    "blockNumber": "<block>",
    "blockHash": "<block-hash>",
    "logs": [
      {
        "event": "Transfer",
        "address": "<unrelated-token>",
        "from": "<unrelated-sender>",
        "to": "<expected-recipient>",
        "value": "<any-value>"
      }
    ]
  },
  "interpretation": {
    "matchingItsReceipt": false,
    "matchingTokenManagerPayment": false,
    "delivery": false
  }
}
```

The public evidence endpoint therefore reports `evidenceStatus: "unavailable"` until a complete
proof is stored. A successful transaction by itself does not change that result.

## 2. Real qualifying payment (sanitized)

The live testnet acceptance record describes a real Stellar-origin transfer delivered on Sepolia.
The identifiers and values below are redacted; the event relationships and evidence fields show
what makes that payment qualify.

```json
{
  "evidenceStatus": "canonical",
  "providerExecutionSufficient": false,
  "command": {
    "id": "<command-id>",
    "executionTransaction": "<destination-tx>"
  },
  "destinationReceipt": {
    "transactionHash": "<destination-tx>",
    "status": "success",
    "blockNumber": "<receipt-block>",
    "blockHash": "<canonical-block-hash>",
    "canonical": true,
    "lastRevalidatedAt": null
  },
  "tokenManagerMapping": {
    "destinationChain": "sepolia",
    "interchainTokenService": "<configured-its>",
    "tokenId": "<token-id>",
    "registeredToken": "<registered-token>",
    "tokenManager": "<token-manager>",
    "proofBlockNumber": "<receipt-block>",
    "proofBlockHash": "<canonical-block-hash>",
    "verified": true
  },
  "tokenPayment": {
    "token": "<registered-token>",
    "recipient": "<expected-recipient>",
    "amount": "<expected-base-unit-amount>",
    "transactionHash": "<destination-tx>",
    "logIndex": 3,
    "exactMatch": true
  },
  "verificationChecklist": {
    "providerExecutedStatus": { "passed": false, "sufficient": false },
    "commandIdentityMatched": { "passed": true },
    "successfulDestinationReceipt": { "passed": true },
    "receiptCanonical": { "passed": true, "historicalProofAvailable": true },
    "tokenManagerScopedToProofBlock": { "passed": true },
    "exactErc20PaymentMatched": { "passed": true }
  }
}
```

The corresponding decoded receipt logs have this matching shape:

```json
[
  {
    "event": "InterchainTransferReceived",
    "address": "<configured-its>",
    "commandId": "<command-id>",
    "tokenId": "<token-id>",
    "sourceChain": "<expected-source-chain>",
    "sourceAddress": "<expected-source-address>",
    "destinationAddress": "<expected-recipient>",
    "amount": "<expected-base-unit-amount>"
  },
  {
    "event": "Transfer",
    "address": "<registered-token>",
    "from": "<token-manager>",
    "to": "<expected-recipient>",
    "value": "<expected-base-unit-amount>",
    "logIndex": 3
  }
]
```

In the receipt logs, the ITS event must match the source transfer's command ID, token ID, source
chain/address, destination recipient, and amount. The ERC-20 `Transfer` must be emitted by the
registered token, have `from` equal to the block-scoped token manager, and have `to` and `value`
equal to the expected recipient and amount. Both events belong to the same successful canonical
receipt. The stored proof also ties the token-manager mapping to that same block hash.

## 3. Provider-only candidate

An Axelar GMP row can report an execution transaction and command ID even when no local destination
proof has been verified. This sanitized provider response is a candidate:

```json
{
  "call": { "transactionHash": "<source-tx>" },
  "status": "executed",
  "simplified_status": "received",
  "command_id": "<command-id>",
  "executed": {
    "transactionHash": "<candidate-destination-tx>",
    "block_timestamp": "<provider-timestamp>"
  }
}
```

It does not establish that the transaction succeeded, is canonical, contains the matching ITS
event, or paid the recipient. Until those checks are independently satisfied, the evidence
endpoint remains `evidenceStatus: "unavailable"` with `providerExecutionSufficient: false` and
null receipt, mapping, and payment fields. A rail attestation such as `attested` is not a recorded
delivery; only the verified inbound delivery is.

The verifier stores bounded diagnostics separately for a missing candidate status, malformed
candidate output, and destination receipt/read failures. These outcomes remain retryable and do
not turn provider discovery or RPC availability into a delivery decision.

## Fields to compare

| Evidence                                                           | Qualifying value                                             | Why it matters                                                   |
| ------------------------------------------------------------------ | ------------------------------------------------------------ | ---------------------------------------------------------------- |
| `command.id`                                                       | Matches the source transfer's expected Axelar command ID     | Binds the candidate to the expected message                      |
| `destinationReceipt.status`                                        | `success`                                                    | A reverted receipt cannot pay out                                |
| `destinationReceipt.canonical`                                     | `true`                                                       | The receipt block hash must still be canonical                   |
| `tokenManagerMapping.proofBlockNumber` / `proofBlockHash`          | Same as the destination receipt                              | Prevents using a mapping from a different chain state            |
| `tokenManagerMapping.tokenId` / `registeredToken` / `tokenManager` | Match the configured ITS mapping                             | Identifies the token representation and authorized payout sender |
| `tokenPayment.token` / `recipient` / `amount`                      | Registered token, expected recipient, exact base-unit amount | Proves the actual payment rather than a similar transfer         |
| `tokenPayment.transactionHash`                                     | Same as the verified destination receipt                     | Ties the payment log to the receipt being checked                |
| `tokenPayment.logIndex`                                            | Index of the matching ERC-20 `Transfer` log                  | Identifies the exact payment log                                 |

Use `GET /v1/transfers/:id/evidence` for the indexed interpretation. It reads stored evidence and
does not query live RPC. The verifier and event matcher are implemented in
[`src/rails/axelar/delivery.ts`](../src/rails/axelar/delivery.ts) and
[`src/rails/axelar/events.ts`](../src/rails/axelar/events.ts); the response shape is defined in
[`src/http/routes/axelar-evidence.ts`](../src/http/routes/axelar-evidence.ts).

For an operator-friendly export, use `GET /v1/transfers/:id/support-snapshot`. This compact JSON
includes the source transaction, Axelar command, destination transaction and block hash anchors,
proof-backed route facts when the latest proof is canonical, and one normalized outcome:
`verified`, `not_verified`, `unavailable`, or `not_applicable`. Noncanonical evidence is reported
as `not_verified`; raw provider responses, quarantine payloads, and internal diagnostics are not
included.

```json
{
  "transferId": "123",
  "anchors": {
    "sourceTransactionHash": "<source-tx>",
    "axelarCommandId": "<command-id>",
    "destinationTransactionHash": "<destination-tx>",
    "destinationBlockHash": "<block-hash>"
  },
  "verifiedRouteFacts": {
    "route": "axelar_its",
    "sourceChain": "stellar-testnet",
    "sourceRouter": "<source-router>",
    "sourceNonce": "42",
    "sourceSender": "<sender>",
    "sourceToken": "<source-token>",
    "destinationChain": "sepolia",
    "recipient": "<recipient>",
    "amount": "100",
    "interchainTokenService": "<configured-its>",
    "tokenId": "<token-id>",
    "destinationToken": "<registered-token>",
    "tokenManager": "<token-manager>"
  },
  "evidenceOutcome": "verified"
}
```

`verifiedRouteFacts` is `null` unless the latest stored Axelar proof is canonical. A non-Axelar
transfer returns `not_applicable`; an Axelar transfer with no stored proof returns `unavailable`.

## 4. Interpreting Axelar recovery without gas top-ups

When an Axelar ITS transfer stalls or reports a recoverable provider gas error (for example
`is_insufficient_fee` or `insufficient_fee` in `rail_status`), the backend treats it as an
unverified, retryable transfer. It does **not** top up gas or execute the destination transaction
on the operator's behalf.

### Read-only operator checks

Use these read-only interfaces to inspect where an Axelar transfer stands without mutating state
or submitting transactions:

| Check                           | Interface                                                                            | What it reads                                                                                                                               | Live RPC / Provider calls                       |
| ------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Indexed evidence & checklist    | `GET /v1/transfers/:id/evidence`                                                     | `axelar_delivery_evidence` and `axelar_status_quarantine`                                                                                   | None (DB only)                                  |
| Operator support export         | `GET /v1/transfers/:id/support-snapshot`                                             | Source transfer anchors, canonical proof route facts, normalized `evidenceOutcome`                                                          | None (DB only)                                  |
| Source-to-payout reconciliation | `npm run rails:reconcile -- [--transfer-id <id>] [--limit <1..500>] [--format json]` | Single `REPEATABLE READ, READ ONLY` join across `outbound_transfer`, `rail_attestation`, `inbound_delivery`, and `axelar_delivery_evidence` | None (DB only)                                  |
| Rail backlog & retry stage      | `npm run rails:backlog -- --route 1 [--stage <stage>] [--retry-class <class>]`       | `outbound_transfer`, `rail_attestation`, `inbound_delivery`, and `pending_claim`                                                            | None (DB only)                                  |
| Source gas evidence scan        | `ingestAxelarGasEvidence` (`axelar_gas_scan` / `axelar_gas_evidence`)                | Source EVM receipt logs (`GasPaid`, `GasAdded`, `Refunded`)                                                                                 | Read-only `getTransactionReceipt` on source EVM |

### Supported recovery and support paths

1. **Automatic retry & revalidation**:
   - Recoverable provider errors and `receipt_unavailable` / `payout_unverified` outcomes keep the
     transfer nonterminal so the rail pass retries discovery and `verifyItsDelivery` automatically.
   - `revalidateItsDeliveryProofs` periodically re-checks stored `canonical` proofs against
     destination EVM RPC; if a proof is orphaned by a reorg, it deletes the linked
     `inbound_delivery` row and resets `rail_attestation.status` to `attested` for re-verification.
2. **External gas funding + operator requeue**:
   - If Axelar Gas Service requires additional gas, fund or top up gas externally using Axelar or
     chain-native tools.
   - Once the underlying issue is resolved, if the transfer is in `failed`, `expired`, or held under
     `retry_class = 'permanent'` / `'exhausted'`, reopen it with:
     `npm run rail:requeue -- --transfer-id <id> --reviewed-by <operator> --reason "<review reason>" [--evaluate-now]`
   - Requeue is blocked if a matching `inbound_delivery` or `pending_claim` is already indexed.

### Manual actions NOT available in the backend

The backend intentionally omits the following manual actions:

- **No gas top-ups**: There is no CLI command, API endpoint, or keeper job to call `addGas` /
  `addNativeGas` or otherwise fund Axelar Gas Service.
- **No manual second-step execution or relaying**: The backend never submits Axelar GMP/ITS
  destination execution transactions or approves Axelar commands.
- **No manual delivery overrides**: Operators cannot fabricate `inbound_delivery` rows, manually
  mark an Axelar transfer as `delivered`, or bypass canonical destination receipt +
  `InterchainTransferReceived` + block-scoped ERC-20 `Transfer` verification.
- **No live RPC queries from read endpoints**: `GET /v1/transfers/:id/evidence`,
  `GET /v1/transfers/:id/support-snapshot`, and `npm run rails:reconcile` only read stored
  database state.
