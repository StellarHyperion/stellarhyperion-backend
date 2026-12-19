# Safe keeper sandbox walkthrough

This walkthrough exercises TTL and claim job discovery without contacting Stellar or writing to a
persistent database. It uses the repository's unit fixtures: an in-memory database, generated
throwaway signer keys, and a fake Soroban RPC client. It does not start the production worker,
BullMQ, or a real RPC server.

## Run the isolated walkthrough

Install the repository dependencies if needed, then run the focused fixtures:

```bash
npm run test -- test/unit/keeper.test.ts test/unit/keeper-checkpoint.test.ts
```

No `.env` file, wallet, funded account, database, or Redis instance is needed. The test fixtures
create random Stellar keypairs in process memory and discard them after the run. Do not replace
those fixtures with a real secret or an RPC endpoint from a shared network.

### Observe job discovery without signing

In `test/unit/keeper.test.ts`, the no-signer cases call the actual `processTtlBump` and
`processClaimSettlement` job functions with an in-memory `Db` fixture:

- TTL discovery reads the fixture's pending claims and outbound transfers and returns an unsigned
  `keep_alive` plan, including configured tokens, routes, claim IDs, and transfer IDs.
- Claim discovery reads the fixture's pending claims and returns per-claim outcomes and unsigned
  `settle_claim` previews. Missing and already-settled IDs are reported without submission.
- With no signer configured, neither path calls `submitStellar`; the results report dry-run status
  and zero confirmed changes.

The fixture records SQL calls in memory so the selected rows can be adjusted for a local
experiment without touching any external database. The job code does record a `simulated` row in
`keeper_submission`, however. Therefore, enabling the real worker without a signer is
chain-write-free, but **not database-read-only**.

### Inspect the signing boundary using the fake RPC

The signed-path unit cases in `keeper.test.ts` stub `submitStellar`; they check job behavior and
do not make an RPC request. For the transaction path, `test/unit/keeper-checkpoint.test.ts`
creates another throwaway keypair and passes an in-memory fake `rpc.Server` directly to
`submitStellar`. That fake supplies network, account, ledger, simulation, and transaction-status
responses, and counts preparations and broadcasts. It does not contact a Stellar endpoint.

The boundary is:

1. The job discovers records and builds unsigned previews first.
2. With signer secrets configured, `submitStellar` validates the configured chain, signer
   funding/network and ownership, simulates and prepares the transaction, and reserves the fee.
3. Signing begins at `prepared.sign(key)` in `src/keeper/stellar.ts`.
4. The signed transaction hash is checkpointed before `client.sendTransaction(prepared)`. In this
   walkthrough, `sendTransaction` is the fake client's in-memory method, not a network broadcast.

The fake RPC fixture covers this preparation/signing/checkpoint/broadcast sequence, including
archived-footprint restoration and an unknown broadcast outcome. Those cases verify that an
unresolved public hash blocks another preparation or send. A throwaway keypair is not a substitute
for an operational signer and must never be funded or reused.

## Keep the walkthrough read-only

- Use the fixture-backed command above. It keeps both database state and RPC responses in memory.
- Do not enable the normal worker against a shared database or Redis. `KEEPER_ENABLED=true`
  schedules recurring jobs; even with no signer, dry-run outcomes are inserted into the database.
- Do not point `STELLAR_RPC_URL` at a public or production endpoint for this walkthrough. The fake
  RPC is injected by the unit fixture; the application worker does not automatically substitute
  that fake when an endpoint is unreachable.
- Do not add `KEEPER_STELLAR_SECRET` or `KEEPER_STELLAR_SECRETS` to an environment file. The
  fixture-generated key is intentionally ephemeral and never leaves the test process.

To experiment with the real worker lifecycle rather than the in-memory fixtures, use only
disposable local Postgres and Redis instances and a local RPC stub, and treat the database as
write-enabled. There is no production-worker mode that is both enabled for keeper discovery and
strictly read-only against Postgres.
