# Parity harness

Sends the same raw HTTP requests to two gateways and compares everything they do: the response, the
request each sends to the provider, the log row, the Redis commands and what is left in Redis. Slot A
is the TypeScript gateway, slot B the Blood port.

## Run it

The isolated Postgres has to be up (`apps/gateway-blood/dev/stack.sh up`) and `apps/gateway` built.

```sh
cd apps/gateway-blood/parity
node parity.mjs --start                      # TypeScript against Blood, about 12 minutes
node parity.mjs --start --only chat/ --cold  # some cases, one cache state
node parity.mjs --start --sides ts,ts        # the control: must be empty
node parity.mjs --selftest                   # injected faults must be caught, about 2 minutes
node parity.mjs --start --explore            # route exploration on every request
node parity.mjs --start --slow               # production timeouts: the keep-alive comment
node parity.mjs --list
```

`--start` launches two Redis servers of its own (15381 and 15481), the scripted provider (15699), the
gateways (15611, 15612 and the fallback 15622) from `dev/*-gateway.sh`, and stops them
again. The scripts are copied so that only the Redis ports, two timeouts and `EXPLORATION_RATE`
change; `runEnvironment` in `lib/stack.mjs` lists them. The gateways run in a sandbox that only
reaches localhost. Logs are in `.context/blood/parity/logs/`.

The Blood side runs a copy of `bin/gateway` with `bin/catalogue.json`, taken when the run starts, so a
rebuild does not disturb it. `GATEWAY_BLOOD_BIN` and `GATEWAY_CATALOGUE` point somewhere else. Two runs
cannot overlap: they share the ports and the `parity-*` tenants, and the second waits for the first.

To compare gateways that already run, pass `--a <url> --b <url>`. They must use Redis 15379 and 15479
(`--redis-port` changes the first, the second is 100 higher) and a provider on 14999
(`--upstream-port`), where the harness has to be the only listener. **Both Redis servers are flushed**
and nothing else may use them. The timeout cases need the short timeouts, and
the harness asks for a restart after the cases that make a gateway distrust its credential.

The exit code is 1 when anything differs. `.context/blood/parity/report.json` has every comparison.

## Reading the table

One line per case and cache state:

- `cold`: both Redis servers were empty, so Postgres is read and the caches are filled.
- `warm`: each gateway finds the caches it wrote itself, without rate limits, spend or log rows.
- `cross`: each gateway finds the caches the other one wrote.
- `changed`: caches are filled, then a row changes and its table is invalidated.

`path` is what the Blood gateway says about itself: `blood` or `deferred` to TypeScript. `trips A/B`
is the number of times each gateway came to Redis (socket reads, so a batch counts once). It is
information, not a verdict: batching depends on timing.

`ok~order` in the Redis column means the commands were the same but cached lookups were filled in
another order. TypeScript starts those lookups together, so the order depends on which Postgres
answer lands first. Only cache traffic on different keys may move, and only when something was
filled; limits, spend, holds and the log push keep their places. `(attempt n)` means the only
difference was the order of the same commands and that both sides agreed when the case ran again;
TypeScript races with itself when it releases the in-flight slot.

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

Cases are calls in `corpus.mjs`; the comment at the top lists the options, `lib/answers.mjs` what the
provider can answer and `lib/seed.mjs` the tenants. Ordinary cases rotate over 24 tenants of four
account ages, because the trust tier decides limits, spend holds and filter levels.

## Not covered

- Queries sent to Postgres: only their results, through the cache entries they fill.
- Traces, metrics and process logs.
- Chunk boundaries of a streamed response, and which TCP packet a header came in.
- Concurrent requests: cases run one at a time.
- A run across midnight UTC, when the daily spend key changes between the two sides.
