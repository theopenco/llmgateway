#!/usr/bin/env bash
# Starts the TypeScript gateway exactly as its production `start` script does, from an empty
# directory so dotenv finds nothing to load.
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/gateway-env.sh"
export GATEWAY_PORT="${GATEWAY_PORT:-14001}"
export METRICS_PORT="${METRICS_PORT:-19090}"
mkdir -p "$BENCH_ROOT/run"
cd "$BENCH_ROOT/run"
exec node --enable-source-maps ${NODE_EXTRA:-} "$WT/apps/gateway/dist/serve.js"
