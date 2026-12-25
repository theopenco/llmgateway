# Gateway benchmark

Compares two builds of the gateway's core path, `POST /v1/chat/completions` and the download of
finished videos: the TypeScript gateway (`ts`) and the Blood port (`blood`). Both get the same environment, Postgres, Redis, mock provider,
tenants and payloads, one process each, and must do the same work for a run to count.

## Run it

Needs macOS, Node 24, Go, Xcode's clang, `wrk`, `psql`, and the isolated stack
(`apps/gateway-blood/dev/stack.sh up`, which also writes the schema and the seed into an empty database). Build `apps/gateway/dist` and `apps/gateway-blood/bin/gateway` first.

```sh
node apps/gateway-blood/bench/run.mjs --a ts --b blood              # the real thing, on a quiet machine
node apps/gateway-blood/bench/run.mjs --a ts --b ts                 # A/A: how large is the noise?
node apps/gateway-blood/bench/run.mjs --a ts --b blood --quick      # short smoke run
node apps/gateway-blood/bench/run.mjs --only json,cpu --conns 1,64  # part of it
```

The script seeds the tenants, compiles its tools, starts and stops the provider and both gateways, and
writes `results.json` and `results.md` to `.context/blood/bench/results/<time>-<a>-vs-<b>/`, with a copy
of the latest in `results/`. `sides` and `versions` in `results.json` name what was measured: the sha1 of the
Blood binary and of its catalogue (`bin/catalogue.json` if it is there, or else `catalogue.json`), the commit, and
whether the tree was dirty. It exits with 1 if any run was invalid or the two sides answered differently.

| Flag                          | Default (`--quick`)       | Meaning                                                                                                       |
| ----------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `--a`, `--b`                  | `ts`, `blood`             | Starts `dev/<name>-gateway.sh`                                                                                |
| `--only`                      | all                       | `json,stream,paced,long,cpu,memory,cold,overhead,size,redis`                                                  |
| `--rounds`                    | 5 (3)                     | Rounds, alternating A B and B A                                                                               |
| `--duration`                  | 10 (2)                    | Seconds per run; keep it at 20 or less, see "Cache state"                                                     |
| `--conns`, `--streams`        | `1,16,64,256`, `500,1000` | Connections, held streams                                                                                     |
| `--answers`, `--shapes`       | 100, `text,image,video`   | Long answers held open at once, and what they carry                                                           |
| `--long-seconds`              | 90 (20)                   | How long each of them lasts                                                                                   |
| `--long-rounds`               | 3 (1)                     | Rounds of the long scenario                                                                                   |
| `--rate`                      | 200 (100)                 | Requests/s for the CPU scenario; both sides must sustain it                                                   |
| `--warmup`                    | 20000 (1500)              | JSON requests per gateway before measuring                                                                    |
| `--reps`                      | 10 (3)                    | Cold starts                                                                                                   |
| `--tenants`                   | 2000 (500)                | Organizations to seed and use                                                                                 |
| `--env`, `--env-a`, `--env-b` |                           | Extra `KEY=VALUE,...` for both sides or one                                                                   |
| `--wait-quiet`                | 0                         | Wait up to this many seconds for a quiet machine before each run                                              |
| `--json-tool`                 | `loadgen`                 | `wrk` runs the closed loop with wrk instead; use up to 64 connections, at 256 against `ts` it reported errors |
| `--keys`                      | seeded keys               | File with one API key per line                                                                                |
| `--port-base`                 | 26100                     | First of the 21 ports used                                                                                    |
| `--refresh-size`              |                           | Rebuild the TypeScript deploy directory                                                                       |
| `--repair`                    |                           | A folder with results of the same builds: measures its invalid runs again                                     |

## What the numbers mean

- **json**: closed loop. Each connection sends its next request when the last one is answered, so
  latency at 16 connections and up is mostly queueing: read requests/s there, and latency at 1.
- **stream**: 100 tokens sent by the provider in one write, 32 connections. Time to first token and
  total time.
- **paced**: 500 or 1,000 streams held open, one token every 20 ms. The provider stamps every token
  with its send time. `added_ttft` is the client's time to first token minus the provider's own;
  `added_gap` is how much a gap between two tokens grew or shrank on the way; `token_delay` is one
  token's trip from provider to client. A stream lasts 2.2 s, so this also starts about 230 or 450 new
  streams a second. If a gateway cannot start them that fast, `added_ttft` is queueing. Memory here is that of a
  process that has already run the other scenarios.
- **long**: 100 answers held open for 90 s, on a process that has only been warmed up. `text` is a token every
  40 ms. `image` is a picture of 2 MB, in base64 and in one event, every 10 s, from a provider that speaks
  Google's API. `video` is `GET /v1/videos/{id}/content`, which passes a file on at 1 MB/s in blocks of 256 KB.
  CPU (100 is one core) and memory count from the moment all of them are open until the first one ends. Read the
  footprint: macOS compresses what a quiet process does not touch, and the resident size leaves that out. `delay`
  goes from when the provider begins to send a token, a picture or a block until the client has all of it.
  `question` is a small chat somebody else asks every 100 ms meanwhile: how long it takes shows what the long
  answers cost everybody else. The provider alone has every round too.
- **cpu**: user and system time of the gateway process per request at a fixed rate, from
  `proc_pid_rusage`. Instructions per request are next to it and suffer least from a busy machine.
- **memory**: fresh process, idle, then at 64 connections, then after load. Resident size counts
  shared pages and leaves out compressed ones; the physical footprint is what macOS charges the process.
- **cold start**: from spawn to the first 200 on `GET /livez`, and to the first finished completion.
  (Not `GET /`: the Blood port proxies that to TypeScript.) Redis is warm. One extra start per side fills the file cache and is not counted.
- **overhead**: median latency at 1 connection minus the same request sent straight to the provider.
- **size**: for TypeScript, what `infra/split.dockerfile` ships (`pnpm deploy --prod --legacy`), plus
  how much of it the process really loads, and the Node binary. For Blood, the binary and `catalogue.json`.
- **redis**: commands each gateway sends (from `MONITOR`, by connection) and read events on the
  server, which approximate round trips. Commands that differ between the sides are listed.

"What was busy" gives the CPU cores the gateway and Redis used in each scenario. Redis runs commands on
one thread, so from 0.85 cores up it is the limit: throughput there is a floor for the gateway, not its
ceiling, and CPU per request is the fairer comparison. On a busy machine Redis gets less than a core, so
it can be the limit at a lower number.

Every table shows the median, minimum and maximum over the rounds, and B / A paired per round. The
verdict is "better" or "worse" only when all rounds agree; with 5 rounds that still happens by chance
about once in 16 metrics, so look at the size of the difference and at an A/A run too.

## What makes a run invalid

Any answer that is not a 200 with the expected text and token sequence; a number of rows in
`log_queue_production`, or of requests at the provider, that is not the number sent; a log row that is
not completed with the right token count; more than 5% of the requests of the fixed-rate scenario
starting late; a gateway that dies (it is restarted and warmed up again for the next run). Invalid runs
stay in the results with the reason and are left out of the medians. `--repair` measures them once more, for when
another program was to blame. A failure during the first warm-up
stops the benchmark. Nothing else may use the isolated Redis meanwhile: a script that deletes the log
queue makes runs invalid.

A run is marked busy when other programs used more than 1.5 cores or the load average was above the
core count before it.

## Same conditions

- **Rate limits stay on** (600 requests a minute and 5 at a time per organization). Load rotates over
  the tenants and the windows are cleared before each run, so the ceiling is
  `tenants * 600 / duration`: 30,000/s at 16 connections, 120,000/s at 256.
- **Cache state.** Cached queries live 60 s. Before each run every tenant is used once through the
  gateway under test and the lifetime of all entries is extended, so no run has cache misses.
  Otherwise the slower gateway would see more misses per request. The normal lifetime is restored at the end.
  TypeScript also refreshes fallback copies (`swr:v2:*`) on a 30 s timer; low rates use only 100
  tenants to keep that share small. "Same work under load" shows what is left.
- **Tracing.** `OTEL_SAMPLE_RATE=0` for both, because the Blood port exports no traces. The
  OpenTelemetry instrumentation is still loaded in TypeScript, as in production.
- **`GATEWAY_MAX_INFLIGHT_REQUESTS=5000`** for both, because the default of 1,000 would shed requests
  right at 1,000 held streams.
- **No fallback.** `GATEWAY_FALLBACK_URL` points at a closed port: a request the Blood port hands to
  TypeScript fails the run instead of being counted for Blood.
- **Tenants** are pay-as-you-go with credits and retention `retain`, so log rows carry the messages.

## Limits

- One machine, localhost, no TLS, a mock provider that answers at once, and one short prompt. Real
  provider latency hides most of the gateway's overhead; large prompts and tool calls are not covered.
- The 100 long answers begin 50 ms apart, so up to 25 tokens, or 20 blocks of a video, are due at nearly the same
  moment. How nearly depends on how evenly a gateway passes the requests on. `delay_p99` is mostly the end of such a
  burst: it varies a lot from round to round, also without a gateway.
- Client, provider, Redis and Postgres share the CPU with the gateway. The report states how much
  faster the provider alone is; below 3x it says so.
- Only warm-path requests that the port implements are measured.
- Latency at 64 connections is queueing and follows from requests/s: the two are one measurement, not two.
  What a gateway adds to a single request is **overhead**.
- CPU per request is measured at a fixed 200 requests/s. At full load it is lower on both sides, and the ratio
  is another one: see `gateway.cpu_us_per_request` of the `json.c64` runs in `results.json`.
- Memory, start and size compare a TypeScript process that loads every endpoint with a Blood process that has
  one and needs a TypeScript gateway beside it for the rest. Running Blood adds its process to that one.
- No heap limit is set for Node.js, so V8 picks one from the memory of the machine and its resident size
  depends on that.
- Prometheus metrics are only written by TypeScript, so it does that much more work per request.
- macOS moves processes between fast and slow cores. `performance_core_share` in `results.json`
  shows how much of a run was on fast ones.
- wrk drops the requests in flight at the deadline, so rows cannot be counted exactly; oha has no
  per-request tenant key; neither times tokens. So `tools/` has its own client, and the report compares
  it with wrk on the same gateway.
