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
four processes that work, so take three on a free machine with ten cores.
`--shard i/n` runs one part by itself. A second run of the same shard waits for the first.

The Blood side runs a copy of `bin/gateway` with `bin/catalogue.json`, or `catalogue.json` where that is
missing, and the `tokens.bin` beside that, taken when the run starts, so a rebuild does not disturb it. The report names both by hash.
`GATEWAY_BLOOD_BIN` and `GATEWAY_CATALOGUE` point somewhere else.

In a checkout that holds only this package, `PARITY_WORKTREE` names one with the built TypeScript, `PARITY_SCRATCH` a
folder for logs, and `PARITY_SLOT` (1 to 20) gives the run a thousand ports and databases of its own. They are copies of the
database `db`, or of the one `PARITY_DATABASE` names, for TypeScript with migrations that one lacks.

`realtime.mjs` plays whole sessions over WebSockets with both gateways: what the client hears, what the provider is asked and
told, how both connections end, Redis, the rows and balances that are left, and that the process ends when it is told to. The
sessions are in `corpus/sessions.mjs`, the providers in `lib/realtime-providers.mjs`. It wants the same variables and takes parts
of names, with commas; `SHOW=1` prints what TypeScript did. All of it takes 25 minutes. A session of which only Redis differs
is played up to three times: whether a check asks before or after the next charge is stored depends on the moment.
`../bench/realtime.mjs` has many sessions talk at once and looks at memory, processor and what is left behind.

`process.mjs` compares the life of the process in the same way: when it says it is ready, whom it lets in when nobody can say
whether they may (`unreadable-access`, `unconfirmed-sharing`), what it answers while Postgres or
Redis is silent or down, its metrics, and what becomes of sessions, streams and new clients after a stop signal. Its case
`crowd` has more strangers than threads who send slowly or take nothing, `bodies` cuts requests into pieces, `uploads` sends more large ones at once than an organization may have.
The cases `http-…` (`lib/raw.mjs`) send HTTP as clients rarely write it and compare the bytes that come back: HTTP/1.0, `Expect`, upgrades,
odd heads and bodies, clients that never finish. `HTTP_ONLY=` takes a part of a name, `HTTP_LONG=1` waits for the limit of a body, ten
minutes. `cold-…` has the first requests after Postgres went away, `postgres-tls…` a Postgres with a certificate.

## Providers

A case says with `env` which providers its gateways are started with. The harness runs the cases of one
environment after the other and restarts both gateways in between.

- `openai`: one provider, whose base URL is the scripted provider. The cases about HTTP, text, caches
  and tenants.
- `all`: every provider of the catalogue with a made-up key and, wherever that is possible, no base URL,
  so a gateway has to know the real hosts. Google's service accounts sign with a key pair made for the run.
- `keys`: the same with two keys per provider.
- `enforced`: as `all`, where a request is refused when those that run may cost what is left.
- `guarded`: as `openai`, where addresses named by customers are checked as in production. `filmed`: as `keys`, checked in the same way,
  with a bucket for videos. `bounded`: as `openai`, with little room for the answers of hosts that customers name. `confined`:
  as `all`, with the same room for an answer that is translated on its way.
- `browsers`: as `openai`, for browsers of some sites and with few tries for keys. `eu`: the gateway of the EU.
- `hurried`: as `all`, where all attempts of a request together have 5 seconds.
- `europe`: as `all`, for the gateway of the EU.
- `free`: as `all`, with the models that cost nothing switched on again and a secret for sponsored calls.
- `machine`: as `all`, inside Google's cloud, where the scripted provider plays the metadata server and the signer.
- `unsigned`: as `openai`, without the secret for links to videos. `screened`: with a service that judges videos.
- `keywords`, `judged` and `moderated`: as `openai`, with `LLM_CONTENT_FILTER_MODE` on. `watched`: as `all`, with the filter
  only watching.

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

`trips A/B` is the number of times each gateway came to Redis (socket reads, so a batch counts once). It is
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

## Chance or a bug

`--only <case> --times 20` runs a case twenty times without second tries. It says how often it failed, in how many ways
each side sent its commands (cache traffic aside), and prints those ways. With `--sides ts,ts` it shows what TypeScript does
to itself. One that always fails is a bug. One in which TypeScript has a single way and Blood several is one too, unless both
do two things at once and the machine decides. What is known to be chance, all of it in `accepted.json`:

- `main place of the slot`: nothing moved but the place an organization gets back for a request that is over, and what was held
  for its cost. TypeScript does that when the socket has closed. The stream of `/v1/responses` ends while the chat made for it
  writes its row, and against itself TypeScript does it in three ways. The same goes for clients that leave.
- What only the log row waits for (shadow classifiers, scans) runs beside the request, so its commands come anywhere.
- Reads that begin while the same read is under way become one in both gateways; how often that happens differs.
- A chat of more than 64 KB makes Blood read the key once more when its body has not come whole with the head (`bodyOver`).
- A cache entry that lives two seconds (`video-job`) is there or not, depending on how slowly the client reads.
- Two scans that find something at the same time: the first one blocks the organization and is named in the audit log.

The harness has to keep chance out where it can. A client that leaves (`hangUpAfter: { ms }`) waits until the provider was
asked, however busy the machine is; `early: true` is for one that leaves before that. How much of a steady stream has come by
then is chance, so give it `pausing(text, bytes)` and let the client leave in the pause. A case whose failure stays in the
process needs `poisons`: a key with a control character, for example, makes TypeScript wait for ever for all later https
connections to the same address (undici 8.12), and every case after it fails with a timeout.

At the end there is a table per group: cases, comparisons, failed, and the
statuses TypeScript answered with. `report.json` has it as `byGroup`, and with every comparison the
addresses TypeScript called (`asked`). `the case does not test what it says` means TypeScript did not
answer with the status the case expects: the case is wrong, not the port.

## What the worker makes of the rows

`PARITY_ROWS=<file> node parity/parity.mjs --start …` keeps the log rows of both gateways, a line per comparison, and
`node parity/worker.mjs <file>` hands them to the compiled worker, each side's to a database of its own, and compares every
table afterwards: stored rows, credits, usage of keys and sessions, wallets with their ledger, spend counters. Of ids, durations
and times it only compares whether they are there. `golden/services/live.mjs` does the same with rows of the desk's services.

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

`case`, `path`, `a` and `b` are regular expressions that must match completely. `"goesOn": true` asks for a value of A that
begins with all of B's, `"answered": true` limits a rule to requests whose client heard an answer, `false` to those whose client
left before it did, and `"bodyOver": 65536` to those with a longer body. Rules that match nothing are printed at the end.

## Add a case

Cases are calls in the files of `corpus/`; the comment in `corpus.mjs` lists the options, `lib/cases.mjs`
has the builders, `lib/answers.mjs` and `lib/formats.mjs` what the provider can answer, `lib/seed.mjs`
the tenants and `lib/metrics.mjs` the history providers are scored by. Ordinary cases rotate over 24
tenants of four account ages, because the trust tier decides limits, spend holds and filter levels.

| groups                                                            | file                            | about                                                                                                              |
| ----------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `chat` `text` `params` `http` `upstream` …                        | `openai.mjs`                    | requests and answers, one provider                                                                                 |
| `route/<provider>/<model>`                                        | `routes.mjs`                    | every active text route, plain and streamed                                                                        |
| `format` `params/<parameter>/<api>` `tools` `filtered`            | `wires.mjs`                     | every API, and hosts with their own habits                                                                         |
| `name` `auto`                                                     | `names.mjs`                     | names, aliases, regions, scoring                                                                                   |
| `mode` `iam` `limits`                                             | `tenants.mjs`                   | own keys, access rules, provider limits                                                                            |
| `managed`                                                         | `managed.mjs`                   | the platform's keys in the database                                                                                |
| `refusal`                                                         | `refusals.mjs`                  | what a model lacks, budgets, bad bodies                                                                            |
| `retry`                                                           | `retries.mjs`                   | the next provider, the next key, nobody                                                                            |
| `held`                                                            | `held.mjs`                      | errors before the client can read anything                                                                         |
| `safety`                                                          | `safety.mjs`                    | chats the tiered content filter judges                                                                             |
| `media`                                                           | `media.mjs`                     | hashes kept of pictures and videos                                                                                 |
| `images`                                                          | `images.mjs`                    | Gemini models that answer with images                                                                              |
| `drawings`                                                        | `drawings.mjs`                  | chats with models behind an image API                                                                              |
| `image-endpoints`                                                 | `image-endpoints.mjs`           | `/v1/images/*`, JSON and forms                                                                                     |
| `video`                                                           | `videos.mjs`, `videos-read.mjs` | the state of videos and all ways to their bytes                                                                    |
| `video/scan`                                                      | `videos-scans.mjs`              | finished videos that are screened or hashed                                                                        |
| `videos-create`                                                   | `videos-create.mjs`             | new videos, with every provider and failure                                                                        |
| `messages`                                                        | `messages.mjs`                  | `/v1/messages`, on every API and refusal                                                                           |
| `respond`                                                         | `respond.mjs`                   | responses, conversations, background runs                                                                          |
| `carriers`, `carriers-auto`, `carriers-rules`, `carriers-wording` | `carriers.mjs` and siblings     | listings of carriers, named and chosen, beside rules, plans and wallets, and those that are asked in a way few are |
| `listing`                                                         | `listing.mjs`                   | models, keys, credits, the fixed pages                                                                             |
| `aisdk`                                                           | `aisdk.mjs`                     | the protocol of the AI SDK                                                                                         |
| `money`                                                           | `money.mjs`                     | who pays, caps and odd counts, every endpoint that costs something                                                 |
| `holds`                                                           | `holds.mjs`                     | what a chat may cost is held, and given back however it ends                                                       |
| `search`                                                          | `search.mjs`                    | web searches of providers, server tools                                                                            |
| `search-loop`                                                     | `search-loop.mjs`               | web searches the gateway runs itself                                                                               |
| `single`                                                          | `single.mjs`                    | `/v1/rerank`, `/v1/ocr` and `/v1/search`                                                                           |
| `shared`                                                          | `shared.mjs`                    | coding sessions a project shares                                                                                   |
| `routing`                                                         | `routing.mjs`                   | projects that set how they are routed                                                                              |
| `gates`                                                           | `gates.mjs`                     | what surrounds every handler, see below                                                                            |
| `batches`                                                         | `batches.mjs`                   | files, batches and the rows they leave                                                                             |
| `bodies`                                                          | `bodies.mjs`                    | odd headers, packed, huge and strange JSON                                                                         |
| `kept`                                                            | `kept.mjs`                      | the response cache, each on the other's entries                                                                    |
| `looked-into`                                                     | `looked-into.mjs`               | `x-debug`: raw requests and answers in rows                                                                        |

The cases of `gates` ask for paths that do not exist below those of the endpoints (`/v1/embeddings/nope`): the limits
and rules of the endpoint count for them, and no handler hides what the middlewares did.

`FUZZ_COUNT=500 FUZZ_SEED=a node parity/parity.mjs --start --quiet --only fuzz/` takes 500 cases of all these files and changes the
request, the provider's answer or both by the seed (`fuzz.mjs`, `lib/mutate.mjs`, `lib/vocabulary.mjs`): 1,500 take most of an hour. Every result in
`report.json` says what was changed (`mutations`), `FUZZ_ONLY=7,12` runs some of them again, and `PARITY_SHOW=<file>` keeps what both
gateways answered, asked and logged. What is accepted of a case is accepted of its variants. A seed means other cases once a file of `corpus/` changes,
so a finding becomes a case of its own.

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
- A signed licence. The gateways of `--env licensed` run outside of production instead, where everything a licence can
  grant is there, and with it models for enterprises.
- The wallet of an end user that changes while a request is judged, and holds that follow a debit late.
- Google keys of customers that are service accounts.
