# Migration reports

<!-- documented-env: HYPERION_MIGRATION_BACKUP_ID -->

Build first with `npm run build`, then run `npm run migration:report` with
`DATABASE_URL` set. The command uses a read-only connection and exits nonzero
if migration history, constraints, a verified backup boundary, or migration-lock
availability cannot be established. It holds node-pg-migrate's actual advisory lock
while reading a repeatable-read snapshot. It does not apply migrations or create backups.

For an offline/static review inventory (no PostgreSQL connection), run
`npm run migration:inventory`. It prints JSON listing checked-in migration file
order and SQL relation references found in those files. Relations not created by
checked-in migrations are reported as `unresolvedRelations` (not inferred from a
live database/catalog).

`migrations-manifest.json` records the sha256 digest of every packaged SQL file in
`migrations/`, in deterministic file-name order, plus a digest of those entries.
After building, `npm run migration:manifest` regenerates it and
`npm run migration:manifest:check` verifies it without a database connection. CI runs
the check: a changed historical migration fails with the file name and both digests,
and the manifest diff shows the changed digest for that file. Schema admission also
refuses to start when the packaged SQL files do not match the manifest.

Record an operator-verified backup in `migration_backup_boundary` before maintenance.
`HYPERION_MIGRATION_BACKUP_ID` selects a specific recorded boundary. Destructive
rollback SQL, unknown statements, and migrations without executable rollback SQL
require restoration from that backup; dropping a table or column is data loss.

For an EVM router replacement, increase `EVM_DEPLOYMENT_REVISION_SEPOLIA`
(or the corresponding chain suffix) explicitly from its default of 1 and update the
deployment record's router and activation block. Older processes cannot reactivate
retired routers. Reusing an address requires an activation block after the prior
cursor. Historical legacy activation blocks remain unknown when they were never
persisted; their router identity and retirement boundary are retained.
