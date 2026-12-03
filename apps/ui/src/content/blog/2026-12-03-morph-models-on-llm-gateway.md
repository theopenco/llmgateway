---
id: "blog-morph-models-on-llm-gateway"
slug: "morph-models-on-llm-gateway"
date: "2026-12-03"
title: "Morph Models on LLM Gateway, Listed Through Airside"
summary: "Morph models are now on LLM Gateway: ten open-weight deployments, including Kimi K3.1 Pro, GLM-5.3, DeepSeek V4.1 Flash, and Amazon Ergo 1.0, served from an inference stack built for coding agents. Morph listed them itself through Airside, our self-serve provider console. Here is the lineup, how to route to it, and how any provider can do the same."
categories: ["Announcements"]
faqs:
  - question: "Which Morph models are available on LLM Gateway?"
    answer: "Ten: Kimi K3.1 Pro, Kimi K3, Kimi K3 Fast, GLM-5.3, GLM-5.3 Flash, GLM-5.2, DeepSeek V4.1 Flash 1017, DeepSeek V4.1 Flash, DeepSeek V4 Flash 0731, and Amazon Ergo 1.0. The Morph provider page lists the models that are live right now with their current prices."
  - question: "How do I send a request to Morph through LLM Gateway?"
    answer: "Use your existing LLM Gateway endpoint and API key, and put the morph/ prefix before the model ID, for example morph/kimi-k3.1-pro. Add the X-No-Fallback: true header if the request must be served by Morph and no other provider."
  - question: "Do I need a Morph account or API key?"
    answer: "No. Morph is a provider behind the gateway, so requests are authenticated with your LLM Gateway API key and billed to your LLM Gateway balance."
  - question: "How did Morph get listed on LLM Gateway?"
    answer: "Through Airside, the self-serve provider console at airside.llmgateway.io. Morph claimed its carrier with a company email, registered each model with its capabilities, passed live preflight verification against its own endpoint, and filed its prices for review. Any inference provider can list the same way."
image:
  src: "/blog/morph-models-on-llm-gateway.png"
  alt: "The LLM Gateway and Morph logos joined side by side above the headline: Morph models are live on LLM Gateway, with model IDs kimi-k3.1-pro, glm-5.3, deepseek-v4.1-flash and ergo-1.0"
  width: 1536
  height: 1024
---

A coding agent spends most of its day waiting on a model. It reads files, calls tools, edits, and reads again, and each of those turns is a round trip to an inference endpoint. When that endpoint is slow or drops a long stream, the agent stalls, and so does the person watching it.

[Morph](https://www.morphllm.com) builds its inference stack for that workload. Starting today, **Morph models are on LLM Gateway**: ten open-weight deployments you can reach with the API key and endpoint you already use. Morph listed them itself through [Airside](https://airside.llmgateway.io), our self-serve provider console.

## Who Morph is

Morph describes its product as inference built for agents: frontier open-weight models served on kernels tuned for long, tool-heavy agent loops. We are not repeating speed claims here. The gateway measures uptime, time to first token, and throughput on the traffic it routes, and publishes them for every provider.

Its Airside profile declares no training on API data, SOC 2 Type II, ISO 27001, and GDPR compliance. You can read the full data policy, alongside live uptime and latency, on the [Morph provider page](/providers/morph).

## The Morph models on LLM Gateway

Every model below already exists in the LLM Gateway catalogue. Morph is a new provider for each one, so you get another option for price, speed, and failover without changing a model name.

| Model                                                        | Request as                       |
| ------------------------------------------------------------ | -------------------------------- |
| [Kimi K3.1 Pro](/models/kimi-k3.1-pro)                       | `morph/kimi-k3.1-pro`            |
| [Kimi K3](/models/kimi-k3)                                   | `morph/kimi-k3`                  |
| [Kimi K3 Fast](/models/kimi-k3-fast)                         | `morph/kimi-k3-fast`             |
| [GLM-5.3](/models/glm-5.3)                                   | `morph/glm-5.3`                  |
| [GLM-5.3 Flash](/models/glm-5.3-flash)                       | `morph/glm-5.3-flash`            |
| [GLM-5.2](/models/glm-5.2)                                   | `morph/glm-5.2`                  |
| [DeepSeek V4.1 Flash 1017](/models/deepseek-v4.1-flash-1017) | `morph/deepseek-v4.1-flash-1017` |
| [DeepSeek V4.1 Flash](/models/deepseek-v4.1-flash)           | `morph/deepseek-v4.1-flash`      |
| [DeepSeek V4 Flash 0731](/models/deepseek-v4-flash-0731)     | `morph/deepseek-v4-flash-0731`   |
| [Ergo 1.0](/models/ergo-1.0)                                 | `morph/ergo-1.0`                 |

Each model page shows Morph's current price per million tokens next to every other provider serving the same model. Models appear as they clear review, so the [Morph provider page](/providers/morph) is the source of truth for what is live.

## Route a request to Morph

Add `morph/` before the model ID. The endpoint and the API key stay the same:

```bash
curl https://api.llmgateway.io/v1/chat/completions \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "morph/kimi-k3.1-pro",
    "messages": [{ "role": "user", "content": "Refactor this module and keep the public API stable." }]
  }'
```

A few things to know:

- **Pinning.** The `morph/` prefix prefers Morph. If Morph cannot serve the request, the gateway falls back to another provider and that provider's rates apply. Send `X-No-Fallback: true` to require Morph. The [routing guide](https://docs.llmgateway.io/features/routing#provider-specific-routing) has the details.
- **Automatic routing.** Use the bare model ID, such as `kimi-k3.1-pro`, and Morph competes with every other provider for the request on expected cost, availability, throughput, and latency.
- **No second account.** Requests are billed to your LLM Gateway balance. You do not need a Morph key.

## How Morph got here: Airside

Nobody on our team wrote a Morph adapter or copied prices out of a spreadsheet. Morph did the listing through **Airside**, the console where inference providers manage their own presence on LLM Gateway:

1. **Claim the carrier.** A provider signs up with a company email. Airside checks that its domain matches the API endpoint or the published website, so nobody can list a provider they do not run.
2. **Register and verify each model.** Every model is declared with its capabilities, then preflighted live against the provider's endpoint, using the same key that later serves traffic. What passes verification is what serves requests.
3. **File prices for review.** The provider files per-million rates, our team reviews the claim and the filing, and the model goes on the board.

After that, the provider is measured like everyone else. Uptime, time to first token, and throughput come from real traffic and are published on its provider page. There is no paid placement: the best offer for a request wins it.

That is the point of Airside. A provider with a fast deployment should not need a sales cycle to reach developers, and developers should not have to wait on one to get a better price or a faster endpoint.

## Run your own models on LLM Gateway

If you operate inference, you can do what Morph did:

- Sign up at [airside.llmgateway.io](https://airside.llmgateway.io) with your company email.
- Read [Introducing Airside](/blog/introducing-airside) for how claims, pricing, and traffic work.
- Check your API against the [listing checklist](/blog/get-listed-on-ai-gateway) before you start.

## Try Morph today

- **[Create your LLM Gateway account](https://llmgateway.io/signup)** and get an API key.
- **[Browse Morph's models](/providers/morph)** with live prices and performance.
- **[Meet Morph on our partners page](/partners/morph)**.
- **[List your provider on Airside](https://airside.llmgateway.io)**.
