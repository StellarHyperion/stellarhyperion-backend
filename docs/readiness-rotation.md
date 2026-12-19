# When readiness removes a replica from rotation

`GET /health` is liveness. `GET /ready` is readiness. A load balancer or proxy removes a
replica from rotation only when it gets HTTP 503 from `GET /ready`. HTTP 200 from `/ready`,
including `status: "degraded"`, keeps the replica in rotation.

Do not restart a replica because `/ready` returns 503. It still serves HTTP and can recover
when its dependency recovers. Restart only when `/health` fails or the process stops
answering.

The rules below follow `src/http/routes/health.ts` and `src/runtime/readiness.ts`.

## Decision table

| Case                                                                                                                            | `/ready` result                                    | Remove from rotation?                     | Restart?                       | What to do                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ----------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health` times out or fails                                                                                                | No answer                                          | Yes, a dead replica should get no traffic | Yes, if it still fails         | Restart the process. Liveness touches no dependency.                                                                                                                                                                                                                            |
| `GET /ready` probe times out before a response                                                                                  | No response                                        | Yes, until a probe returns 200            | No, if `/health` still answers | Check for a slow probe client, a slow database ping, or a stuck Redis ping. Do not assume the dependencies are down.                                                                                                                                                            |
| PostgreSQL ping fails or times out                                                                                              | HTTP 503, `postgres` is `down`                     | Yes                                       | No                             | Fix database reachability. Database policy is `required` in every mode.                                                                                                                                                                                                         |
| Redis ping fails or times out (2 second limit) while keeper is required                                                         | HTTP 503, `redis` is `down`                        | Yes                                       | No                             | Restore Redis or the keeper connection. This applies when `KEEPER_ENABLED=true` and the keeper policy is `required` (the default for `all-in-one`, `keeper-only`, and `custom` with keeper enabled). The same applies when Redis is not configured while the keeper is enabled. |
| Redis is unreachable while keeper policy is `optional`                                                                          | HTTP 200, `status: "degraded"`                     | No                                        | No                             | Fix Redis. Optional down dependencies degrade but do not return 503.                                                                                                                                                                                                            |
| Redis is unreachable or unset in an API-only deployment                                                                         | HTTP 200, `redis` has `effectiveState: "disabled"` | No                                        | No                             | Not applicable to rotation. API-only does not use the keeper, so Redis is not a required dependency. If `REDIS_URL` is set and down, rate-limited requests can still fail closed, but readiness does not remove the replica.                                                    |
| BullMQ keeper worker is paused or not running, but Redis answers                                                                | HTTP 200, `status: "degraded"`                     | No                                        | No                             | Check why the worker is paused or stopped.                                                                                                                                                                                                                                      |
| A watcher reports `degraded` (for example, unreconciled history gap or pending reorg recovery)                                  | HTTP 200, `status: "degraded"`                     | No                                        | No                             | Alert and investigate. The process still serves the routes and chains that work.                                                                                                                                                                                                |
| A required watcher reports `down`, or its readiness check throws                                                                | HTTP 503, `status: "down"`                         | Yes                                       | No                             | Fix the watcher or its dependency. A thrown readiness check is recorded as `unknown` with state `down` and is always required.                                                                                                                                                  |
| A watcher reports `down` while its indexer policy is `optional`                                                                 | HTTP 200, `status: "degraded"`                     | No                                        | No                             | Fix the watcher, but keep the replica in rotation.                                                                                                                                                                                                                              |
| A required dependency has no readiness evidence                                                                                 | HTTP 503, `status: "down"`                         | Yes                                       | No                             | Find why the check is missing. Required dependencies with no evidence count as down.                                                                                                                                                                                            |
| A persisted worker heartbeat is stale (older than 120 seconds) or has an invalid timestamp (more than 30 seconds in the future) | Usually HTTP 200, `status: "degraded"`             | No                                        | No                             | Check whether the worker is stopped, crashed, or cannot write heartbeats. If the heartbeat's last stored state is `down`, the report stays `down`.                                                                                                                              |
| A persisted worker heartbeat is stale and its last stored state is `down`, and its dependency is required                       | HTTP 503, `status: "down"`                         | Yes                                       | No                             | Recover the worker that reported `down`.                                                                                                                                                                                                                                        |
| An enabled indexer has no persisted chain-worker heartbeat                                                                      | HTTP 200, `status: "degraded"`                     | No                                        | No                             | Check that the indexer worker started and recorded heartbeats for every configured chain.                                                                                                                                                                                       |
| Worker heartbeats cannot be read                                                                                                | HTTP 200, `status: "degraded"`                     | No                                        | No                             | Check database access to `indexer_worker_heartbeat`. The one exception is a missing table on a deployment with indexing disabled, which is ignored.                                                                                                                             |

Heartbeats are not read for `DEPLOYMENT_MODE=api-only`. In that mode `/ready` does not
include watcher checks or `workerRuns`.

## Examples

### Continuous process (all-in-one, keeper enabled)

A continuous process serves HTTP, runs the watchers and rail pollers, and runs the BullMQ
keeper. Its default policy is: database required, indexer required, rails required, keeper
required.

- **PostgreSQL stops answering.** `/ready` returns 503 with `postgres` down. Remove the
  replica from rotation. Do not restart it. Restore database reachability.
- **Redis ping exceeds 2 seconds.** `/ready` returns 503 with `redis` down. Remove the
  replica from rotation. Restore Redis. Keep the replica running.
- **One EVM watcher is waiting on reorg recovery, so it reports degraded.** `/ready`
  returns 200 with `status: "degraded"`. Keep the replica in rotation. Other chains still
  serve. Alert on the degraded watcher.
- **A chain worker heartbeat is 3 minutes old.** `/ready` returns 200 with
  `status: "degraded"`. Keep the replica in rotation. Check whether that worker stopped or
  cannot write to the database.
- **The load balancer's `/ready` request times out with no response.** Remove the replica
  from rotation until a probe succeeds. Check `/health` separately. Restart only if
  `/health` also fails.

### API-only deployment (Vercel or a read-only replica)

An API-only process serves reads and runs no watchers, rail pollers, or keeper. Its
default policy is: database required, indexer disabled, rails disabled, keeper disabled.

- **PostgreSQL stops answering.** `/ready` returns 503 with `postgres` down. Remove the
  replica from rotation, or let the platform report it unavailable. Do not restart it.
- **Redis is unset.** `/ready` returns 200. The `redis` check is `ready` with detail
  `not required: keeper is disabled`, and its `effectiveState` is `disabled`. Keep the
  replica in rotation.
- **`REDIS_URL` is set and Redis is down.** `/ready` returns 200 because the keeper policy
  is `disabled`, so Redis does not set the overall state. Keep the replica in rotation. Be
  aware that rate-limited requests still fail closed when their Redis store fails.
- **The continuous indexer has stale or degraded worker heartbeats.** This API-only
  replica does not read heartbeats or run watcher checks, so the result does not change its
  `/ready` response. The API still reports degraded data freshness through `/v1/metrics`
  when relevant.
- **The platform has no load balancer in front of the function.** The same rules apply if
  one is added. Only a 503 from `/ready` should remove the replica, and `/health` staying
  200 means the process does not need a restart.
