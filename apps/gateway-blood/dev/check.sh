#!/usr/bin/env bash
# Runs one of the checks beside this file against bin/gateway, with a Redis of its own.
#   check.sh chaos [--seconds 30] [--clients 48] [--seed 1] [--redis-restarts] [--reactors 1]
#   check.sh broken-stream | client-leaves | connections | downloads | hand-over | refused-rows | shutdown | tls
# The isolated Postgres (stack.sh up) and a built apps/gateway have to be there.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
. "$here/gateway-env.sh"
name="${1:?which check?}"
shift
export SCRATCH="$BENCH_ROOT/checks/$name" BLOOD_BIN="${GATEWAY_BLOOD_BIN:-$WT/apps/gateway-blood/bin/gateway}"
export REDIS_PORT=14259 STORAGE_REDIS_PORT=14259
# Otherwise one request in a hundred is routed at random, which shows in its log row.
export EXPLORATION_RATE=0
mkdir -p "$SCRATCH"
redis-server --port 14259 --bind 127.0.0.1 --save "" --appendonly no --dir "$SCRATCH" >/dev/null &
redis=$!
trap 'kill $redis && wait $redis' EXIT
sleep 0.4
node "$here/checks/$name.mjs" "$@"
