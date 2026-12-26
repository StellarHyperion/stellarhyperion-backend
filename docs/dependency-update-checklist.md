# Dependency update checklist

Use this checklist for representative database and chain-SDK updates. Record the
commands run and their results in the pull request.

## API contracts and fixtures

- Re-run `test/unit/api.test.ts`, `test/unit/api-schema.test.ts`, and
  `test/unit/readme-examples.test.ts`.
- Check OpenAPI responses and transfer, claim, health, metrics, error, and
  pagination fixtures; verify unknown fields remain forward-compatible.

## Database migrations

- Run `npm run migration:inventory` and `npm run migration:manifest:check`.
- Re-run `test/unit/migration-manifest.test.ts` and the
  `test/integration/migration-preflight.test.ts` and
  `test/integration/migration-upgrade.test.ts` suites against a disposable
  PostgreSQL database.
- Verify cursor, observed-at, uniqueness, and conflict behavior.

## Stellar SDK and XDR parsing

- Re-run `test/unit/stellar-events.test.ts`,
  `test/unit/stellar-durable-evidence.test.ts`, and
  `test/unit/candidate-receipt-cache.test.ts`.
- Verify Stellar event and claim record shapes and protocol/RPC response
  compatibility.

## EVM and rail SDKs

- Re-run the CCTP and Axelar fixture suites, including
  `test/unit/cctp-iris-fixture.test.ts` and the relevant integration tests.
- Re-run receipt, confirmation, canonical-block, and payment-verification
  coverage. Keep network calls disabled for unit suites.

## Release gate

- [ ] `npm run fmt:check`
- [ ] `npm run lint`
- [ ] `npm run typecheck`
- [ ] `npm run test:unit`
- [ ] `npm test` integration suite when `TEST_DATABASE_URL` is available
