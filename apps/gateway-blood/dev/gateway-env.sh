# Shared by both gateways so they run with identical configuration. No real credentials.
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/stackvars.sh"
export NODE_ENV=production
# As in production. Node.js hands dates to Postgres in the time of the machine, which columns without a zone take as it is.
export TZ=UTC
export GATEWAY_API_KEY_HASH_SECRET=llmgateway-dev-api-key-hash-secret
export CLIENT_IP_HEADER=x-forwarded-for
export LLM_OPENAI_API_KEY=sk-bench-upstream-not-a-real-key
export LLM_OPENAI_BASE_URL="http://127.0.0.1:${UPSTREAM_PORT:-14999}"
export LLM_CONTENT_FILTER_INTERNAL_URL="http://127.0.0.1:${UPSTREAM_PORT:-14999}/classifier/"
export ALLOW_INSECURE_PROVIDER_URLS=true
export ALLOW_PROVIDER_BASE_URL_OVERRIDE=true
export HOSTED=true
export PAID_MODE=true
# Small enough to be reached and waited out by the comparison.
export IMAGE_SIZE_LIMIT_FREE_MB=1
export IMAGE_FETCH_TIMEOUT_MS=1500
