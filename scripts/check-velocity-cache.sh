#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
project="velocity-probe-$(openssl rand -hex 6)"
compose=(docker compose --env-file /dev/null -p "$project")
redis_container="$project-redis"
export POSTGRES_PORT=0 POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_RUNTIME_PASSWORD="$(openssl rand -hex 24)"
velocity_probe_password="$(openssl rand -hex 24)"

cleanup() {
  local result=$?
  if [[ -n "${redis_started:-}" ]]; then
    docker rm -f "$redis_container" >/dev/null || result=1
  fi
  "${compose[@]}" down --volumes >&2 || result=1
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

"${compose[@]}" up -d --wait --wait-timeout 60 postgres >&2
docker run -d --name "$redis_container" -p 127.0.0.1::6379 \
  redis:8.8.6-alpine@sha256:f2a81bb5cd94f961ba0975cad64f47f2c0bf4efc2b360ce77b5422092b728a73 \
  redis-server --save '' --appendonly no --requirepass "$velocity_probe_password" >/dev/null
redis_started=1
pg_address="$("${compose[@]}" port postgres 5432)"
redis_address="$(docker port "$redis_container" 6379/tcp)"
if [[ ! "$pg_address" =~ ^127\.0\.0\.1:[0-9]+$ || ! "$redis_address" =~ ^127\.0\.0\.1:[0-9]+$ ]]; then
  echo 'Expected isolated loopback ports.' >&2
  exit 1
fi
export MIGRATION_DATABASE_URL="postgresql://fraud_engine:$POSTGRES_PASSWORD@$pg_address/fraud_engine"
export VELOCITY_RUNTIME_URL="postgresql://fraud_engine_app:$POSTGRES_RUNTIME_PASSWORD@$pg_address/fraud_engine"
export VELOCITY_REDIS_URL="redis://:$velocity_probe_password@$redis_address/0"
npm run db:migrate >&2
node scripts/check-velocity-cache.mjs "$@"
