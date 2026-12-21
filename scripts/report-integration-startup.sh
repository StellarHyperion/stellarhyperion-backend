#!/usr/bin/env bash
set -euo pipefail

artifact_dir="${1:-startup-timings}"
mkdir -p "${artifact_dir}"

report="${artifact_dir}/integration-startup.txt"
start="$(date +%s%3N)"
docker compose up -d postgres redis
postgres_ready="$(( $(date +%s%3N) - start ))"

start="$(date +%s%3N)"
docker compose exec -T postgres pg_isready -U postgres
postgres_check="$(( $(date +%s%3N) - start ))"

start="$(date +%s%3N)"
docker compose exec -T redis redis-cli ping
redis_check="$(( $(date +%s%3N) - start ))"

{
  printf 'PostgreSQL service startup ms: %s\n' "${postgres_ready}"
  printf 'PostgreSQL readiness check ms: %s\n' "${postgres_check}"
  printf 'Redis readiness check ms: %s\n' "${redis_check}"
} | tee "${report}"
