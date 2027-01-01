# PostgreSQL maintenance windows and rollback decisions

This runbook records the workload and database effects of a PostgreSQL maintenance
task before it starts. Complete the template for each window, even when the task
does not change schema or application code.

## Maintenance window template

### 1. Change record

- **Task / issue:**
- **Date and window:**
- **Operator:**
- **Database and environment:**
- **Migration or application revision:**
- **Connection role:**
- **Purpose and scope:**

### 2. Workload and readiness

Record the relevant workload before the window and confirm the database is ready
to accept the maintenance:

- **Expected duration:**
- **Tables, indexes or objects:**
- **Workload estimate:** row size, sample or vacuum/analyze scope, active writers,
  active readers, and replication lag.
- **Available disk, I/O and connection headroom:**
- **Pre-maintenance health:** migration history, replication status, backup
  freshness, long-running transactions, and blocking queries.
- **Application impact:** traffic, queues, indexer or worker pause plan, and
  whether reads or writes need to be protected.

### 3. Lock and execution plan

- **PostgreSQL lock mode:**
- **Objects locked:**
- **Expected lock duration:**
- **Commands in execution order:**
- **Conflicting operations:**
- **Timeout settings:** `statement_timeout`, `lock_timeout`, and transaction or
  process-level limits.
- **Stop condition:** lock wait, target duration, replication lag, disk pressure,
  error, or workload threshold that causes cancellation.
- **Observation commands:** identify the queries used to measure progress and
  active blockers without exposing credentials or provider secrets.

### 4. Restore points and rollback

- **Restore point:** operator-verified backup ID or PITR target, including its
  capture time and recovery procedure.
- **Schema boundary:** migration version or manifest state expected before
  maintenance.
- **Forward-failure rollback:** SQL or operational steps that undo the change.
- **Data-loss rollback:** restore or PITR procedure used if forward rollback
  cannot preserve data.
- **Decision owner and deadline:** who decides whether to stop and when the
  restore point is no longer sufficient.
- **Rollback trigger:** lock/contention threshold, error, duration, data
  inconsistency, or failed verification.
- **Post-rollback verification:** migration history, object structure, key
  queries, application health and backup/PITR status.

If maintenance changes only PostgreSQL statistics, rerunning `ANALYZE` takes a
new sample rather than restoring an exact prior plan. Compare plans before and
after the refresh. If maintenance changes rows, schema or migration
history, do not infer that rerunning a command restores the prior state.

## Completed example: refresh statistics only

This example is for a routine statistics refresh; no application code, migration,
table data or schema is changed.

### 1. Change record

- **Task / issue:** Operator task 475 - refresh planner statistics
- **Date and window:** 2026-12-22, 02:00-02:30 UTC
- **Operator:** Database on-call
- **Database and environment:** Production PostgreSQL
- **Migration or application revision:** `1790900000000_initial-schema.sql`,
  unchanged
- **Connection role:** Table owner or a role with permission to analyze both tables
- **Purpose and scope:** Run `ANALYZE` on the `public.outbound_transfer` and
  `public.rail_attestation` tables after their sample data has changed.

### 2. Workload and readiness

- **Expected duration:** 5-10 minutes, depending on table size and I/O
- **Tables, indexes or objects:** the two named tables and their indexes
- **Workload estimate:** low-volume writers, normal reads; large enough for
  stale estimates to affect plans, but no bulk import or backfill
- **Available disk, I/O and connection headroom:** at least 20% disk free;
  50% of PostgreSQL connection capacity unused; no active I/O incident
- **Pre-maintenance health:** migration manifest verified, WAL/replica status
  healthy, latest verified backup current, no older-than-10-minute blocking
  transaction
- **Application impact:** reads and writes remain available; traffic can
  continue normally

### 3. Lock and execution plan

- **PostgreSQL lock mode:** `ShareUpdateExclusiveLock`
- **Objects locked:** each target table while `ANALYZE` collects statistics
- **Expected lock duration:** bounded to the estimate for each table
- **Commands in execution order:**

  ```sql
  SET lock_timeout = '5s';
  SET statement_timeout = '600s';
  ANALYZE public.outbound_transfer;
  ANALYZE public.rail_attestation;
  RESET statement_timeout;
  RESET lock_timeout;
  ```

- **Conflicting operations:** concurrent `ANALYZE` on the same table and
  operations requiring `ShareUpdateExclusiveLock`, `ShareLock`,
  `ShareRowExclusiveLock`, `ExclusiveLock`, or
  `AccessExclusiveLock`; ordinary reads and row writes are not blocked
- **Timeout settings:** `lock_timeout = '5s'` and
  `statement_timeout = '600s'`
- **Stop condition:** cancel the current `ANALYZE` if any lock wait exceeds
  5 seconds, wall-clock exceeds 10 minutes, I/O saturation is sustained, or
  either table's estimated sample is not accepted
- **Observation commands:** use `pg_stat_activity`,
  `pg_stat_progress_analyze` and `pg_stat_all_tables` from a separate monitoring
  session; do not print connection strings or parameters

### 4. Restore points and rollback

- **Restore point:** current operator-verified backup boundary
  `2026-12-22T01:30Z`; PITR is available to `2026-12-22T01:30Z`, and the
  maintenance will stop before that restore target expires
- **Schema boundary:** migration manifest for
  `1790900000000_initial-schema.sql` and all migrations after it that are
  expected for production
- **Forward-failure rollback:** cancel the `ANALYZE` and rerun it after reducing
  contention; PostgreSQL remains on the same migration and data state
- **Data-loss rollback:** not required for this task; no table, row or migration
  data is changed
- **Decision owner and deadline:** database on-call decides at 02:10 UTC or
  immediately if a stop-condition threshold is crossed
- **Rollback trigger:** lock timeout, sustained I/O saturation, replication
  delay, unexpected error or planner verification failure
- **Post-rollback verification:** `last_analyze`, `ANALYZE` progress and key
  query plans are reviewed; migration history and application health remain
  unchanged
