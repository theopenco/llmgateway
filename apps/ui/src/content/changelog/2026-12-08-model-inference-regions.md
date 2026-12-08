---
id: "134"
slug: "model-inference-regions"
date: "2026-12-08"
title: "See Where Every Model Runs"
summary: "Every provider region in the catalogue now carries an inference location. The models page filters by region, each model page shows where its deployments run, GET /v1/models returns the location per region, and Gemini and Claude on Vertex AI gain EU regions you can pin."
tags: ["llmgateway"]
image:
  src: "/changelog/model-inference-regions.png"
  alt: "A glowing globe with location pins on a circuit board chip, surrounded by a map marker, a server rack, a compass and a shield on small pedestals"
  width: 1536
  height: 1024
---

A provider's headquarters does not tell you where a request is processed. A US company can serve a model from Frankfurt, and a "global" endpoint can run it anywhere. Until now the catalogue showed raw region ids such as `eu-central-1`, and nothing said which models had a deployment in the EU. Every provider region now carries an **inference location**, and the site and API show it.

## Find Models by Region

- **Models page**: a new **Region** filter (EU, US, APAC, Global), shareable as [`/models?region=eu`](https://llmgateway.io/models?region=eu). Models with an EU deployment carry an EU chip in the table, on cards and in the provider comparison.
- **Model pages**: a **Where it runs** block lists each provider's regions with a location badge, and region tabs show a readable name instead of a raw id.
- **Provider pages**: a **Regions** section for providers with selectable regions.
- **[EU-hosted LLMs](https://llmgateway.io/models/eu)**: every model with at least one EU deployment, computed from the live catalogue on each render.

A deployment counts as EU only when the provider places inference in an EU member-state region. UK and Swiss regions get their own labels. On a provider that offers regions, a deployment without a declared region is **Global**, which means no geographic guarantee. A provider that runs every request in one place carries that location for all of its deployments. Each EU classification is backed by the provider's own documentation.

The labels describe the deployments LLM Gateway manages. With your own provider keys, the provider account matters too: an Alibaba Cloud workspace in Frankfurt with a global deployment scope can run inference outside the EU, so check the workspace scope as well.

## Inference Locations in /v1/models

The same data is in the API, so you can check it from code:

```bash
curl -s https://api.llmgateway.io/v1/models \
  | jq '.data[] | select(.id == "gemini-3.5-flash-lite") | .providers[]
        | {providerId, inference_locations, regions: [.regions[]? | {id, inference_location}]}'
```

| Field                                      | Meaning                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------- |
| `providers[].regions[].inference_location` | Where that region runs: `eu`, `uk`, `ch`, `us`, `apac`, `cn` or `global`  |
| `providers[].inference_locations`          | Every location that provider can run the model in, across all its regions |

## EU Regions on Vertex AI

Gemini models on `google-vertex` and Claude models on `vertex-anthropic` gain EU regions next to `global`: Google's `eu` multi-region for most of them, and `europe-west1` for some Claude models. Not every model has one, so check the model page or `/v1/models`. EU regions bill at Google's regional rates, listed per region in `/v1/models`.

## Pin a Region

Without a pin, routing chooses among a model's providers, and providers such as AWS Bedrock and Vertex AI serve from their default `global` region when the model has one. An EU deployment on those providers is used only when you ask for it. To keep a request on one deployment, put the provider and region in the model id and turn fallback off:

```bash
curl https://api.llmgateway.io/v1/chat/completions \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -H "X-No-Fallback: true" \
  -d '{
    "model": "google-vertex/gemini-3.5-flash-lite:eu",
    "messages": [{ "role": "user", "content": "Hello" }]
  }'
```

The response's `metadata.used_region` reports the region the gateway called. If response caching is on for the project, add `x-no-cache: true`: a cached reply is returned without calling any region.

**What a pin covers:** a region pin decides where the model provider runs inference. Request handling, logging and billing still involve LLM Gateway itself, so read the [sub-processors list](https://llmgateway.io/legal/sub-processors) alongside your own obligations.

---

**[Region routing docs →](https://docs.llmgateway.io/features/routing#regions)** | **[EU-hosted models →](https://llmgateway.io/models/eu)**
