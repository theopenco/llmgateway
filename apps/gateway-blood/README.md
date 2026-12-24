# Gateway core in Blood

`POST /v1/chat/completions` of `apps/gateway`, ported to [Blood](https://github.com/anomalyco/blood). It
stands in front of the TypeScript gateway, serves ordinary chats itself and passes everything else on
untouched, so clients cannot tell which one answered.

This is an experiment to measure. Blood is pre-alpha, its TLS is unaudited, and its authors say not to use
it in production yet.

## What it serves

- Chats, streamed or not, for providers that speak plain OpenAI chat completions: text, reasoning
  output, function tools. The model has to be named `provider/model`.
- Pay-as-you-go organizations in credits or hybrid mode, with rate limits, in-flight slots, spend caps
  and spend holds.
- `GET /livez`.

Everything else goes to `GATEWAY_FALLBACK_URL` byte for byte: other endpoints, other parameters, images,
model aliases and automatic routing, provider keys of an organization, IAM rules, guardrails, every
refusal, and every answer from a provider that only TypeScript knows how to handle. A request can still be
handed over after the provider failed, until the client has been sent its first byte; it then reaches the
provider twice.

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
threads of their own (`pg_lane`). A request is a `flight`; `chat` moves it from step to step, where
TypeScript has an `await`, and `fallback` hands it over.

The rest is pure and tested on its own: `chat_request`, `completion` and `stream` translate, `route`,
`limits`, `spend`, `costs` and `discounts` decide, `queries` and `rows` speak to the shared query cache,
`log_entry` writes the row the worker reads.

A trap ends the whole process, not one request, so nothing indexes into data from the network unchecked.

## How we know it matches

- `blood test` replays recorded answers of the compiled TypeScript (`testdata/`, written by
  `golden/generate.sh`).
- `parity/` sends the same requests to both gateways and compares responses, provider requests, log rows,
  Redis commands and what is left in Redis.
- `bench/` measures both and only counts runs in which they did the same work.

## Not ported

- Prometheus metrics, trace export and PostHog events.
- The response head of a stream is sent with its first event, or after 15 seconds; TypeScript sends it
  at once.
- Provider responses are asked for uncompressed.
- The stale copies of cached queries (`swr:v2:*`) are kept in a format of their own, so an outage of
  Postgres is bridged by what each gateway saw itself.
