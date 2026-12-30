---
name: add-model
description: Add, verify, deactivate or reprice a model/provider mapping in packages/models - pricing, capability and reasoning-effort metadata, regions and regional keys, Azure deployments, scoped TEST_MODELS e2e, image/video playground options. Use when the user asks to add a named model on a provider, create a provider mapping, add or remove a provider, check model pricing, verify a model, retire a model, or change packages/models/src/models.
---

# Add a model

Prove every declared value against the live provider. A wrong price mis-bills
every request until someone audits it; a wrong capability flag routes traffic to
a deployment that 400s. Values handed to you in a prompt or PR are unverified —
re-derive them.

## Providers

Third-party inference providers onboard only through
[Airside](https://airside.llmgateway.io), the self-serve provider portal. Never
add a new provider or its mappings here on someone's behalf; if asked to, stop
and point the user to https://airside.llmgateway.io. A maintainer adding a
provider to the catalogue on our own account (e.g. Cloudflare Workers AI) is
not onboarding and belongs here. It needs a `providers.ts` entry with its API
key env var in `env.required`, and endpoint wiring in
`get-provider-endpoint.ts`. If its replayed reasoning payloads only verify on
that provider (`encryptedReasoning`), read `references/reasoning-providers.md`.

A provider fully configured in Airside may have its static definition and
mappings removed. Its active claim, endpoint, credentials, listings, and profile
become the source of truth; no claim conversion or catalogue-parity check is
needed. Missing Airside models stop being offered. Keep shared canonical models
and historical DB rows. Remove provider-specific adapters only when no longer
needed.

Never write a database migration that changes a specific model, provider,
mapping or Airside listing. Static mappings change in `packages/models`. An Airside
listing changes in Airside or admin; a maintainer delists one under **Admin →
Providers → the provider → Airside listings**; there is no scheduled delist.
Deactivating a static mapping does not stop an Airside listing under the same
model id, so list the active ones in the PR.

Removing a provider from the catalogue deactivates its catalogue mappings, and
its database row unless Airside uses it, at the next worker start; nothing has to
be cleaned up by hand.

Configure new production platform credentials in **Admin → Provider credentials**.
Use `LLM_*` environment keys for local testing, not production credential setup.

## 1. Scope

List every `(model, provider, region)` triple that is new or changed. Regions in
a `regions: []` array are separate mappings with their own prices and e2e cases.
Report results per mapping at the end.

```bash
gh pr checkout <n>   # someone else's PR; sets the upstream too
git diff origin/main...HEAD -- packages/models/src/models/
```

## 2. Where things live

| What                                        | Where                                                                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Definitions, field docs                     | `packages/models/src/models/<family>.ts`; types in `packages/models/src/models.ts`                                                   |
| Providers, env vars, regions, service tiers | `packages/models/src/providers.ts`                                                                                                   |
| Catalogue invariants                        | `packages/models/src/model-metadata.spec.ts`, `packages/models/src/providers.spec.ts`, `packages/models/src/realtime-models.spec.ts` |
| Cost engine                                 | `packages/actions/src/costs.ts`                                                                                                      |
| Token extraction                            | `apps/gateway/src/chat/tools/extract-token-usage.ts`, `apps/gateway/src/chat/tools/parse-provider-response.ts`                       |
| Request shaping                             | `packages/actions/src/prepare-request-body.ts`                                                                                       |
| New-provider endpoint wiring                | `packages/actions/src/get-provider-endpoint.ts`                                                                                      |
| e2e                                         | `apps/gateway/src/*.e2e.ts`, split by chat behavior and endpoint capability                                                          |
| Playground options                          | `apps/playground/src/lib/image-gen.ts`, `apps/playground/src/lib/video-gen.ts`                                                       |

## Catalogue rules

Apply these to every change in `packages/models`:

- Write each model and provider mapping in full as a plain object literal in the `models` array. Duplicated fields are preferred here; small shared `const` values are fine, but no helper (e.g. `makeModel(...)`) builds definition objects.
- A mapping on `origin/main` is never removed: historical usage and analytics reference it. Retire it with `deactivatedAt: new Date("YYYY-MM-DD")`. Mappings added only on the current branch may be removed. Exceptions: a whole provider may be removed once its `deactivatedAt` has passed, or with explicit user authorization when it stopped serving, and an Airside-configured provider per [Providers](#providers). Keep shared canonical models, logs, usage aggregates and history.
- Set `deactivatedAt` at least 7 days out for a mapping that still serves live requests, or on the provider's announced retirement date. A same-day or retroactive date requires the mapping to be unable to serve any live request today, or to now serve a different model: when the upstream retires the model or repoints its `externalId` (an alias moved to a new snapshot), deactivate the old mapping on that date, route traffic to a new model entry, and set `replacedBy` to its id on the old mapping so the `410` names it. Move any virtual alias (`aliasesAreVirtual`, e.g. `-latest`) to the new entry in the same change. A rejected parameter, a missing capability, or flaky quality is a metadata fix (`jsonOutput`, `vision`, `reasoningEfforts`, `supportedToolChoices`, `stability: "unstable"`, `test: "skip"`) or a gateway fix; leave the mapping active and say so in the PR.
- Write per-token prices (`inputPrice`, `outputPrice`, `cachedInputPrice`, …) in `e-6` notation so the coefficient reads as USD per million tokens (`"1.4e-6"`). `requestPrice` (flat USD per request) and `perSecondPrice` are exempt.
- One model definition has at most one mapping per `providerId`; regional variants go in that mapping's `regions` array. Lookups key on `(providerId, region)`, so a second same-provider mapping silently resolves to the first and bills at its prices. A distinct upstream deployment (e.g. a priority router with its own `externalId` and pricing) gets its own model entry and `id`.
- A mapping with both `peakPricing` and `regions` gives every region with its own rates its own full `peakPricing` block; flat overrides alone inherit the base peak tiers.
- When the provider prices each context-length band by time of day, give every `pricingTiers` entry its own `peakPricing` (`peak`/`offPeak` rates); the schedule stays on the mapping or region. Don't model limited-time promotional discounts.
- Identify models by `model.id`, scoped by `providerId` and optional `:region`. `externalId` is only the upstream API identifier: keep it out of URLs, selectors, billing and analytics keys, and lookups, including fallbacks.
- Let metadata fields speak for themselves. Comment only behavior the metadata cannot express that a maintainer needs, such as the operational cause of `stability: "unstable"` or `test: "skip"`. Sources, verification, and pricing choices go in the PR body.

## 3. Pricing

Billing is tokens: `calculateCosts` multiplies token counts by the mapping's
per-token prices, and no code path reads a provider-reported cost. So research
the per-token rate card, then verify the token semantics — the more common
failure.

**Rates.** Use the provider's current first-party pricing page or metadata
endpoint and record its units. Use aggregators only as a cross-check. Verify
cached rates, context-length bands, and regional rates independently; do not
derive or round them when the provider publishes exact values.

**Token semantics** — establish each from a live `usage` block:

- Reasoning inside `completion_tokens`? `normalizeCompletionTokens` in
  `extract-token-usage.ts` adds reasoning only when the reported total equals
  prompt + completion + reasoning; otherwise completion is billed as reported.
  Verify both streaming and non-streaming extraction against the provider's
  `usage`.
- Cached tokens inside `prompt_tokens`? `costs.ts` assumes yes and subtracts
  them.
- Cache writes priced (`cacheWriteInputPrice`, `cacheWriteInputPrice1h`)? A
  missing 1h rate silently bills 1h writes at the 5m rate.

**Reconcile.** Pin the provider and vary the prompt (Redis caches on the body):

```bash
curl -N "${GATEWAY_URL:-http://localhost:4001}/v1/chat/completions" \
  -H "Authorization: Bearer test-token" -H "x-no-fallback: true" \
  -H "Content-Type: application/json" \
  -d '{"model":"<provider>/<model>","messages":[{"role":"user","content":"hi"}]}'
```

For one small and one large request (crossing a tier boundary where there is
one): token counts must match between the upstream `usage` and the `log` row,
and a hand-computed cost must match `log.cost`. Where a provider echoes its own
cost, compare that too as a cross-check; it is not a billing input. Investigate
every mismatch instead of inferring a discount from its shape.

If a handed-in price, first-party rate card, and measurement disagree, reconcile
the units and token semantics before changing the catalogue. Do not choose one
without explaining the mismatch.

## 4. Metadata

Probe the deployment. The same model differs between providers, and an
`externalId` bump can silently drop a capability.

- `contextSize` / `maxOutput` — probe with an oversized prompt and read the
  rejection; listings under- and overstate.
- `vision` / `audio` / `document` — routing skips mappings lacking them. A
  deployment that 400s on images gets `vision: false`, never an error-text
  classification rule. `audio.e2e.ts` covers audio input.
- `maxChatInputImages` — set it when the upstream caps images per chat request
  (counted across every message), so routing skips the mapping above the cap.
- `supportedToolChoices` — probe `auto`, `none`, `required`, named function.
  Unlisted modes are downgraded to `auto`. Some deployments accept `required`
  only with thinking off.
- Capability combinations — probe tool calls and structured output with
  reasoning both enabled and disabled. If a capability only fails while
  reasoning is on, do not immediately flatten the mapping to `tools: false` or
  `jsonOutput: false`: first check `ProviderModelMapping` and request shaping
  for an existing conditional compatibility mechanism. If none can express the
  result, call out the gap instead of misrepresenting the standalone capability.
- `jsonOutput` / `jsonOutputSchema` — probe `json_object` and `json_schema`
  separately.
- `supportedParameters`, `supportsDeveloperRole`, `supportsAssistantPrefill`,
  `serviceTiers`, `stability`, `test` — probe before declaring; semantics are
  in the field docs in `packages/models/src/models.ts`.
- `dataPolicy` — overrides the provider's data policy for compliance checks
  when the model's retention differs (Fable on Bedrock needs `aws_review`).
- `releasedAt`, plus an `output` entry per capability flag — both enforced by
  `model-metadata.spec.ts`.
- `openWeights: true` (model level) — only when the creator publishes the
  weights for download; cite the release in the PR. Leave it unset on hosted
  speed tiers and routers of an open model, and on any variant whose own
  weights are not published. It drives the
  `/rankings` open-weight filter.

Follow the comment rule in [Catalogue rules](#catalogue-rules).

## 5. Reasoning efforts

Efforts are forwarded as-is, so a declared tier the upstream rejects is a 4xx for
users, and each declared tier becomes an e2e case. Probe `none | minimal | low |
medium | high | xhigh | max` individually and declare the accepted subset in
ascending order — docs and reality diverge often, including between chat
completions and the Responses API.

| Toggle                                     | Field                                |
| ------------------------------------------ | ------------------------------------ |
| Standard effort tiers                      | `reasoningEfforts` alone             |
| Thinks by default, vLLM chat-template flag | `chatTemplateThinkingKey: "<key>"`   |
| Off by default, needs an enable flag       | `requiresEnableThinking: true`       |
| Off only via `thinking: {type:"disabled"}` | `requiresDisableThinkingParam: true` |
| Explicit token budget                      | `reasoningMaxTokens: true`           |
| Anthropic adaptive thinking                | `reasoningMode: "adaptive"`          |
| Reasons but returns no reasoning content   | `reasoningOutput: "omit"`            |

Verify the toggle takes effect rather than just returning 200 — a provider can
accept `enable_thinking: false` and still return `reasoning_content`. Declare it
only on mappings where it works.

Gemini 3+ efforts become `thinkingLevel`; an undeclared tier rises to the next
declared one, so declare `reasoningEfforts` from a `thinkingLevel` probe
(`minimal` 400s on several models). Google is retiring `thinkingBudget` and
sampling params: omit `reasoningMaxTokens` where a budget 400s, and give 3.6+
mappings a `supportedParameters` list without `temperature`/`top_p`.

## 6. Image, video, and other endpoints

Probe the size/quality/duration grid; rate cards list tiers deployments refuse.
Leave rejected values off the mapping and record the accepted grid in the PR.

**Video** — `supportedVideoSizes`, `supportedVideoDurationsSeconds`,
`supportedVideoDurationsSecondsImageToVideo`, `supportsVideoAudio`,
`supportsVideoWithoutAudio`, `perSecondPrice`, model-level
`maxVideoDurationSeconds`. The studio derives its menus from those, but
frame/reference input is gated by hardcoded allowlists in
`mappingSupportsVideoRequest` and the `supportsVideoFrameInput` /
`supportsVideoReference*Input` helpers — add the model there, matched on root
model id, never `externalId`. Cover it in `video-gen.spec.ts`.

**Image** — `perImagePrice` (keyed by resolution, or `"<quality>/<resolution>"`
when both are priced), or `imageOutputPrice` + `imageOutputTokensByResolution`;
`imageInputPrice` / `imageInputTokensByResolution` for edit models;
`imageInputRequired` when it cannot run text-only. A `perImagePrice` map without
a `"default"` key falls back to its most expensive tier, so a wrong key
overcharges silently. `getModelImageConfig` contains hardcoded model-id logic;
inspect and update it when its defaults do not match the new deployment. If a
newly priced knob isn't forwarded by
`prepare-request-body.ts`, you price tiers you never serve. Cover it in
`image-gen.spec.ts` and `costs.spec.ts`.

These fields also build the price tables on model pages and cards
(`getMediaPricing` in `packages/shared/src/media-pricing.ts`); its spec fails an
image or video mapping without a price, except `svgOnly` ones, which bill text
tokens. When a provider meters image tokens by quality, set
`imageOutputTokenEstimates` from its published figures; the tables ignore it on
a mapping that has `imageOutputTokensByResolution`.

| Flag                | Prices                                                       | e2e                     |
| ------------------- | ------------------------------------------------------------ | ----------------------- |
| `imageGenerations`  | above                                                        | `images.e2e.ts`         |
| `embeddings`        | input tokens only                                            | `embeddings.e2e.ts`     |
| `speechGenerations` | `outputAudioPrice`, `inputCharacterPrice`, `supportedVoices`, `supportedSpeechLanguages` | `speech.e2e.ts`         |
| `transcriptions`    | `inputAudioHourPrice`                                        | `transcriptions.e2e.ts` |
| `ocr`               | `ocrPagePrice`                                               | `ocr.e2e.ts`            |
| `rerank`            | token prices                                                 | `rerank.e2e.ts`         |

`realtime` and `realtimeTranscription` mappings run in `realtime.e2e.ts` and
`realtime-transcription.e2e.ts`; `realtime-models.spec.ts` fails any realtime
mapping missing its per-modality token prices.

Image and video are the one docs exception to never enumerating models: update
`apps/docs/content/(gateway)/features/{image,video}-generation.mdx`.

## Provider runbooks

- Azure mapping or deployment limits: read `references/azure.md`.
- Alibaba mapping, 401s or regional keys: read `references/alibaba.md`.

## Inference locations

Every `regionConfig` region needs an entry in `REGION_INFERENCE_LOCATIONS`
(`packages/models/src/inference-location.ts`); an `eu` entry cites the
provider's own docs. A region is `eu` only if inference cannot leave the EU: UK
and Switzerland are `uk` and `ch`. The one exception is EEA-only residency
(Norway, Iceland, Liechtenstein apply the GDPR directly), accepted for Mistral;
say so in the entry's comment and in `eu-endpoint.mdx`. A provider without a `regionConfig` that
runs every request in one place, whatever the key, goes in
`PROVIDER_INFERENCE_LOCATIONS`; unlisted providers, and listed providers'
mappings that carry a region (Airside listings), are `global`. An `eu` entry here also passes the
provider's default base URL host in `eu-residency.ts`, and only that host.

- Bedrock `eu` profile: destinations differ per model. Before adding an `eu`
  region, check the model card's "Geo: EU" table: the eu-central-1 source row
  must list EU regions only. Then add the model to the verified list in
  `inference-location.spec.ts`.
- Alibaba `eu-frankfurt` is EU only when the Frankfurt workspace uses the EU
  service deployment scope; the Global scope can run anywhere.

## 7. Verify

Use the `verify` skill to launch an isolated stack so another worktree cannot
corrupt the run.

The gateway resolves models from the catalogue, so a rebuild is enough for API
requests. The playground and dashboard read the DB via `/internal/models`, so
run `pnpm seed` before expecting a new model in any UI.

```bash
pnpm build:core
pnpm exec vitest run --no-file-parallelism \
  packages/models/src/model-metadata.spec.ts \
  packages/models/src/providers.spec.ts \
  packages/models/src/realtime-models.spec.ts \
  packages/actions/src/costs.spec.ts

TEST_MODELS="<provider>/<model>" FULL_MODE=true pnpm test:e2e
```

Add the relevant action and Playground specs when those files changed. Run all
tests against the isolated database required by `AGENTS.md`.

- Scope e2e with `TEST_MODELS` (required by `AGENTS.md`), and don't invoke the
  `*.e2e.ts` files one by one. It overrides `test: "skip"`, takes regions as
  `provider/model:region`, and fails loudly when an entry matches no mapping.
- For mapping-only changes, the scoped local run is the e2e result for review:
  every selected mapping must pass. Required CI checks still gate the merge;
  never auto-merge while one is red.
- `FULL_MODE=true` expands the per-effort cases and includes free models.
- `pnpm test:e2e` loads `.env`; use credentials already in `.env`/`.envrc`,
  never touch password managers or other credential stores.
- API key env names aren't derivable from the provider id — read
  `env.required` from `providers.ts`. Vertex provider variants use different
  credentials, and keys can be region-scoped; do not infer either from the
  provider display name.
- e2e asserts shape, not cost — the §3 reconciliation is the only pricing check.

For image/video models, open the studio and confirm the offered
sizes/qualities/durations match exactly what the deployment accepted in §6.

## 8. When something fails

| Symptom                                       | Cause                                                                                                      |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| JSON output cases fail                        | deployment rejects `response_format`; set `jsonOutput: false` and drop it from `supportedParameters`       |
| Reasoning-effort case 400s                    | trim the tier from `reasoningEfforts`                                                                      |
| Forced tool_choice 400s                       | narrow `supportedToolChoices`                                                                              |
| Vision case 400s                              | `vision: false` on that mapping                                                                            |
| Cost ~2x the provider's on reasoning requests | reasoning double-counted — check `normalizeCompletionTokens` against the provider's `usage` totals         |
| Cost far below on reasoning requests          | reasoning tokens never extracted (nested `completion_tokens_details`)                                      |
| Cost mismatch only on long prompts            | wrong or missing `pricingTiers` band                                                                       |
| Manual curl hits the wrong provider           | missing `x-no-fallback: true`                                                                              |
| `max_tokens` case returns no content          | reasoning spends the whole budget; declare the tiers the deployment actually honours in `reasoningEfforts` |

If a failure predates the change, fix what's in scope and say in the PR that it
also fails on `main`. A failing case never retires a live mapping; see
[Catalogue rules](#catalogue-rules).

## 9. Finish

`pnpm format`, `pnpm build`, conventional title, then the `pull-request` skill.

Never merge — and never enable auto-merge on — a mapping that does not actually
work: it could not serve a live request, or its scoped e2e fails with no fix
available from our side. `test: "skip"` removes a mapping from default e2e
selection; `stability: "unstable"` also removes it from normal routing. Neither
makes the model work. Say plainly that it does not work and why, leave the PR
open, and hand the merge decision to the user. Same for prices nobody could
verify.

The PR body carries the evidence:

- Per mapping: external id, prices, context, max output, capabilities.
- How each price was verified — rates, token counts, hand-computed cost,
  `log.cost`.
- Reasoning tiers accepted vs rejected; for image/video, the accepted grid.
- The scoped e2e command and its result per mapping.
- Anything corrected from the handed-in values, with both numbers.
- Anything not verified, and why.
