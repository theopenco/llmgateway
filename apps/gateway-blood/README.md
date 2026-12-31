# The gateway in Blood

`apps/gateway`, ported to [Blood](https://github.com/anomalyco/blood): every endpoint and every feature, in one process that needs
Postgres and Redis and nothing else. It sends providers the same requests, clients the same answers, and leaves the same log
rows, charges and keys in Redis, but for what is listed under [What differs](#what-differs).

This is an experiment to measure. Blood is pre-alpha, its TLS is unaudited, and its authors say not to use
it in production yet.

Two things around it stay TypeScript. The worker stores log rows, follows videos and runs batches, for both gateways alike. And
what depends on the catalogue is not written down twice: `scripts/export-catalogue.mjs` calls the compiled TypeScript to learn
what each provider is sent. It fails, and names the deployment, when an active one has a property the port does not know, so
that a new catalogue field is noticed before it is served without.

## Run it

Needs macOS or Linux (there with Clang 16 or newer), Blood 0.0.28, and `apps/gateway` built. The target
`gateway-blood` of `infra/split.dockerfile` builds an image.

```sh
node scripts/export-catalogue.mjs              # writes catalogue.json from packages/models, and tokens.bin
./build.sh                                     # writes bin/gateway
GATEWAY_PORT=4011 METRICS_PORT=9091 bin/gateway
```

It reads the variables of the TypeScript gateway, but no `.env` file, and does not start without the certificate authorities of the
system. As there, realtime sessions need `REALTIME_INLINE=true`. `node scripts/check-hosts.mjs` finds providers it cannot shake hands with.

| Variable                 | Default            | Meaning                                                                                                  |
| ------------------------ | ------------------ | -------------------------------------------------------------------------------------------------------- |
| `GATEWAY_CATALOGUE`      | `catalogue.json`   | The exported catalogue. `tokens.bin` is read from the same folder                                        |
| `GATEWAY_REACTORS`       | 1                  | Event loops, one thread each                                                                             |
| `GATEWAY_DESK_THREADS`   | 1000               | The most threads for requests that are no plain chats; a lower `GATEWAY_MAX_INFLIGHT_REQUESTS` lowers it |
| `GATEWAY_ERRAND_THREADS` | 1000               | The same for what chats ask of the desk                                                                  |
| `GATEWAY_PROVIDER_PROXY` |                    | For tests: a proxy on the same machine that gets every request to a provider, with keys and prompts      |
| `GATEWAY_TRACE_URL`      | Google Cloud Trace | Where spans go; one that is not `https` gets no credentials, for a collector on the same machine         |

## How it is built

Each reactor (`server`) owns its client connections, one pipelined Redis connection (`redis_mux`) and its
provider links (`upstream`, `secure` for TLS), and never blocks. Postgres queries and DNS lookups go to
threads of their own (`pg_lane`). `heads` reads requests as the HTTP server of Node.js does, and refuses what that
refuses. A request is a `flight`. Commands for Redis
are kept until they are answered, so a lost connection loses no log row, charge or reservation.

Everything that is no plain chat goes to the desk: threads that serve one request each with code that blocks. The
reactor reads the head of a request, `paths` says whose it is, and the client's socket goes to a thread and comes back
with the next request. `desk`, `desk_call`, `desk_fetch` and `desk_data` are what such code works with, `errands` what a
chat asks of a thread, `later` what goes on after an answer. Every thread is one of the system (`desk_threads`). 16 of
each of the two kinds above exist from the start. When all are busy, more are started and stay (`desk_crew`); one that
waits costs about 45 KB on macOS. When the system gives no more, requests wait for those there are, and the process log
says so. One thread watches over the process
(`desk_warden`): readiness, the metrics, the list of provider keys. `desk_stop` has the order in which a process ends. `desk_gates` is what every request passes before and after
its handler, the middlewares of `app.ts` in their order, on the rules in `gates`, `org_limits` and `target`. A trap at the
desk ends one request, if `build.sh` made the program; one in a reactor ends the process.

`chat` moves a request from step to step, where TypeScript has an `await`. The steps are in the file of what
they are about: `chat` finds out who is calling, `choice` picks the provider, `purse` finds what pays for it,
`attempt` calls the provider and tries again, `ending` bills, logs and refuses. `image_slot` holds the second slot of
a chat that answers with images. `chain` is for chats that name several `models`, `prompts` for managed ones, `smart_chat` and
`dynamic_chat` for models the gateway chooses, `search_chat` for web searches it runs itself, `drawing` for models behind an
image API, `carriers` and `carriers_wording` for what carriers list, `strays` for regions only other providers have.

`videos_read` answers all that asks for a video that exists: `videos_access` finds the credential that made it, `videos_links` and
`gcs_sign` the addresses, `videos_content` what the row itself holds, `videos_screen` what screening has decided. The bytes go with
the ferry (`desk_ferry`). A video nobody has screened yet is screened on a thread of its own (`desk_share`), once for all who ask for
it meanwhile.

`pixels` hashes a picture (`pdq`) from the pixels `sharp` would give: `jpeg` decodes JPEG like mozjpeg and refuses what it warns
of, Blood's package `image` decodes PNG, WebP and GIF like libpng and libwebp, `png_wide` keeps 16 bits, and `icc` turns colours
with a profile as Little CMS does. `media_safety` has pictures and videos screened, those sent and those a model has drawn. `media_hashes` keeps the
hashes of what chats bring.

An endpoint that only words the answer of a chat differently reads its request at the desk and leaves the rest to a
reactor: `desk_ride` hands the client over with the chat to ask for, `ride` asks and passes what comes to a `surface`, a
pure converter. `messages_route` and `messages_surface` are such a pair, with `messages*` for what they say.

`respond_route` and `respond_surface` are another, for `/v1/responses`. Whatever a response stores (`respond_state`, in the
storage Redis) waits for a thread before the client hears the last event. `respond_talk` and `conversations_route` keep
conversations. Runs in the background have no client: `respond_background` starts their chats and one thread watches all of
them. When an admin has switched it on, a response goes to a bucket with all of its items (`respond_bundles`,
`respond_archive`) and Redis keeps it for an hour.

`aisdk_route` and `aisdk_surface` are the third, with `aisdk` and `aisdk_stream` for the words. `listing` decides which models
a caller may see and at what price, for `/v1/models` and the AI SDK alike; `listing_carriers` adds what carriers offer and
`listing_page` writes the answer. `pages` has the texts that are the same for everybody, out of `catalogue.json`.

Endpoints that wait for the whole answer of one provider share `door`. `single` is the handler of `/v1/rerank`, `/v1/ocr` and
`/v1/search`, between its two pure halves `single_request` and `single_answer`.

The rest is pure and tested on its own:

- What is said to a provider and what it says back: `chat_request` and `chat_body`, `completion`, `stream`,
  and `responses`, `anthropic`, `google` and `converse` for the other APIs, behind `wire`. `tool_loads` says which tools a
  request adds in the middle of a conversation (`loads_tools`) and which of them a provider takes there, so that its cache of the
  prompt stays valid. `tool_numbers` counts the calls of tools in a stream of Claude's, which numbers all of its blocks alike.
  `interactions` writes the address and the body of Google's Interactions API, for callers that send
  `x-google-interactions: true`, out of a finished `generateContent` body. `interactions_answer` makes the answer of
  `generateContent` out of what comes back, whole or as a stream.
- Decisions: `names`, `iam`, `caps`, `scores`, `choose`, `credentials`, `endpoint`, `retry`, `limits`,
  `budget`, `spend`, `costs`, `discounts`, `source`.
- What a prompt costs whose client left before it was counted: `prompt_usage`, with `prompt_count` and `tokens`, which cuts text into
  the tokens of `o200k_base` as `tiktoken` does. Its tables come from `tokens.bin` when the first prompt is counted, 4.5 MB in memory.
- The shared query cache: `queries` and `rows`. The log: `log_entry`, `refuse` and `failure`.

`response_cache` keeps whole answers and the events of streams for projects that want that, in entries both gateways read. `raw_log` gathers
what went in and out word for word, for rows of requests with `x-debug: true` and of a process with `FORCE_DEBUG_MODE` or outside of production.

A trap is a bug of ours, and nothing indexes into data from the network unchecked. At the desk one ends its request with 500 and the line `Unhandled error`. So does one over the body of a chat, which a
reactor has read behind the same border (`border`), since nobody needs a key to send one. Elsewhere in a reactor it ends the process with status 101 and the line `Uncaught exception`, where TypeScript would lose one request; `err.message` of both names what happened with its file and line (`library/trap.c`). A build that is a program (`--dev`) always ends, with the same words on standard error.

What operators see: `journal` has the lines of the process log, JSON on standard output with the words of TypeScript, `chat_journal` those about chats.
`spans` makes a span of each request, statement and call, `desk_spans` sends them in batches from a thread for later work, and `posthog` does the same with
events. A handler writes with `gateway.desk.tell`; `gateway.desk.note` is a warning that is only words.

## How we know it matches

- `blood test` replays recorded answers of the compiled TypeScript (`testdata/`, written by
  `golden/generate.sh`).
- `parity/` sends the same requests to both gateways and compares responses, provider requests, log rows,
  Redis commands and what is left in Redis.
- `parity/observe.mjs` compares what both tell operators: log lines, metrics, spans and events. `parity/parity.mjs --told` lists the lines and metrics only one side has, for any part of the corpus.
- `conformance/` runs the TypeScript gateway's own tests that send requests against this one.
- `dev/check.sh` has what a comparison cannot show: stops, broken connections, clients that leave, chaos, and requests nobody means well (`nonsense`).
- `bench/` measures both and only counts runs in which they did the same work.

## When the TypeScript gateway changes

Nothing here follows `main` by itself. For a commit that touches `apps/gateway` or `packages/{actions,cache,db,models,shared}`:

1. Build `apps/gateway` and run `node scripts/export-catalogue.mjs`. New models, prices and most settings of providers need no
   more than that. When it names an unknown field, look at what that does, and add it to the exporter and to `catalogue`. A new
   column in the database changes the name of the query cache, which is exported too: a gateway with an older
   catalogue does not see what the TypeScript services have cached and cleared.
2. Record the answers again, `golden/generate.sh [part…]`, and look at `git diff testdata`. Ids, times and prices change by
   themselves. Whatever else does is a change to port. `blood test` then says where.
3. Port it, add a case to `parity/corpus`, and compare: `node parity/parity.mjs --start --only <group>`, at last without `--only`.

## What differs

- Sessions of Qwen-Audio-Live, Alibaba's variant of OpenAI Live, are not ported. The TypeScript gateway keeps them for every organization.
- Whether accounts without a verified address are held back is looked up every 20 seconds while the setting is off, not with every
  request, so switching it on takes that long to work. Once it is on, changes are seen as fast as in TypeScript.
- The prompts of up to eight canceled requests are counted at the same time. In TypeScript one waits for the other, in both a ninth is guessed
  from its length, so under load a few more are counted here.
- Where reading its cache is free, TypeScript logs -1 cached tokens for a canceled prompt that counts as empty, such as a repeated search for
  one character. Here there are none.
- A video that its provider sends compressed goes out in chunks. TypeScript announces the packed length for the unpacked bytes.
- Stored responses are brought to their bucket four at a time, not 64, so that a slow one does not hold up what else comes after an
  answer. More of them stay in Redis for all of their 30 days then.
- Buckets are signed for, and stored responses brought to theirs, with a service account's file or the machine's own account, not with
  `authorized_user`, `external_account` or `impersonated_service_account` files. For a signature the machine is asked for an access
  token every time, not once an hour.
- Spans go to Google over REST, not gRPC. There are none for opening a socket (`tcp.connect`), and keys and signatures in the query of an address are
  blotted out, which TypeScript sends as they are. A service account's file or the machine's own account pays for them, no other kind of credentials.
- When the client of a stream with `x-debug: true` leaves in the middle, its log row has the events that were sent. TypeScript goes on to write
  the counts, the metadata, `canceled` and `[DONE]` to nobody, and logs those as well.
- Errors in the process log have no stack. Many warnings of endpoints other than chats and messages still have words of their own. `LOG_PRETTY` does nothing: lines are always JSON.
- Events for PostHog that wait when the process ends are sent. TypeScript has closed its connections by then and loses them.
- AVIF, TIFF, SVG and JPEG with arithmetic coding or without loss have no hash of their looks (PDQ), as if they were damaged; they
  are screened by their other hashes and, where the settings say so, by the file. A progressive JPEG that ends before its last
  scan is up to 12 bits apart, a few pictures with rare colour profiles 2, and some damaged GIF and WebP files have none.
- Providers are asked over HTTP/1.1, chats for uncompressed responses. TypeScript on Node.js 26 speaks HTTP/2 with
  servers that offer it, which nearly all do and none insists on. HTTP/2 has no reason phrases, so `statusText` in
  the log rows of failed attempts is empty there and says what the provider said here.
- TLS is 1.3 or 1.2 with ECDHE and AES-GCM or ChaCha20-Poly1305 (`tls_client`), its key exchange a hybrid where the
  server has one, as with Node.js. The older ciphers Node.js still offers (CBC, CCM, finite-field Diffie-Hellman) and
  P-521 are not spoken, and sessions are not resumed. Errors of OpenSSL are logged without the thread and source line
  they begin and end with.
- No certificate is trusted that Node.js refuses (`dev/tls/certificates.mjs`), but a few it takes are not: those with their
  host only in the common name or with a wildcard for a part of a label (`a*.example.com`), those whose key may not sign, and
  an authority's own that a server shows as its certificate.
- A request with a body of up to 64 KB starts once that is complete. TypeScript counts it against the limits as soon as its
  head is there, as happens here with larger ones.
- A client that sends its body slowly or does not take its answer keeps a thread, where the request does not count among the
  running ones (conversations, batches, the MCP server, contents of files). When an organization has a twentieth of
  `GATEWAY_DESK_THREADS` waiting like that for more than a second, or all have half of them, the next one is answered with
  408 or cut off. TypeScript has no limit.
- Names of hosts that callers choose are looked up by 64 threads of their own, eight at most for one domain. In TypeScript
  name servers that say nothing hold up everybody's lookups.
- The host of a URL that a caller or a key names is looked up once, and what is called is an address that was checked. TypeScript
  looks once more when it connects, so it refuses a picture whose host has got a private address in between.
- A chunked body with more than 64 KB of extensions around it, and more than eight times its own length, is refused with 413.
- Of an answer packed with Brotli, 128 MB are opened at most when a caller, a key or a carrier has named the host, or as much as the
  call may bring if that is less. Other codings are opened piece by piece as in TypeScript.
- A streamed message whose client leaves before the answer begins is logged and charged, like any other whose client
  leaves. TypeScript waits for ever for somebody to read its answer, and forgets the chat: no row, no charge.
- It does not start with settings that TypeScript answers every request with an error for: a timeout that is no whole number of
  milliseconds or longer than a timer of Node.js, and an `EXPLORATION_RATE` that is none.
- A stream is over with `[DONE]`. TypeScript reads on, and makes an unbilled error of a connection that
  breaks after it.
- An answer whose provider counts in fractions, negative numbers or text is billed with whole numbers. TypeScript joins
  texts to numbers, or answers 500 after the model has done its work. A count that is no number at all (`"abc"`) is
  estimated like one that is missing. TypeScript logs none.
- Where a provider sends another type than its API has, a number for a text or a list for an object, TypeScript hands it on
  as it is, or answers 500 where it treats it as what it should be (a search result whose title is an object, an error of an
  image API whose message is one). Here it becomes the text JavaScript makes of it, or is left out where no text belongs. The
  `finish_reason` of a chat completion is handed on as it is here too.
- Half a character, which a provider can leave at the end of a cut text, is U+FFFD in the log row, in JSON that
  had to be mended and in what a client is told of an error. The worker makes the same of it when it stores the row.
- The private characters U+10D800 to U+10DFFF stand for half characters inside the gateway. When a request has one, or half a character,
  those of the answer can be U+FFFD in its log row.
- Google gives its tool calls no ids. TypeScript makes them from the clock, so that two calls of one function that
  arrive in the same millisecond of a stream become one in its log and in its estimate of the tokens. Here they stay two.
- Tool arguments a provider sends in pieces that are numbers are joined, not added up.
- An answer or an event of a stream that nests deeper than 512 levels ends as a failure.
- When Google's Interactions API answers a request without `stream` in events all the same, they are translated once all have come. One
  that is too long is given up then, in TypeScript at once.
- A guardrail whose pattern looks at a text for about a minute ends the request with 500. In TypeScript the whole process
  stands still until it is done.
- While DNS does not answer, a provider is called at the addresses it had last. TypeScript fails the attempt.
- A query that Postgres has not answered after eight seconds counts as failed: the request goes on with a stale
  copy or ends as it does when Postgres is down. A moderation waits as long for the setting that spreads its keys, TypeScript 100 ms. A request waits ten seconds for a Redis that is connected and does
  not answer, and a minute for word of its log row.
- While Redis is down each command waits for it as in TypeScript, but only for the first ten seconds of the outage.
  After that requests go on at once without what it would have said, where TypeScript has every command of a request
  wait anew, for up to 42 seconds. An answer whose log row Redis could not take by then is delivered and the row
  kept; TypeScript answers with 500 and loses the row. The process log says which steps of a request went on without
  Redis; it has no line for what is kept for later, nor one for each lookup in the cache.
- `DATABASE_URL` with `sslcert`, `sslkey`, `sslmode=no-verify` or `uselibpqcompat=true`, which ask for a certificate
  of the client's or for one of the server's nobody checks: the gateway does not start and says so. Blood's TLS has
  neither. `sslrootcert` works.
- The stale copies of cached queries (`swr:v2:*`) are kept in a format of their own, so an outage of
  Postgres is bridged by what each gateway saw itself.
- Log rows and counts wait for Redis however long it is away, as long as they fit into 256 MB, after a stop
  signal about ten seconds longer than the grace period. TypeScript gives up after ten seconds.
- Requests a client sends without waiting for the answer to the one before run one after the other. Node.js runs
  them all at once. When nonsense arrives while a request is being answered, Node.js breaks that answer off; here it is
  finished, and then the client hears 400. What comes in one piece with a request is treated as in Node.js.
- A client that ends its side of the connection right behind a request can still hear an answer that is there at once.
  Node.js has hung up by then.
- A `GET` with a body is answered once that is there. Nothing reads it, and TypeScript does not wait for it.
- A head of more than 64 KB, blanks included, is refused with 431. Node.js counts no blanks and reads on. A
  `Connection: close` behind the last chunk of a body is not heard.
- With several reactors the limit `GATEWAY_MAX_INFLIGHT_REQUESTS` can be passed by requests that arrive at the
  same moment in different ones.
- Budget periods are those of UTC, not of the process's time zone. So is the day a plan renews on in a refusal, which
  is always written the American way.
- `chat_completion_*` and the other metrics are those of TypeScript, without what Node.js says about its heap and its garbage
  collector (`nodejs_*`, `gateway_request_body_uncollected_bytes`). `process_resident_memory_bytes` has a number on Linux only.
- Every `/health/deep` asks Redis and Postgres itself. In TypeScript those that run at the same time share one ping.
- A process that is stopping says `Connection: close`. Its realtime sessions end as in TypeScript.
- Messages of a realtime session to its provider are never compressed. A provider may agree to compression, and what it sends
  compressed is read; the sender is free to choose for each message.
- An event of a realtime session that has to be read, not only passed on, and that nests deeper than 512 levels closes
  the session with 1011 `internal_error`. TypeScript follows several thousand levels.
- A list of tools or a picture that a realtime session looks up is still fetched when the session ends, for at most
  5 seconds or `IMAGE_FETCH_TIMEOUT_MS`, and then dropped. TypeScript cuts the request off. Nobody is told or charged either way.
- An organization that is suspended for its hits is removed from the caches of the Redis at hand, not from those that
  `CACHE_INVALIDATION_REDIS_HOSTS` names. There its cached rows run out after a minute.
- A client of the older MCP transport that leaves more than 16 MB of its stream unread is hung up on. TypeScript keeps it all
  in memory. When Postgres fails in the middle of a tool, the tool's answer does not quote the SQL statement as TypeScript's does.
- A 421 from a provider is a failure like others. `fetch` would ask once more on a new connection first.
- A client that asks for `Connection: close` gets it for a stream too. TypeScript says `keep-alive` there.
- A request that does not arrive in time gets its 408 within a second. Node.js looks only every 30 seconds.
