# Dependency update checklist

Use this checklist for representative database and chain-SDK updates. Record the commands and
results in the pull request.

## API contract fixtures

- Re-run public API fixture tests and OpenAPI contract checks.
- Re-run transfer, claim, health, metrics, error, and pagination fixtures.
- Verify unknown fields remain forward-compatible.

## Database migrations

- Run migration inventory and manifest checks.
- Apply and revert migrations against a disposable PostgreSQL database.
- Re-run integration tests that use real migrations.
- Verify cursor, observed-at, uniqueness, and conflict behavior.

## Stellar SDK and XDR parsing

- Re-run receipt parsing, XDR fixtures, ledger poller, and source event tests.
- Verify Stellar event and claim record shapes.
- Check protocol or RPC response compatibility.

## EVM and rail SDK changes

- Re-run CCTP and Axelar fixture suites.
- Re-run receipt, confirmation, canonical block, and payment verification tests.
- Keep network calls disabled for unit suites.

## Release gate

- [ ] `npm run fmt:check`
- [ ] `npm run lint`
- [ ] `npm run typecheck`
- [ ] `npm run test:unit`
- [ ] `npm test` integration suite when `TEST_DATABASE_URL` is available
