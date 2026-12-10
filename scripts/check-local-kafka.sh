#!/usr/bin/env bash
set -euo pipefail

project="fraud-engine-kafka-check-$(openssl rand -hex 8)"
compose=(docker compose --env-file /dev/null -p "$project" --profile events)
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_RUNTIME_PASSWORD="$(openssl rand -hex 24)"
relay_password="$(openssl rand -hex 24)"
export POSTGRES_PORT="${POSTGRES_PORT:-5542}"
export KAFKA_PORT="${KAFKA_PORT:-59093}"
export KAFKA_BROKERS="127.0.0.1:$KAFKA_PORT"
export MIGRATION_DATABASE_URL="postgresql://fraud_engine:$POSTGRES_PASSWORD@127.0.0.1:$POSTGRES_PORT/fraud_engine"

cleanup() {
  result=$?
  "${compose[@]}" down --volumes || result=1
  exit "$result"
}
trap cleanup EXIT
"${compose[@]}" up -d --wait --wait-timeout 100 postgres kafka
npm run db:migrate
"${compose[@]}" exec -T postgres psql -U fraud_engine -d fraud_engine -v ON_ERROR_STOP=1 -v "relay_password=$relay_password" <<'SQL'
ALTER ROLE fraud_engine_kafka LOGIN PASSWORD :'relay_password';
SQL
export KAFKA_DATABASE_URL="postgresql://fraud_engine_kafka:$relay_password@127.0.0.1:$POSTGRES_PORT/fraud_engine"
export KAFKA_RUNTIME_TEST_URL="postgresql://fraud_engine_app:$POSTGRES_RUNTIME_PASSWORD@127.0.0.1:$POSTGRES_PORT/fraud_engine"

for topic in fe.assessments.v1; do
  "${compose[@]}" exec -T kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:29092 \
    --create --if-not-exists --topic "$topic" --replication-factor 1 --partitions 3
done
npm run test:kafka
