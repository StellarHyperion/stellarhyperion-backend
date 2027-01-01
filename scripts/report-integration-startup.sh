#!/usr/bin/env bash
set -euo pipefail

artifact_dir="${1:-startup-timings}"
mkdir -p "${artifact_dir}"

report="${artifact_dir}/integration-startup.txt"
start="$(date +%s%3N)"
docker compose up -d --wait postgres redis
services_ready="$(( $(date +%s%3N) - start ))"

start="$(date +%s%3N)"
for _ in {1..30}; do
  if docker compose exec -T postgres pg_isready -U hyperion -d hyperion >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
docker compose exec -T postgres pg_isready -U hyperion -d hyperion
postgres_check="$(( $(date +%s%3N) - start ))"

start="$(date +%s%3N)"
for _ in {1..30}; do
  if docker compose exec -T redis redis-cli ping >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
docker compose exec -T redis redis-cli ping
redis_check="$(( $(date +%s%3N) - start ))"

{
  printf 'PostgreSQL and Redis services ready ms: %s\n' "${services_ready}"
  printf 'PostgreSQL readiness check ms: %s\n' "${postgres_check}"
  printf 'Redis readiness check ms: %s\n' "${redis_check}"
} | tee "${report}"
