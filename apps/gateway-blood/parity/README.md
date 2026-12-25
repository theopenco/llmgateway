# Parity harness

Sends the same raw HTTP requests to two gateways and compares everything they do: the response, the
request each sends to the provider, the log row, the Redis commands and what is left in Redis. Slot A
is the TypeScript gateway, slot B the Blood port.

## Run it

The isolated Postgres has to be up (`apps/gateway-blood/dev/stack.sh up`) and `apps/gateway` built.

```sh
cd apps/gateway-blood/parity
node parity.mjs --start --shards 3                 # TypeScript against Blood, everything
node parity.mjs --start --only retry/              # one group, or any part of a name
node parity.mjs --start --only chat/ --cold        # one cache state
node parity.mjs --start --env openai               # the cases that need OpenAI only
node parity.mjs --start --shards 3 --sides ts,ts   # the control: must be empty
node parity.mjs --selftest                         # injected faults must be caught
node parity.mjs --start --explore                  # route exploration on every request
node parity.mjs --start --slow                     # production timeouts: the keep-alive comment
node parity.mjs --list
```

`--start` launches two Redis servers, the scripted provider and the gateways from `dev/*-gateway.sh`,
and stops them again; `portsOf` in `lib/stack.mjs` has the ports. The scripts are copied so that only
the ports, the database, the provider keys, two timeouts and `EXPLORATION_RATE` change. The gateways
run in a sandbox that only reaches localhost. Logs are in `.context/blood/parity/logs/`.

Every run copies the shared database `db` to one of its own (`parity_1` …), without the statistics, and
writes its tenants, rate limits and routing metrics there. Nobody else sees them.

`--shards n` splits the cases over n processes with ports and a database each, up to 5, and joins
their reports; failures are printed as they happen, the rest is in `logs/shard-<i>.txt`. One shard is
four processes that work (six with Blood), so take three on a free machine with ten cores.
`--shard i/n` runs one part by itself. A second run of the same shard waits for the first.

The Blood side runs a copy of `bin/gateway` with `bin/catalogue.json`, or `catalogue.json` where that is
missing, taken when the run starts, so a rebuild does not disturb it. The report names both by hash.
`GATEWAY_BLOOD_BIN` and `GATEWAY_CATALOGUE` point somewhere else.

## Providers

A case says with `env` which providers its gateways are started with. The harness runs the cases of one
environment after the other and restarts both gateways in between.

- `openai`: one provider, whose base URL is the scripted provider. The cases about HTTP, text, caches
  and tenants.
- `all`: every provider of the catalogue with a made-up key and, wherever that is possible, no base URL,
  so a gateway has to know the real hosts. Google's service accounts sign with a key pair made for the run.
- `keys`: the same with two keys per provider.

Nothing leaves the machine. In the TypeScript gateway `lib/preload.mjs` swaps the socket of every
connection to another host; the gateway writes the same bytes it would write to the provider. Blood gets
`GATEWAY_PROVIDER_PROXY` and sends the whole URL in the request line. `lib/upstream.mjs` turns both into
scheme, host and path, which are compared with the headers and the body. The exchange of a service
account for an access token is compared as well, with the signed statement opened and its signature
checked.

The scripted provider answers in the API it is asked in (`lib/formats.mjs`): Chat Completions with the
habits of some hosts, Anthropic Messages, Google generateContent, OpenAI Responses, Bedrock Converse
with its binary event stream. `speak`, `fail` and `failInside` take a neutral description and
word it for that API.

To compare gateways that already run, pass `--a <url> --b <url>`. They must use Redis 15379 and 15479
(`--redis-port` changes the first, the second is 100 higher) and a provider on 14999
(`--upstream-port`), where the harness has to be the only listener. **Both Redis servers are flushed**
and nothing else may use them. The timeout cases need the short timeouts, and
the harness asks for a restart after the cases that make a gateway distrust its credential. Only the
`openai` cases run unless `--env all` says that the gateways hold every key and send what goes to
providers to the upstream port. The tenants go into the shared database.

The exit code is 1 when anything differs. `.context/blood/parity/report.json` has every comparison.
`PARITY_CONTEXT=1000` shows whole command lists instead of the lines around a difference.

## Reading the table

One line per case and cache state:

- `cold`: both Redis servers were empty, so Postgres is read and the caches are filled.
- `warm`: each gateway finds the caches it wrote itself, without rate limits, spend or log rows.
- `cross`: each gateway finds the caches the other one wrote.
- `changed`: caches are filled, then a row changes and its table is invalidated, or the first request
  has used up a limit.

`path` is what the Blood gateway says about itself: `blood` or `deferred` to TypeScript. `trips A/B`
is the number of times each gateway came to Redis (socket reads, so a batch counts once). It is
information, not a verdict: batching depends on timing.

`ok~order` in the Redis column means the commands were the same but came in another order that changes
nothing. Two things may move:

- Cached reads (`mget` and `get` of `drizzle:cache:*`) with nothing but such reads between them. A read
  has no side effect. One that is missing, doubled or goes to another key is still a failure.
- When something was filled, the cache traffic of different keys, and the questions how much is left of
  a provider's limit. TypeScript starts those lookups together, so the order depends on which Postgres
  answer lands first.

Limits, spend, holds and the log push keep their places. `(attempt n)` means the only difference was the
order of the same commands, or one second in the time until a limit ends, and that both sides agreed when
the case ran again; TypeScript races with itself when it releases the in-flight slot.

At the end there is a table per group: cases, comparisons, served by Blood, deferred, failed, and the
statuses TypeScript answered with. `report.json` has it as `byGroup`, and with every comparison the
addresses TypeScript called (`asked`). `the case does not test what it says` means TypeScript did not
answer with the status the case expects: the case is wrong, not the port.

## What is not compared literally

`lib/normalise.mjs` replaces generated ids and times and explains when. An id has to stand where an
id belongs, have the right format, and be the same everywhere in that run. A time has to lie inside
the run or at a known distance from it. Durations have to be whole milliseconds that fit the run.

One rule needs memory: a process skips writing the stale mirror of a cached query (`swr:v2:*`) when it
checked that key in the last 5 seconds. A missing mirror write is excused only when that side did so,
and the side that wrote had waited; `excusedMirrors` in the report counts them. Cases marked `strict`
wait the 5 seconds out first, and `--strict` does that for all of them.

A difference you decide to live with goes into `accepted.json`, with a reason:

```json
[
  {
    "case": "http/garbage-request",
    "area": "response",
    "path": "header\\.Connection",
    "b": "\\(absent\\)",
    "reason": "Why this is fine."
  }
]
```

`case`, `path`, `a` and `b` are regular expressions that must match completely; `"served": "blood"` or
`"deferred"` limits a rule to requests answered that way. Rules that match
nothing are printed at the end.

## Add a case

Cases are calls in the files of `corpus/`; the comment in `corpus.mjs` lists the options, `lib/cases.mjs`
has the builders, `lib/answers.mjs` and `lib/formats.mjs` what the provider can answer, `lib/seed.mjs`
the tenants and `lib/metrics.mjs` the history providers are scored by. Ordinary cases rotate over 24
tenants of four account ages, because the trust tier decides limits, spend holds and filter levels.

| groups                                                 | file           | about                                       |
| ------------------------------------------------------ | -------------- | ------------------------------------------- |
| `chat` `text` `params` `http` `upstream` …             | `openai.mjs`   | requests and answers, one provider          |
| `route/<provider>/<model>`                             | `routes.mjs`   | every active text route, plain and streamed |
| `format` `params/<parameter>/<api>` `tools` `filtered` | `wires.mjs`    | every API, and hosts with their own habits  |
| `name` `auto`                                          | `names.mjs`    | names, aliases, regions, scoring            |
| `mode` `iam` `limits`                                  | `tenants.mjs`  | own keys, access rules, provider limits     |
| `managed`                                              | `managed.mjs`  | the platform's keys in the database         |
| `refusal`                                              | `refusals.mjs` | what a model lacks, budgets, bad bodies     |
| `retry`                                                | `retries.mjs`  | the next provider, the next key, nobody     |
| `held`                                                 | `held.mjs`     | errors before the client can read anything  |
| `images` `images-deferred`                             | `images.mjs`   | Gemini models that answer with images       |
| `video`                                                | `videos.mjs`   | downloads of finished videos                |

Models and prices come from `packages/models/dist`, so a new model gets its cases by itself. `FOUR` is
the first model with four interchangeable providers, `MANY` the one with the most.

## Not covered

- Queries sent to Postgres: only their results, through the cache entries they fill.
- Traces, metrics and process logs.
- Chunk boundaries of a streamed response, and which TCP packet a header came in.
- Concurrent requests: cases run one at a time.
- A run across midnight UTC, when the daily spend key changes between the two sides, and a case that
  meets the minute a provider's peak price begins.
- TLS and HTTP/2 towards providers: both sides talk plain HTTP/1.1 to the scripted one. TypeScript
  offers HTTP/2 to real hosts.
- One provider refusing connections while the others answer: Blood reaches all of them through one
  address. A provider that drops the connection after the request is covered, and so is a refused
  connection of all of them.
- Models for enterprises (`enterpriseOnly`): they need a signed licence, so only the refusal is compared.
- `auto` and aliases that depend on Airside listings, and Google keys of customers that are service
  accounts.
