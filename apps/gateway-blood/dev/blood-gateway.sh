#!/usr/bin/env bash
# Starts the Blood gateway with the same environment as ts-gateway.sh.
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/gateway-env.sh"
export GATEWAY_PORT="${GATEWAY_PORT:-14002}"
export GATEWAY_FALLBACK_URL="${GATEWAY_FALLBACK_URL:-http://127.0.0.1:14001}"
export GATEWAY_CATALOGUE="${GATEWAY_CATALOGUE:-$WT/apps/gateway-blood/catalogue.json}"
mkdir -p "$BENCH_ROOT/run"
cd "$BENCH_ROOT/run"
exec "${GATEWAY_BLOOD_BIN:-$WT/apps/gateway-blood/bin/gateway}"
