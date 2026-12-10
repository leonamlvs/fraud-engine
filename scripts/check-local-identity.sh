#!/usr/bin/env bash
set -euo pipefail

product="$(node -p 'require("./package.json").name')"
project="identity-check-$product-$(openssl rand -hex 8)"
compose=(docker compose --env-file /dev/null -p "$project" --profile identity)

export KEYCLOAK_DB_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_ADMIN_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_OPERATOR_CLIENT_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_OPERATOR_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_SECOND_OPERATOR_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_POLICY_AUTHOR_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_POLICY_APPROVER_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_POLICY_PUBLISHER_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_WEB_CLIENT_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_API_CLIENT_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_SERVICE_A_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_SERVICE_B_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_SYNTHETIC_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_RUNTIME_PASSWORD="$(openssl rand -hex 24)"
export GOVERNANCE_PORT="${GOVERNANCE_PORT:-53402}"
export KEYCLOAK_OPERATOR_REDIRECT_URI="http://127.0.0.1:${GOVERNANCE_PORT}/admin/auth/callback"
export KEYCLOAK_OPERATOR_RETURN_URI="http://127.0.0.1:${GOVERNANCE_PORT}/admin/"
export ASSESSMENT_HTTP_ADMIN_URL="postgresql://fraud_engine:${POSTGRES_PASSWORD}@127.0.0.1:${POSTGRES_PORT:-5542}/fraud_engine"
export ASSESSMENT_HTTP_DATABASE_URL="postgresql://fraud_engine_app:${POSTGRES_RUNTIME_PASSWORD}@127.0.0.1:${POSTGRES_PORT:-5542}/fraud_engine"

cleanup() {
  result=$?
  "${compose[@]}" down --volumes || result=1
  exit "$result"
}

trap cleanup EXIT
"${compose[@]}" up -d --wait --wait-timeout 140 keycloak postgres
npm run test:identity
npm run test:service-auth
MIGRATION_DATABASE_URL="$ASSESSMENT_HTTP_ADMIN_URL" npm run db:migrate
npm run test:assessments
npm run test:governance
