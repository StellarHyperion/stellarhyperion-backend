<!-- host-provided: RAIL_WORK_LEASE_MS, MAX_RETRY_DELAY_MS -->

# Rail worker tuning worksheet

Use this worksheet to size **provider concurrency**, **runtime budget**, and **cool-down** in a
sandbox before changing hosted settings. Every parameter below maps directly to the rail queue
(`src/rails/queue.ts`), pass orchestrator (`src/rails/pass.ts`), circuit breaker
(`src/rails/circuit.ts`), configuration (`src/config/config.ts`), and budgeted catch-up runner
(`src/runtime/budget.ts`).

## 1. Tuning levers and code boundaries

| Setting                            | Default / Range                           | Where enforced                              | What it controls                                                                           |
| ---------------------------------- | ----------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `RAIL_PROVIDER_CONCURRENCY`        | `4` (`1..200`)                            | `src/rails/pass.ts` (`ConcurrencyBudget`)   | Max concurrent lookups against the same rail provider identity.                            |
| `RAIL_DESTINATION_RPC_CONCURRENCY` | `2` (`1..200`)                            | `src/rails/pass.ts`                         | Max concurrent destination receipt/proof checks per destination RPC.                       |
| `RAIL_BATCH_SIZE`                  | `20` (`1..200`)                           | `src/rails/queue.ts`, `src/rails/pass.ts`   | Max due transfers claimed per pass (`LIMIT` in `pendingForRail`).                          |
| `RAIL_POLL_INTERVAL_MS`            | `15000` (`>= 1000`)                       | `src/config/config.ts`                      | Delay between rail passes.                                                                 |
| `RAIL_RECHECK_AFTER_MS`            | `10000` (`>= 0`)                          | `src/rails/queue.ts` (`notCheckedSince`)    | Minimum cool-down before a non-backoff transfer is re-polled.                              |
| `RAIL_MAX_CHECK_FAILURES`          | `10` (`>= 1`)                             | `src/rails/queue.ts` (`maxCheckFailures`)   | Consecutive failures before a transfer is held from polling.                               |
| Catch-up `totalBudgetMs`           | `1..3600000` ms                           | `src/runtime/budget.ts` (`BudgetTracker`)   | Stage split: 10% migrations, 60% source-scans, **20% proof-polling**, 10% graceful-drain.  |
| `RAIL_WORK_LEASE_MS`               | `60000` ms                                | `src/rails/pass.ts`, `src/rails/queue.ts`   | Lease TTL for a claimed transfer (`rail_work_lease`).                                      |
| Provider / circuit cool-down       | Up to `MAX_RETRY_DELAY_MS` (`3600000` ms) | `src/rails/pass.ts`, `src/rails/circuit.ts` | Pass-level `cooldownUntil` on `rateLimited` and per-provider circuit breaker `cooldownMs`. |

> [!WARNING]
> Circle Iris blocks **every** request for five minutes if request rate exceeds 40 requests/second.
> Keep `RAIL_PROVIDER_CONCURRENCY` and `RAIL_BATCH_SIZE` well below that ceiling across all
> workers sharing a provider key.

## 2. Sandbox worksheet (complete before hosted changes)

Fill in these steps against a sandbox database or `RateLimitSimulator` before editing hosted
environment variables:

1. **Capture a baseline public queue snapshot** (read-only):
   - Run `npm run rails:backlog -- --format json > baseline.json` (or call `inspectRailBacklog`).
   - Record `recheckAfterMs`, `maxCheckFailures`, and `routes` — you must keep these identical
     when comparing before/after snapshots with `compareRailSnapshots`.
2. **Pick provider concurrency (`RAIL_PROVIDER_CONCURRENCY`)**:
   - Measure median and p95 provider lookup latency $L_{\text{p95}}$ (in seconds) in sandbox.
   - Check the provider's burst/rate limit $R_{\max}$ (requests/second).
   - Bound concurrency so peak request rate stays under 50% of $R_{\max}$:
     $$\text{concurrency} \le \lfloor 0.5 \times R_{\max} \times L_{\text{median}} \rfloor$$
   - Keep `RAIL_DESTINATION_RPC_CONCURRENCY` $\le$ `RAIL_PROVIDER_CONCURRENCY` when destination
     RPCs are shared across routes.
3. **Pick runtime budget (`totalBudgetMs` for `runBudgetedCatchUp`)**:
   - `proof-polling` receives **20%** of `totalBudgetMs`, and `graceful-drain` reserves **10%**.
   - Estimate one pass duration:
     $$T_{\text{pass}} \approx \left\lceil \frac{\text{RAIL\_BATCH\_SIZE}}{\text{RAIL\_PROVIDER\_CONCURRENCY}} \right\rceil \times L_{\text{p95}}$$
   - Size `totalBudgetMs` so $0.20 \times \text{totalBudgetMs} \ge T_{\text{pass}}$ with margin, and
     ensure an individual transfer finishes well inside `RAIL_WORK_LEASE_MS` (`60000` ms) so
     leases do not expire mid-flight (`RailLeaseLostError`).
4. **Pick cool-down (`RAIL_RECHECK_AFTER_MS` and circuit `cooldownMs`)**:
   - Set `RAIL_RECHECK_AFTER_MS` $\ge$ typical attestation finality time or pass duration so a
     single pending transfer at the front of `pendingForRail` does not starve newer transfers.
   - Set provider circuit `cooldownMs` long enough for transient rate limits to clear without
     hammering a degraded provider (and remember Circle's 5-minute block on 429).
5. **Run a dry-run capacity forecast and compare snapshots**:
   - Feed observed sandbox throughput windows into `forecastQueueCapacity(currentBacklog, samples)`.
   - If it reports `insufficient_samples`, collect at least `minSamples` (default `3`) positive
     windows before assuming an SLA.
   - After applying the candidate settings in sandbox, capture `after.json` with the **same**
     `recheckAfterMs`, `maxCheckFailures`, and `routes`, then run `compareRailSnapshots(baseline, after)`.

## 3. Worked example

Suppose a sandbox shows:

- Current backlog: `120` transfers (`totalMatching = 120`, `overdueCount = 45`).
- Provider: Circle Iris ($R_{\max} = 40\text{ req/s}$, sandbox $L_{\text{median}} = 0.25\text{ s}$,
  $L_{\text{p95}} = 0.80\text{ s}$).
- Recent sandbox throughput samples (3 ticks of `15000` ms): `15`, `15`, and `30` settled over
  `30000` ms (total `60` settled in `60000` ms = `1.000 transfers/s`).

**Step 1 — Provider concurrency:**

- Safe rate cap at 50% of $R_{\max}$: $0.5 \times 40 = 20\text{ req/s}$.
- $\lfloor 20 \times 0.25 \rfloor = 5$. Choose `RAIL_PROVIDER_CONCURRENCY=4` (the default) or `5`
  with `RAIL_BATCH_SIZE=20`, keeping peak burst well below 40 req/s.

**Step 2 — Runtime budget:**

- With `RAIL_BATCH_SIZE=20` and `RAIL_PROVIDER_CONCURRENCY=4`, a full batch needs
  $\lceil 20 / 4 \rceil = 5$ waves.
- At $L_{\text{p95}} = 0.80\text{ s}$, $T_{\text{pass}} \approx 5 \times 0.80\text{ s} = 4.0\text{ s}$
  (well under `RAIL_WORK_LEASE_MS = 60000` ms).
- For a scheduled catch-up job with `totalBudgetMs = 300000` (5 minutes):
  - `proof-polling` stage budget = $0.20 \times 300000 = 60000\text{ ms}$ (fits multiple passes).
  - `graceful-drain` reserve = $0.10 \times 300000 = 30000\text{ ms}$.

**Step 3 — Cool-down:**

- Keep `RAIL_RECHECK_AFTER_MS=10000` (10s) so an unconfirmed transfer is not re-polled on every
  sub-10s pass, and keep `RAIL_MAX_CHECK_FAILURES=10` so one bad row is held without stalling
  the rail.

**Step 4 — Dry-run forecast:**

- `forecastQueueCapacity(120, samples)` returns `estimatedDrainMs = 120000` (2 minutes) assuming
  zero new arrivals and steady `1.000 transfers/s` throughput.

## 4. Criteria for reverting a tuning change

Revert the hosted tuning change immediately if **any** of the following occur after rollout:

1. **Provider rate-limiting or open circuits:** `RailPass` logs `cooldownUntil` activations
   (`rateLimited` errors) or `ProviderCircuitBreaker` transitions to `open`.
2. **Worsening compatible backlog snapshots:** `compareRailSnapshots(before, after)` (using
   identical thresholds) shows `overdueCount`, `heldCount`, or `oldestOverdueByMs` growing across
   two consecutive observation windows without inbound spike explanation.
3. **Lease loss or budget overrun:** Logs show `RailLeaseLostError` (passes exceeding
   `RAIL_WORK_LEASE_MS = 60000` ms) or `BudgetTracker` exhausting `proof-polling` before a single
   batch completes / encroaching on the 10% `graceful-drain` reserve.
4. **Readiness degradation:** `/ready` reports degraded rail status because outstanding transfers
   exceed `BACKLOG_MULTIPLE_BEFORE_DEGRADED * RAIL_BATCH_SIZE` (`3 * batchSize`) or destination
   RPC error rates climb after raising `RAIL_DESTINATION_RPC_CONCURRENCY`.
