#!/usr/bin/env bash
# Records what the compiled TypeScript gateway does and thins it (thin.mjs) into testdata/*.json.
#   golden/generate.sh [<one of the parts below>|voices|all]     TESTDATA=<folder> writes elsewhere
# Needs `dev/stack.sh up` with the schema and the seed in it, a built apps/gateway and catalogue.json.
# Redis, provider and gateway are its own, on four ports from GOLDEN_PORT (14401) on; scratch is .context/blood/golden.
# testdata/captured/ is input that was recorded once from a running gateway and is never rewritten.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
# One part a line, each a function further down, so that two branches can add one.
parts=(
	account
	airside
	batches
	canceled
	carriers
	costs
	strays
	data
	leftovers
	messages
	source
	request
	contents
	endpoint
	failure
	answer
	anthropic
	google
	interactions
	converse
	responses
	respond
	refuse
	route
	routes
	transform
	tools
	search
	inner
	refused
	audio
	embeddings
	single
	image
	images
	video
	safety
	pictures
	videos
	realtime
	zod
	aisdk
	listing
	oauth
	mcp
	services
	decisions
	plans
	sessions
	chains
	gates
	http
	unpacker
)
if [ "${1:-all}" != all ]; then
	if [[ " ${parts[*]} " != *" $1 "* ]]; then
		echo "usage: generate.sh [${parts[*]} all]" >&2
		exit 2
	fi
	parts=("$1")
fi
mkdir -p "${TESTDATA:=$here/../testdata}"
TESTDATA="$(cd "$TESTDATA" && pwd)"

first="${GOLDEN_PORT:-14401}"
export UPSTREAM_PORT=$((first + 1))
. "$here/../dev/gateway-env.sh"
export REDIS_PORT=$first STORAGE_REDIS_PORT=$first GATEWAY_PORT=$((first + 2)) METRICS_PORT=$((first + 3))
# Without this one request in a hundred explores another route, which shows in its log row.
export EXPLORATION_RATE=0 TZ=UTC LOG_LEVEL=fatal
for port in "$first" "$UPSTREAM_PORT" "$GATEWAY_PORT" "$METRICS_PORT"; do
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

redis-server --port "$first" --bind 127.0.0.1 --save '' --appendonly no >"$scratch/redis.log" &
running=($!)
trap 'kill "${running[@]}" 2>/dev/null || true; wait' EXIT
until redis-cli -p "$first" ping >/dev/null 2>&1; do sleep 0.1; done

costs() {
	node "$here/costs/upstream.mjs" >"$scratch/upstream.log" 2>&1 &
	local provider=$!
	node "$WT/apps/gateway/dist/serve.js" >"$scratch/gateway.log" 2>&1 &
	local gateway=$!
	running+=("$provider" "$gateway")
	curl -sf --retry 60 --retry-delay 1 --retry-connrefused -o /dev/null "http://127.0.0.1:$GATEWAY_PORT/livez"
	node "$here/costs/capture-rows.mjs"
	kill "$provider" "$gateway"
	wait "$provider" "$gateway" || true
	node "$here/costs/capture-ends.mjs"
	for name in costs prices discounts rows left; do node "$here/costs/golden-$name.mjs"; done
}

canceled() {
	# Needs neither stack nor gateway, and no thinning.
	for name in prompt tokens unverified; do TESTDATA="$TESTDATA" node "$here/canceled/$name.mjs"; done
}

contents() {
	TESTDATA="$TESTDATA" node "$here/contents/bodies.mjs"
	TESTDATA="$TESTDATA" node "$here/contents/checks.mjs"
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

plans() {
	# Works without a database; the errors about it in the log are expected.
	TESTDATA="$TESTDATA" node "$here/plans/generate.mjs"
	TESTDATA="$TESTDATA" node "$here/plans/routing.mjs"
}

sessions() {
	TESTDATA="$TESTDATA" node "$here/sessions/generate.mjs"
}

source() {
	TESTDATA="$TESTDATA" node "$here/source/generate.mjs"
}

routes() {
	for name in queries smart custom; do TESTDATA="$TESTDATA" node "$here/routes/$name.mjs"; done
}

search() {
	for name in bodies answers engine loop; do
		TESTDATA="$TESTDATA" CATALOGUE="$here/../catalogue.json" node "$here/search/$name.mjs"
	done
}

inner() {
	# The bodies come first: they choose the catalogue both use.
	for name in bodies answers; do
		TESTDATA="$TESTDATA" CATALOGUE="$here/../catalogue.json" node "$here/inner/$name.mjs"
	done
}

refused() {
	TESTDATA="$TESTDATA" node "$here/refused/urls.mjs"
}

audio() {
	# requests.mjs also writes src/speech_rules.blood, and transcriptions.mjs, which reads what transcripts.mjs wrote,
	# src/transcript_rules.blood.
	for name in parts forms transcripts transcriptions requests streams answers; do TESTDATA="$TESTDATA" node "$here/audio/$name.mjs"; done
}

embeddings() {
	# Moderations as well. It also writes src/embeddings_rules.blood.
	TESTDATA="$TESTDATA" node "$here/embeddings/cases.mjs"
}

single() {
	# Rerank, OCR and search. It also writes src/single_rules.blood.
	TESTDATA="$TESTDATA" node "$here/single/cases.mjs"
}

image() {
	for name in bodies answers costs responses; do TESTDATA="$TESTDATA" node "$here/image/$name.mjs"; done
}

images() {
	# The two endpoints. It also writes src/images_rules.blood.
	TESTDATA="$TESTDATA" node "$here/images/cases.mjs"
}

decisions() {
	# /v1/decisions and /v1/systemone. It also writes src/decisions_rules.blood.
	TESTDATA="$TESTDATA" node "$here/decisions/cases.mjs"
}

safety() {
	node "$here/safety/generate.mjs"
	node "$here/safety/regexp.mjs" "$TESTDATA/regexp.json" 900
	LOG_LEVEL=fatal node "$here/safety/guardrails.mjs" "$TESTDATA/guardrails.json" 60
}

pictures() {
	# Small already.
	GOLDEN_OUT="$TESTDATA" node "$here/pictures/generate.mjs"
}

unpacker() {
	TESTDATA="$TESTDATA" node "$here/unpacker/generate.mjs"
}

video() {
	TESTDATA="$TESTDATA" node "$here/video/generate.mjs"
}

messages() {
	# schema.mjs writes src/messages_rules.blood.
	for name in schema generate; do TESTDATA="$TESTDATA" node "$here/messages/$name.mjs"; done
}

http() {
	# Node.js alone, the version that production runs.
	node "$here/http/heads.mjs" "$TESTDATA/http-heads.json"
}

zod() {
	TESTDATA="$TESTDATA" node "$here/zod/generate.mjs"
}

services() {
	# What endpoints share: who a request is for and what they may do.
	node "$here/services/queries.mjs"
	TESTDATA="$TESTDATA" node "$here/services/rules.mjs"
	# How the endpoints that build their own URL call each provider, and which key they take. Database and Redis are
	# stubbed. GOLDEN_SCALE and GOLDEN_SEED make the second try more and others.
	for name in calls errors keys; do TESTDATA="$TESTDATA" node "$here/services/$name.mjs"; done
	OWN_CALLS=1 TESTDATA="$TESTDATA" node "$here/services/keys.mjs"
	# The rows insertLog puts on the queue of the Redis above.
	TESTDATA="$TESTDATA" node "$here/services/log-rows.mjs"
	TESTDATA="$TESTDATA" node "$here/services/log-columns.mjs"
	TESTDATA="$TESTDATA" node "$here/services/purse.mjs"
}

oauth() {
	# The compiled OAuth endpoints with a made-up API key, on the Redis above.
	# Two secrets, because state sealed with an older one has to stay readable.
	GATEWAY_API_KEY_HASH_SECRET=new-secret,old-secret TESTDATA="$TESTDATA" node "$here/mcp/oauth.mjs"
}

listing() {
	# What models everybody is shown, over made-up rows; then the statements behind it, over the database.
	TESTDATA="$TESTDATA" node "$here/listing/generate.mjs"
	TESTDATA="$TESTDATA" node "$here/listing/queries.mjs"
}

mcp() {
	# Also writes src/mcp_schema.blood.
	TESTDATA="$TESTDATA" node "$here/mcp/generate.mjs"
}

aisdk() {
	# Also writes src/aisdk_schema.blood.
	TESTDATA="$TESTDATA" node "$here/aisdk/generate.mjs"
}

realtime() {
	TESTDATA="$TESTDATA" node "$here/realtime/frames.mjs"
	TESTDATA="$TESTDATA" node "$here/realtime/handshake.mjs"
	TESTDATA="$TESTDATA" node "$here/realtime/pricing.mjs"
	TESTDATA="$TESTDATA" node "$here/realtime/catalog.mjs" "$here/../catalogue.json"
	# Also writes src/realtime_secrets_schema.blood.
	TESTDATA="$TESTDATA" node "$here/realtime/gates.mjs" "$here/../catalogue.json"
}

videos() {
	# What POST /v1/videos makes of a request and of the provider's answer, and where finished videos are. Not as production,
	# which asks for the salt of hashes.
	for name in "$here"/videos/*.mjs; do NODE_ENV=development TESTDATA="$TESTDATA" node "$name"; done
}

account() {
	TESTDATA="$TESTDATA" node "$here/account/generate.mjs"
}

route() {
	for name in conversations flows; do node "$here/route/$name.mjs"; done
}

leftovers() {
	TESTDATA="$TESTDATA" node "$here/leftovers/ip.mjs"
	CATALOGUE="$here/../catalogue.json" TESTDATA="$TESTDATA" node "$here/leftovers/odd.mjs"
}

request() {
	# Small enough to need no thinning. verify.mjs then sends every ninth body through the whole gateway.
	TESTDATA="$TESTDATA" node "$here/request/generate.mjs"
	node "$here/request/verify.mjs" "${VERIFY_STEP:-9}"
}

endpoint() {
	# Stubs the database, Redis and Google. GOLDEN_SCALE and GOLDEN_SEED make it try more and others.
	node "$here/endpoint/generate.mjs"
	node "$here/endpoint/odd.mjs"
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

voices() {
	# Needs neither stack nor gateway. GOLDEN_SCALE and GOLDEN_SEED make it play more sessions and others.
	for name in realtime-voices/pricing realtime-voices/sessions realtime-openai/inputs realtime-openai/sessions; do
		TESTDATA="$TESTDATA" node "$here/$name.mjs"
	done
}

interactions() {
	# Needs the compiled TypeScript alone, and no thinning.
	TESTDATA="$TESTDATA" node "$here/interactions/generate.mjs"
}

converse() {
	GATEWAY_RATE_LIMITS_ENABLED=false node "$here/converse/generate.mjs"
}

responses() {
	GATEWAY_RATE_LIMITS_ENABLED=false node "$here/responses/generate.mjs"
}

respond() {
	# The endpoint /v1/responses. Small enough to need no thinning.
	for name in "$here"/respond/*.mjs; do TESTDATA="$TESTDATA" node "$name"; done
}

airside() {
	# Also writes src/airside_rules.blood. Needs no thinning.
	TESTDATA="$TESTDATA" node "$here/airside/generate.mjs"
	TESTDATA="$TESTDATA" node "$here/airside/calls.mjs"
}

chains() {
	TESTDATA="$TESTDATA" node "$here/chains/prompts.mjs"
}

batches() {
	# Also writes src/batch_rules.blood. Needs no thinning.
	TESTDATA="$TESTDATA" node "$here/batches/generate.mjs"
}

strays() {
	# Needs the compiled TypeScript alone, and no thinning.
	LOG_LEVEL=fatal TESTDATA="$TESTDATA" node "$here/strays/generate.mjs"
}

carriers() {
	# Reads catalogue.json, which has to be of the same day. Needs no thinning.
	KEEP=3 EACH=1 WILD=1500 SEED=33 APIS=null,openai-chat-completions,openai-responses,google-vertex,anthropic-messages,odd-format LOG_LEVEL=fatal TESTDATA="$TESTDATA" node "$here/carriers/generate.mjs"
}

gates() {
	# Needs neither stack nor gateway, and no thinning.
	GOLDEN_OUT="$TESTDATA" LOG_LEVEL=fatal node "$here/gates/gates.mjs"
}

tls() {
	# The conversations are recorded anew with other certificates, so this part is not in the list above.
	TESTDATA="$TESTDATA" node "$here/tls/mlkem.mjs"
	probe="$(mktemp -d)/probe"
	"$here/../dev/tls/build.sh" "$probe"
	node "$here/../dev/tls/check.mjs" "$probe" --record "$TESTDATA/tls-sessions.json"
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
	redis-cli -p "$first" flushall >/dev/null
	"$part"
done
node "$here/thin.mjs" "$GOLDEN_OUT" "$TESTDATA"
