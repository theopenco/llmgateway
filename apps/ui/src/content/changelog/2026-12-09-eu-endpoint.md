---
id: "139"
slug: "eu-endpoint"
date: "2026-12-09"
title: "EU Endpoint for Data Residency"
summary: "Send requests to eu.llmgateway.io to process prompts and responses in the EU and run models only in EU regions. Same API keys, same billing; requests never fall back outside the EU."
tags: ["llmgateway"]
image:
  src: "/changelog/eu-endpoint.png"
  alt: "A circuit board with a glowing shield-shaped gateway on the central chip, surrounded by a map pin, a server rack, a lock and a document, representing an EU-hosted AI gateway endpoint"
  width: 1536
  height: 1024
---

Teams that handle personal data of EU users often need prompts and responses to stay in the EU, and a single global endpoint makes that hard to guarantee. **The EU endpoint** at `eu.llmgateway.io` processes prompts and responses in the EU and runs models only in EU regions.

## Change One Line

Point your SDK at the EU base URL. Your API keys and billing stay the same; models are available where they have an EU deployment.

```bash
curl https://eu.llmgateway.io/v1/chat/completions \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "your-model-id",
    "messages": [{ "role": "user", "content": "Hello!" }]
  }'
```

Every response carries `x-llmgateway-data-region: eu`.

## What Stays in the EU

| Data                                                     | Location   |
| -------------------------------------------------------- | ---------- |
| Request handling, Responses API storage                  | EU         |
| Model inference and the provider's prompt cache          | EU regions |
| Billing metadata (tokens, cost, model, provider, status) | US         |
| Account and billing data                                 | US         |

- **The gateway logs and caches no content.** Data retention is always metadata only on the EU endpoint, even if your organization enabled **Retain All Data**, and gateway response caching is off.
- **No fallback outside the EU.** A model without an EU deployment is rejected with `400` and `code: "model_not_available_in_region"` instead of being routed elsewhere. Automatic and smart routing pick only among EU deployments.
- **Google Vertex AI in EU regions.** Pin a regional deployment with `provider/model:region`, for example `google-vertex/your-model-id:eu`, on either endpoint.
- **Bring your own key** works with EU-region Bedrock and Vertex keys, and with keys for providers that run only in the EU. The platform content filter screens text with our self-hosted classifier in the EU. Realtime, video generation, batches, files, the Search API, moderations and gateway-run web search are not available on the EU endpoint, and ML classifier guardrail rules run only with a classifier model that has an EU deployment.

Find the models with an EU deployment on the [models page](https://llmgateway.io/models?region=eu).

---

**[EU endpoint docs →](https://docs.llmgateway.io/features/eu-endpoint)** | **[Browse EU models →](https://llmgateway.io/models?region=eu)**
