#!/usr/bin/env bash
set -euo pipefail

product="$(node -p 'require("./package.json").name')"
project="identity-check-$product-$(openssl rand -hex 8)"
compose=(docker compose --env-file /dev/null -p "$project" --profile identity)

export KEYCLOAK_DB_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_ADMIN_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_WEB_CLIENT_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_API_CLIENT_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_SERVICE_A_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_SERVICE_B_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_SYNTHETIC_PASSWORD="$(openssl rand -hex 24)"

cleanup() {
  result=$?
  "${compose[@]}" down --volumes || result=1
  exit "$result"
}

trap cleanup EXIT
"${compose[@]}" up -d --wait --wait-timeout 140 keycloak
npm run test:identity
npm run test:service-auth
