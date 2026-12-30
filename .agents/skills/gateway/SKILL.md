---
name: gateway
description: Change the LLM Gateway request path in apps/gateway — chat and other endpoints, routing and provider selection, error and finish-reason classification, streaming, request logging, Redis use, user-supplied content URLs, and graceful shutdown. Use when editing apps/gateway/src or packages/actions request shaping, adding an endpoint, fetching remote content, changing fallback or routing, or debugging missing logs, hung Redis commands, or shutdown errors.
---

# Gateway request path

The gateway is latency-critical and high-throughput.

## Hot path

- Read no `log` rows on the request path, however narrow the query or short the cache. Credit gates, spend and limit checks, and routing signals come from Redis counters maintained on the write path (incremented at `insertLog`, settled by the billing worker) or small cached rows.
- Read a request body only after `requestBodyMiddleware` (`apps/gateway/src/app.ts`). It limits what a caller without a usable API key can make the gateway hold in memory; before it, a body has no limit.
- Pass the request API key to compliance and retention helpers. Organization and key policies both apply; keep allowlists separate so disjoint lists deny all rather than becoming unrestricted.
- Route on the capability field curated for it (`supportedToolChoices`, `serviceTiers`, `supportsAssistantPrefill`, …). `supportedParameters` is a partial list.
- Provider-bound reasoning (mappings where `usesEncryptedReasoning` holds: `reasoning: true` with the mapping's `encryptedReasoning` override or provider default) can only verify on the account that produced it. `chat/tools/reasoning-credential-pin.ts` pins a replaying turn to that credential, including a `pending_deletion` key; new credential selection must honor the pin. Before the first attempt, `stripForeignReasoning` drops OpenAI-format payloads pinned to another credential or already rejected (`rememberRejectedReasoning`), so a conversation that failed over does not fail once per turn. A retry that leaves the credential goes through `resolveProviderContextForRetry`, which drops all OpenAI-format encrypted reasoning; Gemini signatures cannot be dropped and still block fallback. A successful session fallback tombstones the optional reasoning it omitted, so an old credential pin cannot reclaim the session. New bound-reasoning shapes belong in `providerBoundReasoningIds`.
- Shared sessions (`ee/shared-sessions`, Enterprise): in the gateway, every read or write of session content goes through `resolveSharedSessionsAccess` (`apps/gateway/src/lib/shared-sessions.ts`), which is off under ZDR and in EU mode. The dashboard routes (`apps/api/src/routes/shared-sessions.ts`) are the exception: they check project access themselves, and listing, reading and deleting stored sessions needs no plan. `prepareSharedSession` runs last, after classifiers and filters, and the injected block must stay byte-identical while its pin is valid (up to two hours), or the prompt cache breaks. A request that takes part (`resolveSharedSessionParticipation`) bypasses the response cache, and a context is built, and the MCP tools answer, only after `hasConfirmedProjectAccess`, which asks Postgres directly (no query cache, no stale fallback) and fails closed. A valid pin is served without that check: it repeats the context the same member's session already received. A pin is valid only for the scope it was built for and while every session it quotes is still stored. The API mirrors each settings save in Redis (`saveSharedSessionPolicy`), and a request that started under older settings is held to the saved ones: it records nothing once sharing is off, writes no longer than the retention, and gets no context under a replaced scope. Deleting a project closes its policy, and no later save reopens it. Every lookup is bound to the project; member scope also binds it to the key's creator, project scope does not. Never widen a lookup past the saved scope.
- Bare model ids route only to deployments in the model's full context-window tier (`getContextTierMinSize` in `packages/models`). Do not add prompt-size estimates to provider selection for a fixed model; chars/4 misjudges per-model tokenizers.

For IAM, auth, compliance, retention, or other security changes, follow [All gateway paths](../security-audit/SKILL.md#all-gateway-paths) in the security-audit skill; chat and Responses are not the whole surface.

## User-supplied URLs

Fetch every content URL from a request body through `processImageUrl`
(`packages/actions/src/process-image-url.ts`), or for non-image content
`assertSafeUserContentUrl` from `@llmgateway/shared/url-safety-node` followed by
a `redirect: "error"` fetch. Keep `validateSsrf` on; only trusted
provider-response URLs pass `validateSsrf: false`. The guard enforces
https-only in every environment, blocks internal hosts and private, reserved,
link-local, metadata, and IPv4-mapped IPv6 addresses, and refuses redirects.
Every refusal is a `RefusedUrlError` with one text, whatever the reason: answer
with that text and one status, and write the details to our own log with
`logRefusedUrl`. Add a new caller to a `refused-url-message.spec.ts`.
When the guard rejects a URL, fail the request; forwarding it upstream lets the
provider fetch what we refused. Download URLs in a provider response (video,
audio) are tenant-controlled under BYOK: fetch them with
`fetchProviderIssuedUrl` from `apps/gateway/src/lib/fetch-provider.ts`. It and
`fetchProvider` with a tenant base URL bound the body: say `long` for a
stream or audio, and `unlimited` only for one passed on or bounded by the
caller.
Worker requests to a BYOK base URL or webhook target pass `tenantControlled`
to `fetchWithSignals` in `apps/worker/src/services/video-jobs.ts`. Route every non-`data:` URL through the guard
wherever remote content is inlined (e.g. `requiresBase64Images` mappings).
Read the images of a provider answer with `readResponseImages`, which bounds how
many of them are downloaded, and give `convertImagesToBase64` a byte limit when
a tenant runs the server.

Start content-download deadlines before URL/DNS validation and keep them through
body consumption. Race unabortable validation awaits; late completion must never
start a fetch. Cancel active readers on abort: some Node fetch runtimes lose body
aborts during garbage collection. Cover validation, header and body stalls with
real-HTTP and forced-GC regression tests.

## Managed key selection

Availability probes must pass `advanceRoundRobin: false` through credential
resolution; only upstream attempts reserve round-robin turns. On cursor failure,
retain ordered degradation for the request and use the existing uptime-aware
selector. Import counters in low-level helpers from
`@llmgateway/instrumentation/metrics` to avoid initializing tracing.

`provider_key.traffic_scope` splits managed credentials between customers and the
gateway's own calls. `listManagedProviderKeys` hides internal-only rows unless
`traffic` is passed; only `resolveContentFilterCredential` passes it. It tries
internal-only credentials first, then the shared ones, because an unchecked
request is worse than sharing. A caller reports the upstream answer with
`reportContentFilterCredentialResult`, because no customer traffic tracks the
health of an internal-only credential. The same call (or `countInternalCall`, for
an attempt that must not affect health) counts it per
credential and model (`provider_key_internal_hourly_stats`, flushed from Redis by
the worker): these calls carry no `log.provider_key_id`, so without it the
credential dashboard misses them.

`provider_key.audience` lists the organization kinds a managed credential serves,
exactly (NULL: `variant` and its fallback decide). Every selection goes through
`narrowManagedKeysToVariant`; a path that starts new work on a credential by
id checks `managedKeyAdmitsKind` (polling a submitted video job does not: it stays
on the key that created it). Internal calls pass the organization's id to
`resolveContentFilterCredential` and `hasContentFilterCredential` for it. The admin
API refuses a save that leaves only some kinds without a credential for the content
filter (`internal-check-coverage.ts`); a check skipped anyway counts in
`content_filter_checks_skipped_total`.

`spreadModerationKeys` (admin content filter setting, off by default) spreads
OpenAI moderation, `/v1/moderations` included, over the eligible managed keys
(`lib/moderation-key-spread.ts`). It changes only who goes first: tiers
(internal-only, dedicated) and eligibility stay, a key is passed over while its
429's `retry-after` runs and a healthy one is free, and with none free the usual
order applies. Exclude a key with `excludedKeyIds`, never `filter`: filtering out
every key of a variant falls back to the `default` ones.

## Stored responses

`responses/tools/response-state.ts` stores a response as a record plus items in
Redis, or, with `RESPONSES_STORAGE_GCS_BUCKET` and the `responses_archive` admin
setting (off by default), as one compressed bundle: Redis first, uploaded in the
background, and only a finished upload drops the Redis TTL to an hour. Storing
never fails or delays the request. A read that cannot reach the bucket throws
`StoredResponsesUnavailableError` (503), never "not found". Reads keep
asking the bucket after the setting is turned off, so old responses stay
readable; only a setting that was never used skips it. A delete removes the
object before it is confirmed, except on legal hold, where it only hides the
response. Conversations, background state and tombstones stay in Redis.

## Errors

Keep `getFinishReasonFromError` conservative. It lives with the neutral texts and
account wording in `packages/shared/src/provider-errors/`, shared by the gateway
and the worker.

A provider's 409 or 429 should never reach the customer as 409/429; only LLM
Gateway's own limits answer 429. In chat a provider 409 or 429 is
`upstream_error` (`getFinishReasonFromError`), so the gateway retries and falls
back; with nothing left, non-streaming chat answers 500 or 502 "All provider
attempts failed", and streaming chat sends an SSE `error` event. That is
intended. A request pinned to a provider we switched off (cap of 0) is our
failure too: 5xx naming the pin (`pinned-provider-error.ts`), never a 429.
Exception: a blocked safety identifier is `client_error` whatever the status
(see below) and is never retried.

The non-chat endpoints (moderations, embeddings, speech, transcriptions, OCR,
rerank, search, decisions) rotate to the provider's other keys, then pass the
terminal upstream answer through `providerAccountErrorResponse`
(`lib/provider-account-errors.ts`). On a platform key anything classed
`gateway_error` or `upstream_error` answers 5xx with neutral text (4xx becomes
502); a client error that mentions keys, billing or projects keeps its status
but loses the text. On a customer's own key an account error is a 502 with the
provider's text. Real client errors pass through, as does a 403 for a raw voice
id the customer sent. `Retry-After` on the 502 means throttled: the batch worker
requeues without counting the attempt, so keep it off other 502s.
`x-should-retry: false` stops pointless SDK retries. New endpoints call the
helper the same way.

Chat keeps its own statuses and hides the same texts: HTTP errors take
`platformErrorMessage`, errors inside a stream `streamErrorBody` (same file).
Both need the customer's own body as `request`: a wording the provider quotes
from it, such as a tool field `billing`, does not count (`namesAccount`). A
refused request keeps its `code`, `param` and `details.error_code`
(`hiddenErrorFields`).
Network errors on every endpoint take `clientFacingUpstreamFailureMessage`. A
message the gateway writes itself stays readable only if `customer-log.ts` in
`packages/shared` lists it.

`/v1/videos` does the same once key rotation and provider fallback are
exhausted. `fetchUpstreamJson` throws `UpstreamVideoError` with the upstream
headers and raw body, also for an error inside an HTTP 200; a provider with its
own shape for those passes a reader (`readMinimaxVideoError`). The route writes
the log row itself, because the rejection log skips 5xx answers. Fal and Kling
preview submissions rotate only on 401, 403 or our own key cap, since any other
failure may already be charged.

`inspectImmediateStreamingProviderError` holds a stream (up to 4 MB) until its
first event the client can read, so an earlier error still retries. An event
type that `transformStreamingToOpenai` turns into nothing readable belongs in
`isHiddenStreamEvent`; text, visible reasoning, refusals, tool calls and encrypted
reasoning release the stream and make later errors final. So do an opened message
item and a role-only chat-completions chunk, although they carry no text yet.
When the client leaves a held stream that reported usage or started a response,
the held events replay into the normal parser and bill there.

A canceled request that reached the provider and has no reported prompt usage
goes through `estimateCanceledPromptUsage`, streamed or not, unless
`BILL_CANCELLED_REQUESTS` is off: it prices the prompt from the conversation's
last reported turn, kept in Redis as counts (`prompt_usage:*`). The invariants,
tested in `test-utils/canceled-request-cost.ts` per endpoint: a canceled request
never costs more than the same request completed when there is any sign of what
the provider has cached (an earlier turn, the same instructions in another
conversation, or a Redis read that failed, which counts as cached), never 0
once the provider was called unless the model is free, and is one log row. Every
completed request writes an entry: keep its expiry at an hour or less. Its
`estimatedCost` is false only when the provider counted everything, reasoning
and images included. Images added since the last turn count by size, below what
providers count. The key covers the messages, tools, native web search tool and
response format; a new field that changes the
provider's whole cached prefix belongs in `Prompt`. An estimate never replaces a
reported count, and cache writes end at the last marked block of the sent body.
A completed request that will be remembered (prompt count reported, not free)
hashes its whole prompt for this, through `digestMessage`: it gives the event
loop back after a millisecond and only samples images and files. `toolsJson`
writes the tools in one go, so never with a replacer. `countTokens`
tokenizes in a worker thread, and only what a canceled request has to estimate,
never a completed one. Price with `least`: its ratios are the lowest that public
tokenizers reach per script. Use `most` to tell whether the provider may have
cached the prompt, so that a repeat is not charged in full. Count everything one
charge depends on in one call: when a count fails, all are estimated. Add a
model to `PUBLISHED` only when OpenAI's own `tiktoken` maps it.

`abandonedResponseMiddleware` cancels the body of a response whose client is
gone, so that its writer finishes. It has to stay the outermost middleware.

A canceled stream bills the provider's latest output count plus an estimate of
the output delivered after it (`canceledStreamOutputTokens`), never the larger of
the count and an estimate of everything: some providers send a running count.
Record a count only after the event's own output is added. Anthropic's
`message_start` count covers no output, so there the larger of the two is billed;
every other early count (hidden reasoning) is real. A 0 is no count, and a count
of reasoning alone covers no text. The reported prompt and cache tokens apply in
every case.

A video job gets its `error` from `clientFacingVideoJobError` in
`packages/shared/src/video-job-errors.ts`: in the gateway for the answer to the
submission, in the worker for every status poll. On a platform key the
provider's text survives, without `details`, only when a code or a moderation
block says the request was refused (`platformVideoJobError`); everything else,
unknown codes and wording included, becomes the neutral text. A provider with
its own codes needs them mapped there, or its request errors read as neutral.
The provider's answer stays in `upstreamStatusResponse` and on the log row.
A submission answer that is already finished with an error is a failed job, even
if its status says it succeeded (`getFinishedVideoError`). AtlasCloud, Alibaba,
MiniMax and fal jobs start as `queued` and fail at the first status poll instead.

Generic 4xx wording such as "X is not supported for this model" or
`unsupported_content_type` stays a client error: users sending wrong requests
produce the same text, and reclassifying it triggers pointless fallback. When a
deployment rejects a capability the catalogue claims, fix that mapping's flag in
`packages/models` (e.g. `vision: false`). If asked for a broad reclassification,
raise the misclassification risk and confirm first.

A blocked safety identifier (`hasBlockedSafetyIdentifierError`) is a
`client_error` ahead of every status rule and never degrades key health: the
identifier is per organization, so another key or provider would only evade the
block. `reportBlockedSafetyIdentifier` queues a child-safety review case (review
only, never a suspension) only when the attempt sent the organization's
identifier (platform credential, forwarding on, `forwardsSafetyIdentifier`
provider): a BYOK or custom endpoint can fake the error. A Redis window keeps it
to about one hit per organization per hour fleet-wide (a write that outlives its
60-second claim can add one more), so content-filter evidence stays in the case
view.

## Content filter

The self-hosted classifier (`LLM_CONTENT_FILTER_INTERNAL_URL`) is stateless and
receives only the prompt. Every verdict, passes included, is stored on the log's
content filter response, the only record, with the raw verdict: harm score,
`minor`/`english` flags, the `stage2` second-opinion review on reviewed
blocks, the unsalted `prompt_fingerprint`, and the salted `fingerprint` while
the classifier runs with its hash-all option. Exports, including the
pseudonymized vendor sample, are in the `internal-classifier` skill.
Customer-facing log APIs never return the content filter log columns.

The EU gateway (`GATEWAY_REGION=eu`) reads `content_filter_eu` instead,
normalized by `toEuContentFilterSettings`: only the in-cluster internal
classifier runs, with no shadows, image moderation, flagged payload copies or
stored fingerprints; the OpenAI and Jev call sites refuse in EU mode.

`blockGroups` (`csam`, `sexual`, `cyber`; null blocks every violation) and
`additionalBlockGroups` select what blocks. Names and groups map in
`packages/shared/src/content-filter.ts`; the admin form builds its hints from
it. Internal rule names stay in that mapping, never in the form, tests or docs.
Never move a name into another group: that changes what stored settings
block. Add new groups only to `CONTENT_FILTER_ADDITIONAL_BLOCK_GROUPS`, stored
under their own keys (`additionalBlockGroups`, `matchedAdditionalGroups`),
because older pods reject an unknown value in the original ones. They never
feed payload preservation, the fallback or the customer message.

The three provider lists match by plain id, so ids outside the catalogue work.
A stored id leaves a list only through `providerEdits.<list>.remove`; without
`providerEdits`, a whole list that lacks a stored id answers 409. Every save writes a
`content_filter_settings.update` entry to `platform_audit_log`.

Shadow classifiers (`shadowClassifiers` setting) score the same requests
detached from the client and, the fallback below aside, never block or delay a
request; the log row waits for them. Their verdicts land in the evaluation's `shadows` and in the hourly
stats under role `shadow`. Compare classifiers by grouping on `classifier`,
not role, and leave out role `fallback`.

`decidingFailureFallback` (`off` | `monitor` | `enforce`) lets the first shadow
with a verdict decide when the deciding classifier left the text without one
(`chat/tools/content-filter-fallback.ts`). It lands in `evaluation.fallback`;
the evaluation's own `violation` and `action` stay the deciding classifier's,
so check a block with `isContentFilterBlocked`, never `action`. It reads text
scores only and must not feed child-safety review, suspension, child-safety
stats or the low-trust image gate. Hourly stats count it under role `fallback`,
on top of the same verdict's `shadow` row; flagged payloads store it as
classifier `fallback:<name>` (`parsePayloadClassifier`).

With `preserveFlaggedPayloads` on, a deciding verdict matching a `preserveFlaggedGroups` group (default `csam`, `sexual`; only `csam` under ZDR; Enterprise
orgs only with `preserveFlaggedPayloadsEnterprise`, since their agreements
promise metadata-only logging) stores
an encrypted, media-hashed copy of the request (capped at 1 MiB, oldest messages
dropped first) in `content_filter_flagged_payload`, never in
`log`, detached from the request (`chat/tools/flagged-payload.ts`). Every
`startTieredContentFilter` caller passes an `origin`. Only full-access admins
read the table, through `/admin/content-filter/flagged-payloads`, and each
access writes `platform_audit_log`.

`chat/tools/child-safety-review.ts` checks the full outcome (shadows included) for a
high-confidence child-safety hit (`childSafetyReview` setting, on by default
only with `HOSTED=true`) and, detached,
calls `openChildSafetyReviewCase` (`packages/db`), which groups hits into one
open case per organization and may suspend young, low-spend organizations
(`status: "inactive"`, `blockReason: "child_safety_review"`, rejected by
`getOrganizationBlockReason`). Other detectors call the same helper.

`chat/tools/low-trust-sexual-images.ts` (`lowTrustSexualImages` setting) gates
low-trust organizations' image requests: `resolveTieredContentFilterPlan` gets
the request's image input/output, moderates them on every provider and awaits
the verdict, and `applyLowTrustImageGate` marks the deciding evaluation blocked
(`lowTrustImageBlock`). Callers with image inputs pass the `imageRequest` argument.

Every classifier fails open. OpenAI moderation retries a network error or 5xx
once and a 429 up to twice, preferring another key and honoring its retry delay.
A rejected internal-only key is swapped once. An incomplete OpenAI check logs
once per request and again only if a later check escalates from warning to error.
The log carries organization, input type, status and known codes, not upstream
messages. `content_filter_moderation_outcome_total`
counts outcomes per text batch or picture, not per attempt. Text chunk and
inline picture verdicts live in Redis for an hour, keyed by org-scoped HMAC. Only
a verdict with a valid score for every category is stored or reused. Picture keys include the image bytes, MIME type, model and moderation
endpoint. Cache hits apply current thresholds; mutable image URLs aren't cached.

The env filter, the deciding check and the shadows of a request share one OpenAI
call per image and its result (`chat/tools/shared-image-moderation.ts`), each on
its own signal and budget. The deciding check and the shadows share a failure
too. An image the env filter failed on goes out once more for the checks after
it: they get `withoutFailedImages(imageModeration)`. Pass the request's
`imageModeration` to a new check that reads images; never keep it past the
request. A model fallback hop or follow-up search round is its own chat request
and moderates again.

## Logging, streaming, shutdown

- Pass `{ retentionLevel }` to every `insertLog` call; the one-argument form drops payloads for retaining orgs.
- Log a pre-provider rejection in `chat.ts` with `logGatewayRejection` before throwing; `app.onError` writes no log.
- Import `streamSSE` from `apps/gateway/src/lib/pending-work.ts`, not `hono/streaming`, so graceful shutdown waits for the billing tail.
- Remove every listener on the request's signal, and every timer, on each way out: in a stream callback with `onEnd`, elsewhere in a `finally` whose `try` starts right after. One left behind keeps the request and its body for the life of the process (`request-memory.spec.ts`).
- From response-lifecycle callbacks (`close` handlers, middleware `finally`), send Redis commands through `redisClient.pipeline().<cmd>().exec()`. An auto-pipelined bare command there can wedge the shared client.
