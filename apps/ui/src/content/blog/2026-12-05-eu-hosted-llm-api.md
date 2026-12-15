---
id: "blog-eu-hosted-llm-api"
slug: "eu-hosted-llm-api"
date: "2026-12-05"
title: "EU-Hosted LLM API with Zero Data Retention, Now on LLM Gateway"
summary: "Hetzner's Inference API is now on LLM Gateway: an EU-hosted LLM API from a German company, with zero data retention and no training on prompts. Here is what it serves, how to call it with the OpenAI SDK, and how to keep a whole organization on EU-based providers."
categories: ["Announcements", "Integrations"]
faqs:
  - question: "Is there an LLM API hosted in the EU?"
    answer: "Yes. Hetzner's Inference API, available through LLM Gateway as the hetzner provider, serves open-weight models from Hetzner's own data centers in the EU. Hetzner Online GmbH is headquartered in Germany, does not train on API data, does not log prompts and declares a zero-day retention period."
  - question: "Which models can I run on Hetzner through LLM Gateway?"
    answer: "GLM-5.3 and GLM-5.3 Flash for chat, reasoning, tools and structured output, Aleph Alpha's Kolibri 1 for German and English reasoning, and BGE-M3 for multilingual embeddings. The Hetzner provider page lists the current models and prices."
  - question: "How do I make sure requests never leave EU-based providers?"
    answer: "Pin a single request with the provider prefix, for example hetzner/glm-5.3. To enforce it for a whole organization or API key, use a provider compliance policy on the Enterprise plan: select the EU countries you allow under Provider Headquarters and turn on Zero data retention. Requests that no compliant provider can serve are rejected before any data leaves the gateway."
  - question: "Is the LLM Gateway API itself hosted in the EU?"
    answer: "The hosted LLM Gateway runs on Google Cloud. Teams that need the gateway itself inside their own EU infrastructure can self-host the AGPLv3 core; requests then go from your environment straight to the provider each one is routed to."
image:
  src: "/blog/eu-hosted-llm-api.png"
  alt: "EU-hosted LLM API concept: a glowing server rack inside a ring of twelve stars on a circuit board chip, surrounded by shields, locks and chat bubbles"
  width: 1536
  height: 1024
---

Ask a European company what slows down its AI rollout and the answer is rarely the model. It is the data protection review. Where is the prompt processed? Who stores it, and for how long? Is the provider a US company subject to US law, even if the data center is in Frankfurt? Every new provider restarts the same conversation with legal.

Today there is a simpler answer. **Hetzner's Inference API is now on LLM Gateway**: an **EU-hosted LLM API** run by a German company on its own EU data centers, with zero data retention and no training on prompts. You call it with the same key and the same OpenAI-compatible request as every other model on **LLM Gateway**.

## What makes this provider different

Most "EU region" options are a US hyperscaler's data center in Europe. That helps with data residency, but the contract is still with a US company. Hetzner is a different case:

| Fact                 | Hetzner                              |
| -------------------- | ------------------------------------ |
| Legal entity         | Hetzner Online GmbH                  |
| Headquarters         | Germany                              |
| Infrastructure       | Hetzner's own data centers in the EU |
| Training on API data | No                                   |
| Prompt logging       | No                                   |
| Retention            | Zero days                            |
| Certifications       | ISO 27001, GDPR                      |

It is the first provider in the LLM Gateway catalogue headquartered in Germany. The [Hetzner provider page](https://llmgateway.io/providers/hetzner) shows these facts with links to Hetzner's own terms and privacy policy.

## Models on Hetzner

Hetzner serves open-weight models, which is what makes the setup possible: the weights run on hardware Hetzner owns, not behind another lab's API. At launch, that means:

- **GLM-5.3**: a reasoning model with tool calling and JSON schema output, and a context window of about one million tokens.
- **GLM-5.3 Flash**: the same family with vision, for high-volume work at a fraction of the price.
- **Kolibri 1**: Aleph Alpha's 78B mixture-of-experts reasoning model, trained for German and English. New to LLM Gateway with this launch.
- **BGE-M3**: multilingual embeddings with 1024 dimensions, for retrieval over documents in any EU language.

Current prices and context sizes are on the [models page](https://llmgateway.io/models).

## Call it with the OpenAI SDK

Nothing changes in your code except the model. The `hetzner/` prefix pins the request to Hetzner; without it, LLM Gateway may route the model to another provider that serves it.

```python
from openai import OpenAI

client = OpenAI(
    base_url="https://api.llmgateway.io/v1",
    api_key="your-llm-gateway-api-key",
)

response = client.chat.completions.create(
    model="hetzner/kolibri-1",
    messages=[
        {"role": "user", "content": "Fasse diesen Vertrag in fünf Punkten zusammen: ..."}
    ],
)

print(response.choices[0].message.content)
```

Embeddings work the same way:

```bash
curl https://api.llmgateway.io/v1/embeddings \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "hetzner/bge-m3", "input": "Datenschutz beginnt beim Routing."}'
```

## Keep a whole organization on EU providers

Pinning one request is easy. The harder problem is the fallback nobody planned: a provider has an outage, a retry routes to a cheaper deployment somewhere else, and the data protection review was for nothing.

On the Enterprise plan, a [provider compliance policy](https://docs.llmgateway.io/features/compliance) closes that gap for the whole organization:

1. Under **Settings → Compliance**, turn on **Zero data retention (ZDR)**.
2. In **Provider Headquarters**, select the EU countries you allow.
3. Check the **Provider Impact** preview to see which providers stay allowed.

To restrict one API key instead, open that key's **Compliance** action and set the same requirements there.

Every requirement is fail-closed. A provider passes only when its published data policy says so, and a provider with unknown headquarters is blocked. When no compliant provider can serve a request, it is rejected before any data leaves the gateway, instead of quietly routed elsewhere. For the full picture, see [GDPR-compliant LLM routing](/blog/gdpr-compliant-llm-routing).

## When you need the gateway in the EU too

The hosted LLM Gateway runs on Google Cloud. If your policy requires the gateway itself, and its logs, to run inside your own EU infrastructure, self-host the AGPLv3 core. Requests then go from your environment straight to the provider each one is routed to, so keep the `hetzner/` prefix or a compliance policy in place to make that Hetzner. Compliance policies, guardrails and audit logs are Enterprise features in both setups.

## Run your first EU-hosted request

- **[Try LLM Gateway free](https://llmgateway.io/signup)**
- **[Hetzner provider page](https://llmgateway.io/providers/hetzner)**
- **[GDPR-compliant LLM routing](/blog/gdpr-compliant-llm-routing)**
