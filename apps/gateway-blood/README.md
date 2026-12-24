# Gateway core in Blood

`POST /v1/chat/completions` of `apps/gateway`, ported to [Blood](https://github.com/anomalyco/blood). It
stands in front of the TypeScript gateway, serves ordinary chats itself and passes everything else on
untouched, so clients cannot tell which one answered.

This is an experiment to measure. Blood is pre-alpha, its TLS is unaudited, and its authors say not to use
it in production yet.

## What it serves

- Chats, streamed or not: text, function tools, reasoning with its signed and encrypted parts, JSON
  output, prompt caching. On 452 of the 459 active text deployments in the catalogue, over the five APIs
  their providers speak: Chat Completions, Responses, Anthropic Messages, Google generateContent and
  Bedrock Converse.
- Every way to name a model: `provider/model`, with a region, the model alone, an alias, `auto`. Routing
  weighs price, uptime, throughput, latency, rate caps, IAM rules, sessions and conversations.
- Credits, hybrid and API-key projects, with the platform's keys from the environment or the database and
  the organization's own ones. Another key and then another provider take over when one fails.
- Rate limits, in-flight slots, spend caps, spend holds, budgets of members, teams, projects and keys, and
  every refusal with the row it leaves in the log.
- `GET /livez`.

Everything else goes to `GATEWAY_FALLBACK_URL` byte for byte:

- Every other endpoint.
- In a chat: images, audio and documents, web search, several choices, the flex and priority tiers, model
  chains, managed prompts, price ceilings, plugins.
- `smart`, dynamic routes, custom providers, free models, listings of carriers, Perplexity.
- Projects with the response cache on. Organizations with a coding or chat plan, guardrails, a content
  filter or another enterprise feature. Sessions of end users.
- A key of the organization's with a base URL of its own: TypeScript checks every address it connects to.

A request can still be handed over after the provider was called, until the client has been sent its first
event; it then reaches the provider twice. The client of a stream only sees that it goes on.

`scripts/export-catalogue.mjs` decides which models qualify. It calls the compiled TypeScript to learn
what each provider is sent and leaves out every mapping with a property the port does not know, so a
new catalogue field turns a model off here instead of breaking it.

## Run it

Needs macOS or Linux, Blood 0.0.21, and `apps/gateway` built.

```sh
node scripts/export-catalogue.mjs              # writes catalogue.json from packages/models
blood build gateway.main -o bin/gateway
GATEWAY_FALLBACK_URL=http://localhost:4001 GATEWAY_PORT=4011 bin/gateway
```

It reads the variables of the TypeScript gateway. If one of them asks for something that is not ported
(a content filter, EU mode, debug mode, …), it says so at start and passes every request on.

| Variable               | Default          | Meaning                                                                         |
| ---------------------- | ---------------- | ------------------------------------------------------------------------------- |
| `GATEWAY_FALLBACK_URL` | none             | The TypeScript gateway; without it, requests it would get are answered with 501 |
| `GATEWAY_CATALOGUE`    | `catalogue.json` | The exported catalogue                                                          |
| `GATEWAY_REACTORS`     | 1                | Event loops, one thread each                                                    |
| `GATEWAY_DEBUG_PATH`   | off              | `1` adds `x-gateway-path: blood` or `deferred` to answers                       |

## How it is built

Each reactor (`server`) owns its client connections, one pipelined Redis connection (`redis_mux`) and its
provider links (`upstream`, `secure` for TLS), and never blocks. Postgres queries and DNS lookups go to
threads of their own (`pg_lane`). A request is a `flight`, and `fallback` hands it over.

`chat` moves a request from step to step, where TypeScript has an `await`. The steps are in the file of what
they are about: `chat` finds out who is calling, `choice` picks the provider, `purse` finds what pays for it,
`attempt` calls the provider and tries again, `ending` bills, logs and refuses.

The rest is pure and tested on its own:

- What is said to a provider and what it says back: `chat_request` and `chat_body`, `completion`, `stream`,
  and `responses`, `anthropic`, `google` and `converse` for the other APIs, behind `wire`.
- Decisions: `names`, `iam`, `caps`, `scores`, `choose`, `credentials`, `endpoint`, `retry`, `limits`,
  `budget`, `spend`, `costs`, `discounts`, `source`.
- The shared query cache: `queries` and `rows`. The log: `log_entry`, `refuse` and `failure`.

A trap ends the whole process, not one request, so nothing indexes into data from the network unchecked.

## How we know it matches

- `blood test` replays recorded answers of the compiled TypeScript (`testdata/`, written by
  `golden/generate.sh`).
- `parity/` sends the same requests to both gateways and compares responses, provider requests, log rows,
  Redis commands and what is left in Redis.
- `bench/` measures both and only counts runs in which they did the same work.

## What differs

- Prometheus metrics, trace export and PostHog events are not ported.
- Provider responses are asked for uncompressed.
- A request starts once its body is complete. TypeScript counts it against the rate limit as soon as its head
  is there.
- The stale copies of cached queries (`swr:v2:*`) are kept in a format of their own, so an outage of
  Postgres is bridged by what each gateway saw itself.
