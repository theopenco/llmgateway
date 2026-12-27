#!/usr/bin/env bash
# Starts the Blood gateway with the same environment as ts-gateway.sh.
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/gateway-env.sh"
export GATEWAY_PORT="${GATEWAY_PORT:-14002}"
export METRICS_PORT="${METRICS_PORT:-19091}"
export GATEWAY_CATALOGUE="${GATEWAY_CATALOGUE:-$WT/apps/gateway-blood/catalogue.json}"
mkdir -p "$BENCH_ROOT/run"
cd "$BENCH_ROOT/run"
exec "${GATEWAY_BLOOD_BIN:-$WT/apps/gateway-blood/bin/gateway}"
