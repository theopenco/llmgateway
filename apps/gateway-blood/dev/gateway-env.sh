# Shared by both gateways so they run with identical configuration. No real credentials.
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/stackvars.sh"
export NODE_ENV=production
export GATEWAY_API_KEY_HASH_SECRET=llmgateway-dev-api-key-hash-secret
export CLIENT_IP_HEADER=x-forwarded-for
export LLM_OPENAI_API_KEY=sk-bench-upstream-not-a-real-key
export LLM_OPENAI_BASE_URL="http://127.0.0.1:${UPSTREAM_PORT:-14999}"
export ALLOW_INSECURE_PROVIDER_URLS=true
export ALLOW_PROVIDER_BASE_URL_OVERRIDE=true
export HOSTED=true
export PAID_MODE=true
