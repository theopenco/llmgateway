#!/usr/bin/env bash
# Records what the compiled TypeScript gateway does and thins it (thin.mjs) into testdata/*.json.
#   golden/generate.sh [costs|data|route|transform|tools|all]     TESTDATA=<folder> writes elsewhere
# Needs `dev/stack.sh up` with the schema and the seed in it, a built apps/gateway and catalogue.json.
# Redis, provider and gateway are its own (ports 14401-14404); scratch is .context/blood/golden.
# testdata/captured/ is input that was recorded once from a running gateway and is never rewritten.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
case "${1:-all}" in
all) parts=(costs data route transform tools) ;;
costs | data | route | transform | tools) parts=("$1") ;;
*)
	echo "usage: generate.sh [costs|data|route|transform|tools|all]" >&2
	exit 2
	;;
esac
mkdir -p "${TESTDATA:=$here/../testdata}"
TESTDATA="$(cd "$TESTDATA" && pwd)"

export UPSTREAM_PORT=14402
. "$here/../dev/gateway-env.sh"
export REDIS_PORT=14401 STORAGE_REDIS_PORT=14401 GATEWAY_PORT=14403 METRICS_PORT=14404
# Without this one request in a hundred explores another route, which shows in its log row.
export EXPLORATION_RATE=0 TZ=UTC LOG_LEVEL=fatal
for port in 14401 14402 14403 14404; do
	if nc -z 127.0.0.1 "$port" 2>/dev/null; then
		echo "port $port is in use" >&2
		exit 1
	fi
done

scratch="$BENCH_ROOT/golden"
export GOLDEN_OUT="$scratch/full"
rm -rf "$scratch"
# The gateway starts in an empty folder, so its dotenv finds nothing to load.
mkdir -p "$GOLDEN_OUT" "$scratch/run"
cd "$scratch/run"

redis-server --port 14401 --bind 127.0.0.1 --save '' --appendonly no >"$scratch/redis.log" &
running=($!)
trap 'kill "${running[@]}" 2>/dev/null || true; wait' EXIT
until redis-cli -p 14401 ping >/dev/null 2>&1; do sleep 0.1; done

costs() {
	node "$here/costs/upstream.mjs" >"$scratch/upstream.log" 2>&1 &
	local provider=$!
	node "$WT/apps/gateway/dist/serve.js" >"$scratch/gateway.log" 2>&1 &
	local gateway=$!
	running+=("$provider" "$gateway")
	curl -sf --retry 60 --retry-delay 1 --retry-connrefused -o /dev/null http://127.0.0.1:14403/livez
	node "$here/costs/capture-rows.mjs"
	kill "$provider" "$gateway"
	wait "$provider" "$gateway" || true
	for name in costs discounts rows; do node "$here/costs/golden-$name.mjs"; done
}

data() {
	# audit.mjs reads the cache keys queries.mjs wrote.
	for name in queries limits audit; do node "$here/data/$name.mjs"; done
}

route() {
	node "$here/route/generate.mjs"
	node "$here/route/record.mjs"
}

transform() {
	GATEWAY_RATE_LIMITS_ENABLED=false node "$here/transform/generate.mjs" "$@"
}

tools() {
	transform tools
}

for part in "${parts[@]}"; do
	redis-cli -p 14401 flushall >/dev/null
	"$part"
done
node "$here/thin.mjs" "$GOLDEN_OUT" "$TESTDATA"
