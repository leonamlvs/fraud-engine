#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
project="critical-coverage-$(openssl rand -hex 6)"
compose=(docker compose --env-file /dev/null -p "$project")
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_PORT=31607
export MIGRATION_DATABASE_URL="postgresql://fraud_engine:$POSTGRES_PASSWORD@127.0.0.1:$POSTGRES_PORT/fraud_engine"
export POSTGRES_RUNTIME_PASSWORD="$(openssl rand -hex 24)"
export TENANT_TEST_DATABASE_URL="postgresql://fraud_engine_app:$POSTGRES_RUNTIME_PASSWORD@127.0.0.1:$POSTGRES_PORT/fraud_engine"
cleanup() {
  local result=$?
  "${compose[@]}" down --volumes || result=1
  exit "$result"
}
trap cleanup EXIT
"${compose[@]}" up -d --wait --wait-timeout 65 postgres
npm run db:migrate
npx --no-install vitest run --no-file-parallelism --coverage.enabled \
  --coverage.reporter=text --coverage.reporter=json-summary --coverage.thresholds.perFile --coverage.thresholds.lines=80 --coverage.thresholds.branches=80 \
  --coverage.include=apps/api/src/assessments/policy.ts \
  --coverage.include=apps/api/src/assessments/evaluation.ts \
  --coverage.include=apps/api/src/assessments/workflow-definition.ts \
  --coverage.include=apps/api/src/assessments/workflow.ts \
  --coverage.include=apps/api/src/persistence/assessment-acceptance.ts \
  --coverage.include=apps/api/src/persistence/tenant-context.ts \
  apps/api/test/{policy,provider-pipeline,workflow}.test.ts apps/api/test/{assessment-acceptance,tenant-context}.integration.test.ts
