#!/usr/bin/env bash
# Records what the compiled TypeScript gateway does and thins it (thin.mjs) into testdata/*.json.
#   golden/generate.sh [costs|data|source|request|endpoint|failure|answer|anthropic|google|converse|responses|refuse|route|transform|tools|video|all]     TESTDATA=<folder> writes elsewhere
# Needs `dev/stack.sh up` with the schema and the seed in it, a built apps/gateway and catalogue.json.
# Redis, provider and gateway are its own (ports 14401-14404); scratch is .context/blood/golden.
# testdata/captured/ is input that was recorded once from a running gateway and is never rewritten.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
case "${1:-all}" in
all) parts=(costs data source request endpoint failure answer anthropic google converse responses refuse route transform tools video) ;;
costs | data | source | request | endpoint | failure | answer | anthropic | google | converse | responses | refuse | route | transform | tools | video) parts=("$1") ;;
*)
	echo "usage: generate.sh [costs|data|source|request|endpoint|failure|answer|anthropic|google|converse|responses|refuse|route|transform|tools|video|all]" >&2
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
	node "$here/costs/capture-ends.mjs"
	for name in costs prices discounts rows left; do node "$here/costs/golden-$name.mjs"; done
}

data() {
	# audit.mjs reads the cache keys queries.mjs wrote.
	for name in queries limits audit settings; do node "$here/data/$name.mjs"; done
}

refuse() {
	# schema.mjs also writes src/request_schema.blood. capture.mjs starts gateways of its own. Their output is
	# thinned apart, because the raw answers are kept as they are.
	local full="$scratch/refuse"
	mkdir -p "$full"
	for name in schema budgets capture; do GOLDEN_OUT="$full" node "$here/refuse/$name.mjs"; done
	node "$here/refuse/thin.mjs" "$full" "$TESTDATA"
}

source() {
	TESTDATA="$TESTDATA" node "$here/source/generate.mjs"
}

video() {
	TESTDATA="$TESTDATA" node "$here/video/generate.mjs"
}

route() {
	for name in conversations flows; do node "$here/route/$name.mjs"; done
}

request() {
	# Small enough to need no thinning. verify.mjs then sends every ninth body through the whole gateway.
	TESTDATA="$TESTDATA" node "$here/request/generate.mjs"
	node "$here/request/verify.mjs" "${VERIFY_STEP:-9}"
}

endpoint() {
	# Stubs the database, Redis and Google. GOLDEN_SCALE and GOLDEN_SEED make it try more and others.
	node "$here/endpoint/generate.mjs"
}

failure() {
	# Takes the tenants parity/lib/seed.mjs makes.
	for name in classify answers; do node "$here/failure/$name.mjs"; done
}

anthropic() {
	# scenes.mjs stops when the whole gateway sends another body than bodies.mjs wrote down.
	node "$here/anthropic/bodies.mjs" "$GOLDEN_OUT"
	node "$here/anthropic/scenes.mjs" "$GOLDEN_OUT"
}

google() {
	GATEWAY_RATE_LIMITS_ENABLED=false node "$here/google/generate.mjs"
}

converse() {
	GATEWAY_RATE_LIMITS_ENABLED=false node "$here/converse/generate.mjs"
}

responses() {
	GATEWAY_RATE_LIMITS_ENABLED=false node "$here/responses/generate.mjs"
}

answer() {
	# Every way of reading times every answer: about five minutes.
	GATEWAY_RATE_LIMITS_ENABLED=false LOG_LEVEL=fatal node "$here/answer/generate.mjs"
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
