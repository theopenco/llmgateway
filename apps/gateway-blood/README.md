# Gateway core in Blood

`POST /v1/chat/completions` and the download of videos of `apps/gateway`, ported to
[Blood](https://github.com/anomalyco/blood). It stands in front of the TypeScript gateway, serves ordinary chats and
downloads itself and passes everything else on untouched, so clients cannot tell which one answered.

This is an experiment to measure. Blood is pre-alpha, its TLS is unaudited, and its authors say not to use
it in production yet.

## What it serves

- Chats, streamed or not: text, function tools, reasoning with its signed and encrypted parts, JSON
  output, prompt caching. On 428 of the 460 active text deployments in the catalogue, and on three more
  when they are streamed, over the five APIs their providers speak: Chat Completions, Responses,
  Anthropic Messages, Google generateContent and Bedrock Converse.
- Chats with the Gemini models that answer with images, on Google AI Studio and Vertex, streamed or not. They take a
  slot of the organization's image budget as well.
- `GET /v1/videos/{id}/content`: finished videos that OpenAI, xAI, Meta or Google AI Studio keep, and those a provider
  gave a URL for. The bytes go from one socket to the other, with ranges, and the download is counted.
- Every way to name a model: `provider/model`, with a region, the model alone, an alias, `auto`. Routing
  weighs price, uptime, throughput, latency, rate caps, IAM rules, sessions and conversations.
- Credits, hybrid and API-key projects, with the platform's keys from the environment or the database and
  the organization's own ones. Another key and then another provider take over when one fails.
- Rate limits, in-flight slots, spend caps, spend holds, budgets of members, teams, projects and keys, and
  every refusal with the row it leaves in the log.
- `GET /livez`.

Everything else goes to `GATEWAY_FALLBACK_URL` byte for byte:

- Every other endpoint, and WebSockets.
- A download that is not plain: a refusal, a video in a bucket or a draft of one, a member with a budget, a rule about
  addresses, and all while videos are screened or their hashes stored.
- In a chat: images, audio and documents sent in, `image_config`, web search, several choices, the flex and priority tiers, model
  chains, managed prompts, price ceilings, plugins, `no_reasoning`, `free_models_only`, `reasoning.mode`.
- `smart`, dynamic routes, custom providers, free models, models that need an enterprise licence,
  listings of carriers, Perplexity, and Novita, which has no TLS 1.3.
- Projects with the response cache on. Organizations with a coding or chat plan, guardrails, a content
  filter or another enterprise feature, and all on the enterprise plan where a licence is set, because only
  TypeScript can check that. Sessions of end users.
- Chats that answer with images while image safety is on or image hashes are stored, and on the hosted service those of
  organizations that are new or have spent little, whose prompts TypeScript moderates.
- A key of the organization's with a base URL of its own: TypeScript checks every address it connects to.
- A chat for a named region whose provider is down or at its limit, once another provider takes over.
- Requests with an `Origin`, `x-debug` or `x-force-trace`, with a compressed body, without a content type, or
  with a header twice or outside ASCII that Blood would have to read. Bodies over 32 MB, that are no UTF-8, name
  a key twice, or nest deeper than 128 levels. A connection on which something comes that is no request.
- Everything while Redis is away.

A request can still be handed over after the provider was called, until the client has been sent its first
event; it then reaches the provider twice. The client of a stream only sees that it goes on. The first call
is in no log row and not in the row's `routing`, so what the log says about a provider's uptime leaves its
failure out. Once a failed attempt is in the log it is too late to hand over: an answer only TypeScript can
read is then another failure, and a key of the platform's from the database that only TypeScript can use, such
as one for Vertex without a project, is passed over. A stream that has begun and then brings what nobody asked for: the
results of a search, a second candidate from Google, or a tool call without an id from Anthropic or Bedrock,
ends as a failure too.

`scripts/export-catalogue.mjs` decides which models qualify. It calls the compiled TypeScript to learn
what each provider is sent and leaves out every mapping with a property the port does not know, so a
new catalogue field turns a model off here instead of breaking it.

## Run it

Needs macOS or Linux (there with Clang 16 or newer), Blood 0.0.23, and `apps/gateway` built. The target
`gateway-blood` of `infra/split.dockerfile` builds an image.

```sh
node scripts/export-catalogue.mjs              # writes catalogue.json from packages/models
blood build gateway.main -o bin/gateway
GATEWAY_FALLBACK_URL=http://localhost:4001 GATEWAY_PORT=4011 bin/gateway
```

It reads the variables of the TypeScript gateway, but no `.env` file. If one of them asks for something that
is not ported (a content filter, EU mode, debug mode, CORS, limits for key checks, a number like `1e3`, …), it
says so at start and passes every request on. `node scripts/check-hosts.mjs` finds providers it cannot shake hands with.

| Variable               | Default          | Meaning                                                                         |
| ---------------------- | ---------------- | ------------------------------------------------------------------------------- |
| `GATEWAY_FALLBACK_URL` | none             | The TypeScript gateway; without it, requests it would get are answered with 501 |
| `GATEWAY_CATALOGUE`    | `catalogue.json` | The exported catalogue                                                          |
| `GATEWAY_REACTORS`     | 1                | Event loops, one thread each                                                    |
| `GATEWAY_DEBUG_PATH`   | off              | `1` adds `x-gateway-path: blood` or `deferred` to answers                       |

## How it is built

Each reactor (`server`) owns its client connections, one pipelined Redis connection (`redis_mux`) and its
provider links (`upstream`, `secure` for TLS), and never blocks. Postgres queries and DNS lookups go to
threads of their own (`pg_lane`). A request is a `flight`, and `fallback` hands it over. Commands for Redis
are kept until they are answered, so a lost connection loses no log row, charge or reservation.

`chat` moves a request from step to step, where TypeScript has an `await`. The steps are in the file of what
they are about: `chat` finds out who is calling, `choice` picks the provider, `purse` finds what pays for it,
`attempt` calls the provider and tries again, `ending` bills, logs and refuses. `image_slot` holds the second slot of
a chat that answers with images. `video` is the same for a download, with `video_source` for where the file is.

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

- Prometheus metrics, trace export, PostHog events and the list of provider keys a process holds are not
  ported. Of the process log only the line about a refused key is.
- Providers are asked over HTTP/1.1 and TLS 1.3, for uncompressed responses.
- A request starts once its body is complete. TypeScript counts it against the rate limit as soon as its head
  is there, and logs it when its client leaves during the upload.
- A stream is over with `[DONE]`. TypeScript reads on, and makes an unbilled error of a connection that
  breaks after it.
- A stream whose provider counts in fractions, negative numbers or text is billed with whole numbers.
- Half a character, which a provider can leave at the end of a cut text, is U+FFFD in the log row, in JSON that
  had to be mended and in what a client is told of an error. The worker makes the same of it when it stores the row.
- Google gives its tool calls no ids. TypeScript makes them from the clock, so that two calls of one function that
  arrive in the same millisecond of a stream become one in its log and in its estimate of the tokens. Here they stay two.
- Tool arguments a provider sends in pieces that are numbers are joined, not added up.
- An event of a stream that nests deeper than 128 levels ends it as a failure.
- Paths are compared as they are written. `/v1/%63hat/completions` goes to TypeScript, and does not count
  against `GATEWAY_MAX_INFLIGHT_REQUESTS` here.
- A download its client gives up at once does not count when it is one that goes to TypeScript.
- While DNS does not answer, a provider is called at the addresses it had last. TypeScript fails the attempt.
- A query that Postgres has not answered after eight seconds counts as failed: the request goes on with a stale
  copy or goes to TypeScript. A request waits a minute for a Redis that is connected and does not answer.
- The stale copies of cached queries (`swr:v2:*`) are kept in a format of their own, so an outage of
  Postgres is bridged by what each gateway saw itself.
- Log rows and counts wait for Redis however long it is away, as long as they fit into 256 MB, after a stop
  signal about ten seconds longer than the grace period. TypeScript gives up after ten seconds.
- Requests a client sends without waiting for the answer to the one before run one after the other. Node.js runs
  them all at once.
- With several reactors the limit `GATEWAY_MAX_INFLIGHT_REQUESTS` can be passed by requests that arrive at the
  same moment in different ones.
- Budget periods are those of UTC, not of the process's time zone.
- A process that is stopping says `Connection: close`. It passes no WebSocket on any more, and cuts those that
  outlast `REALTIME_SHUTDOWN_GRACE_PERIOD_MS` without a close frame.
- A 421 from a provider is a failure like others. `fetch` would ask once more on a new connection first.
- A client that asks for `Connection: close` gets it for a stream too. TypeScript says `keep-alive` there.
- A request that does not arrive in time gets its 408 within a second. Node.js looks only every 30 seconds.
