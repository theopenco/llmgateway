---
id: "blog-llm-data-residency"
slug: "llm-data-residency"
date: "2026-12-08"
title: "LLM Data Residency: Find Out Where a Model Runs"
summary: "LLM data residency starts with a question most model pages do not answer: where does inference run? Here is why a provider's headquarters and a global endpoint tell you little, how to read the inference location of any model on LLM Gateway, and how to pin a request to an EU region."
categories: ["Guides"]
faqs:
  - question: "What is LLM data residency?"
    answer: "LLM data residency is about where your prompts and responses are processed and stored when you call a model. For the model call itself, the deciding fact is the inference location: the region where the provider runs the model. That is set by the provider deployment you call, not by the company that trained the model."
  - question: "Does an EU provider always run inference in the EU?"
    answer: "No. A provider's headquarters and its inference regions are separate facts. A US cloud can serve a model from Frankfurt, an EU company can rent capacity elsewhere, and a global endpoint can run a request in any region with capacity. Check the region of the deployment you call."
  - question: "How do I keep an LLM request in an EU region?"
    answer: "On LLM Gateway, pin the provider and region in the model ID, for example google-vertex/gemini-3.5-flash-lite:eu, and send the X-No-Fallback: true header so the gateway never falls back to another provider or region. The response's metadata.used_region reports the region that served it."
  - question: "Is an EU inference region enough for GDPR?"
    answer: "No. Where inference runs is one part of data protection. Request handling, logging and billing involve the gateway and the provider's own retention rules, so review the provider's data policy, the gateway's sub-processors list and your own obligations together."
image:
  src: "/blog/llm-data-residency.png"
  alt: "LLM data residency concept: a glowing globe with a location pin over Europe on a circuit board chip, surrounded by server racks, a map marker, a shield and a magnifying glass"
  width: 1536
  height: 1024
---

A security questionnaire asks one plain question: where is our data processed? You open the model page. It says who trained the model and which cloud serves it. Neither answers the question. The same model can run in Virginia, Frankfurt or "wherever there is capacity", depending on which deployment your request lands on.

**LLM data residency** starts with that missing fact. **LLM Gateway** now records an inference location for every provider region in its catalogue and shows it on the site and in the API, so you can look it up and pin it.

## Headquarters is not inference location

Two facts get mixed up in vendor reviews:

- **Where the company is based.** This decides which laws apply to the company. On the Enterprise plan, LLM Gateway's compliance policies can filter providers by headquarters country.
- **Where the model runs.** This decides where your prompt is processed. A provider based in one country can serve a model from another.

A US cloud serves the same model from Frankfurt and from Virginia. A provider based in Europe can run every request in its own EU data centers, or rent capacity somewhere else. You need the second fact per deployment, and until now it was buried in each provider's documentation.

## What "global" really means

Many providers default to a global endpoint. It is usually the cheapest and has the most capacity, because the provider may run your request in any of its regions. That is the trade: a global endpoint gives **no geographic guarantee**.

Regional options differ in what they promise:

| Deployment type      | What it means                                                                 |
| -------------------- | ----------------------------------------------------------------------------- |
| Global endpoint      | Runs wherever the provider has capacity                                       |
| Multi-region         | Stays inside a group of regions, such as a provider's EU member-state regions |
| Single region        | Stays in one region, such as `europe-west1`                                   |
| Single-site provider | The provider runs every request in one place, with no regions to choose       |

Two details matter for EU reviews. UK and Swiss regions are not EU regions, so LLM Gateway labels them separately. And on a provider that offers regions, a deployment with no declared region is treated as global, never as EU. Only a provider that runs every request in one place carries a single location for all of its deployments.

## Read the inference location of any model

There are three ways to look it up.

**On the models page.** The [models directory](https://llmgateway.io/models?region=eu) has a Region filter with EU, US, APAC and Global. The [EU-hosted LLMs](https://llmgateway.io/models/eu) page lists every model with at least one EU deployment. It is computed from the live catalogue, so a model appears when a provider adds an EU region and disappears when that deployment is retired.

**On a model page.** A "Where it runs" block lists each provider's regions with a location badge.

**In the API.** `GET /v1/models` returns the location for each region:

```bash
curl -s https://api.llmgateway.io/v1/models \
  | jq '.data[] | select(.id == "gemini-3.5-flash-lite") | .providers[]
        | {providerId, inference_locations, regions: [.regions[]? | {id, inference_location}]}'
```

```json
{
  "providerId": "google-vertex",
  "inference_locations": ["global", "eu"],
  "regions": [
    { "id": "global", "inference_location": "global" },
    { "id": "eu", "inference_location": "eu" }
  ]
}
```

`inference_location` is one of `eu`, `uk`, `ch`, `us`, `apac`, `cn` or `global`. Every `eu` label is backed by the provider's own documentation, and a test in our repository fails if a region is left unclassified.

## Pin a request to an EU region

Finding an EU deployment is half of it. By default, LLM Gateway routes each request to the best provider by uptime, throughput, latency and price, and providers such as AWS Bedrock and Vertex AI serve from their default global region, when the model has one, unless you ask for another. A model with an EU deployment is therefore usually served from somewhere else. To keep a request on one deployment, pin the provider and the region in the model ID and turn fallback off:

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

The response reports the region the gateway called:

```json
{
  "metadata": {
    "requested_model": "google-vertex/gemini-3.5-flash-lite:eu",
    "used_provider": "google-vertex",
    "used_region": "eu"
  }
}
```

`X-No-Fallback: true` matters. Without it, a failed request can be retried on another provider or region. With it, the request fails instead, which is what a residency rule needs.

If response caching is enabled for your project, also send `x-no-cache: true`. A cached reply is returned without calling any region, and the cache does not tell regions of the same provider apart.

Regional deployments often cost more than global ones. `GET /v1/models` lists prices per region, so compare before you move a workload. Gemini and Claude models on Vertex AI now have EU regions in the catalogue, next to the EU regions on AWS Bedrock and other providers. Each model page lists which regions it has.

## What a region pin does not cover

A region pin decides where the model provider runs inference. It is not a full data residency guarantee, and we would rather say so than let a badge imply it.

- **The gateway itself.** Your request passes through LLM Gateway for routing, logging and billing. Logs are metadata only by default. Our [sub-processors list](https://llmgateway.io/legal/sub-processors) says where that runs.
- **The provider's data policy.** Where a model runs and whether the provider keeps or trains on your prompts are separate questions. On the Enterprise plan, [compliance policies](https://docs.llmgateway.io/features/compliance) restrict routing to providers that meet your retention requirements.
- **Your own provider keys.** A pin controls which region the gateway calls, and `used_region` reports that region. It is not an attestation from the provider. With some providers, the scope configured on your own account also decides where inference can run: an Alibaba Cloud workspace in Frankfurt with a global deployment scope can run inference outside the EU. Check the account as well as the pin.

## An LLM data residency checklist

1. List the models and providers your application calls, including fallbacks.
2. Look up the inference location of each deployment on the model page or in `/v1/models`.
3. Pin `provider/model:region` with `X-No-Fallback: true` for workloads that must stay in a region.
4. Check each provider's retention and training policy, not only its location.
5. Log `metadata.used_region` from chat completions responses as a record of the region the gateway called, and keep the provider account's region settings with it when you use your own keys. A background response read back with `GET /v1/responses/{id}` does not carry that field, so use your request logs for those.

## Check where your models run

- **[Try LLM Gateway free](https://llmgateway.io/signup)**
- **[Region routing docs](https://docs.llmgateway.io/features/routing#regions)**
- **[EU-hosted LLMs](https://llmgateway.io/models/eu)**
- Related: [EU-hosted LLM API with zero data retention](/blog/eu-hosted-llm-api)
