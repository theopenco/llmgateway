---
id: "131"
slug: "hetzner-grok-models-roundup"
date: "2026-12-05"
title: "Hetzner, Grok 4.5 and More Models"
summary: "Hetzner joins as an EU-hosted, zero data retention provider with GLM-5.3, GLM-5.3 Flash, Aleph Alpha's Kolibri 1 and BGE-M3. Also new: Grok 4.5 on AtlasCloud, GLM-5.4, GPT models on Bedrock with web search, Seedream 5.5, Seedance 2.5 Flash, Hy4, Ergo 1.0, Step 5 and Qwen4 35B A3B."
tags: ["llmgateway"]
image:
  src: "/changelog/hetzner-grok-models-roundup.png"
  alt: "A glowing server rack with a ring of stars on a circuit board chip, surrounded by chat bubbles, a picture frame, a film strip and model cubes on small pedestals"
  width: 1536
  height: 1024
---

Two weeks of catalogue work, led by a provider European teams have asked for: **Hetzner**. Every model below works with the same API key, on the endpoint for its type: chat models on `/v1/chat/completions`, embeddings on `/v1/embeddings`, images and video on their own endpoints. The [models page](https://llmgateway.io/models) always has the current catalogue and prices.

## Hetzner: EU-Hosted, Zero Data Retention

Hetzner's Inference API serves open-weight models from Hetzner's own data centers in the EU. Hetzner Online GmbH is headquartered in Germany, does not train on API data, does not log prompts and declares a zero-day retention period. It is the first provider in the catalogue headquartered in Germany.

| Model           | Type                                   | Context   |
| --------------- | -------------------------------------- | --------- |
| `glm-5.3`       | Reasoning, tools, structured output    | 1,048,576 |
| `glm-5.3-flash` | The same, plus vision, at lower cost   | 1,048,576 |
| `kolibri-1`     | Aleph Alpha's German-English reasoning | 262,144   |
| `bge-m3`        | Multilingual embeddings, 1024 dims     | 8,192     |

**Kolibri 1** is new to the catalogue: Aleph Alpha's 78B mixture-of-experts reasoning model, trained for German and English. To keep a request on Hetzner, pin it as `hetzner/glm-5.3`. To keep a whole organization on EU-based, zero-retention providers, combine the **Zero data retention** requirement with a **Provider Headquarters** filter in a compliance policy on the Enterprise plan.

## New Models and Providers

| Model                                                    | Where                                  |
| -------------------------------------------------------- | -------------------------------------- |
| Grok 4.5                                                 | AtlasCloud, next to xAI                |
| GLM-5.4                                                  | Z.ai and Baidu Qianfan                 |
| GPT-5.4, GPT-5.5, GPT-6.2 Sol, GPT-6.2 Astra and gpt-oss | AWS Bedrock                            |
| DeepSeek V4.1 Flash 1017 Ultra-fast                      | Fireworks                              |
| DeepSeek V4.1 Flash 1017                                 | Vertex AI                              |
| Ergo 1.0                                                 | AWS Bedrock and Inference.net          |
| Hy4 and Hy4 Flash                                        | DeepInfra, Hy4 Flash also on Fireworks |
| Inkling 2 Mini                                           | DeepInfra                              |
| Step 5                                                   | Together AI                            |
| Qwen4 35B A3B                                            | Alibaba                                |
| Seedream 5.5 (image)                                     | ByteDance                              |
| Seedance 2.5 Flash (video)                               | ByteDance                              |

## Retirements

- **Claude Opus 4.5** on Anthropic retires on January 22, 2027. It stays available through Vertex AI, and on AWS Bedrock until May 2027.
- **Gemini 4 Argon** on Google AI Studio retires on December 15, 2026. It stays available through Vertex AI.

## Compliance Details

- Requests to OpenAI and Azure OpenAI now carry a random `lgr_…` ID in the provider's client request ID header, stored on the request log. When a provider reports a request, the ID maps it to the exact API key and organization.

---

**[Browse all models →](https://llmgateway.io/models)** | **[Hetzner provider page →](https://llmgateway.io/providers/hetzner)**
