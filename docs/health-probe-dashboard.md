# Health-probe dashboard starter pack

This starter pack shows how to read the backend's health probes. A passing liveness
check is not proof of indexer progress.

## Panels

1. Probe outcomes
   - Source: `GET /health` and `GET /ready`
   - `status` and per-check `state` from `/ready`
   - Alert when any readiness check is `down`
2. Request latency
   - Source: reverse proxy or application metrics
   - p50, p95 and p99 request latency
3. Stalled background work
   - Source: `GET /v1/metrics` (`workers`, `workerRuns`, `freshness`)
   - Heartbeat age, consecutive failures and stalled workers

## Safe local queries

```bash
curl -sS http://127.0.0.1:8080/health
curl -sS http://127.0.0.1:8080/ready
curl -sS http://127.0.0.1:8080/v1/metrics
```

## Why liveness is not indexer progress

`/health` only proves the process is answering. It does not check Postgres, Redis or
chain workers. Use `/ready` and `/v1/metrics` to assess indexer progress.
