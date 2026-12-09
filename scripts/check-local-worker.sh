#!/usr/bin/env bash
set -euo pipefail

project="assessment-worker-$(openssl rand -hex 8)"
compose=(docker compose --env-file /dev/null -p "$project" --profile messaging)

export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_RUNTIME_PASSWORD="$(openssl rand -hex 24)"
export RABBITMQ_PASSWORD="$(openssl rand -hex 24)"
export ASSESSMENT_WORKER_ADMIN_URL="postgresql://fraud_engine:${POSTGRES_PASSWORD}@127.0.0.1:${POSTGRES_PORT:-5542}/fraud_engine"
export ASSESSMENT_WORKER_DATABASE_URL="postgresql://fraud_engine_app:${POSTGRES_RUNTIME_PASSWORD}@127.0.0.1:${POSTGRES_PORT:-5542}/fraud_engine"
export ASSESSMENT_WORKER_RABBITMQ_URL="amqp://fraud_engine_worker:${RABBITMQ_PASSWORD}@127.0.0.1:${RABBITMQ_PORT:-5674}/fraud_engine"

cleanup() {
  local result=$?
  "${compose[@]}" down --volumes || result=1
  exit "$result"
}

trap cleanup EXIT
"${compose[@]}" up -d --wait --wait-timeout 90 postgres rabbitmq
MIGRATION_DATABASE_URL="$ASSESSMENT_WORKER_ADMIN_URL" npm run db:migrate
npm run test:worker
