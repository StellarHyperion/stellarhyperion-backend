# Stellar RPC provider continuity

Use a second Stellar RPC as a read-only comparison or as a source of retained history when the
primary is unhealthy. Neither provider is allowed to move the durable cursor by itself.

## Read-only comparison

1. Call `getNetwork` on both endpoints. The passphrases must match the configured network.
2. Call `getLatestLedger` on both. Compare protocol versions and ledger sequences; a small
   sequence difference is normal because providers observe new closed ledgers at different times.
3. For a bounded overlap both providers retain, call `getEvents` with the same `contractIds`,
   `startLedger`, `endLedger`, and limit. Follow each response's cursor independently. Compare
   event IDs, ledger numbers, transaction hashes, operation indexes, topics, and values. Ignore
   response order and de-duplicate by event ID.
4. Compare each response's `oldestLedger` with the saved cursor. If the primary has pruned past
   the cursor, use an archive provider only after it passes the network and overlap checks; keep
   the existing cursor and record the missing range until it is recovered.

Compare a second source during a timeout, an unexpected event gap, or a retention-window change.
For routine polling, the second source is optional; it is useful only when it can confirm the
network identity and cover the needed history.

## Retention is not a reorg

`oldestLedger` is the provider's moving retention floor, not chain identity or canonicality. It
normally increases as a node prunes old data. Stellar ledgers have deterministic finality, so a
floor moving beyond the cursor means the provider can no longer serve that history; it does not
mean a closed ledger changed. Do not rewind or reset a cursor on that evidence alone. Recover the
gap from a source that retains it, or leave the gap visible for operator review.
