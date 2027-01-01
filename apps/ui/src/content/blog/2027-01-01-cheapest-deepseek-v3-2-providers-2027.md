---
id: "blog-cheapest-deepseek-v3-2-providers-2027"
slug: "cheapest-deepseek-v3-2-providers-2027"
date: "2027-01-01"
title: "Top DeepSeek V3.2 Providers in 2027: Which Is Cheapest?"
summary: "Compare three DeepSeek V3.2 providers and see when cached input changes which one costs less."
categories: ["Guides"]
faqs:
  - question: "Which DeepSeek V3.2 provider is cheapest for 20 million uncached input tokens and 4 million output tokens?"
    answer: "At public rates checked January 1, 2027, DeepInfra comes to $6.72, SiliconFlow to $7.08 and Amazon Bedrock Standard in US East (N. Virginia) to $19.80. These are hypothetical token charges before fees and taxes."
  - question: "Can I still use deepseek-chat to price DeepSeek V3.2?"
    answer: "DeepSeek moved deepseek-chat and deepseek-reasoner to V4 Flash in April 2026. Neither name pins V3.2. Use a provider's exact V3.2 identifier and the price for that deployment."
  - question: "Would 3 million more cached input tokens put SiliconFlow ahead of DeepInfra?"
    answer: "Count input tokens, not requests. For the example here, 3 million more cached input tokens on SiliconFlow save an extra $0.39 at the displayed rates. That covers its $0.36 starting gap if other charges stay equal."
  - question: "Can I use the US Bedrock price for Stockholm?"
    answer: "AWS lists separate Standard rates. The same uncached example costs $23.68 in Stockholm compared with $19.80 in N. Virginia, before fees and taxes."
image:
  src: "/blog/cheapest-deepseek-v3-2-providers-2027.png"
  alt: "Two price curves cross behind a floating coin and two stacks of tokens."
  width: 1200
  height: 630
---

Comparing DeepSeek V3.2 providers by input price alone can give you the wrong answer when you reuse a long prompt. We build **LLM Gateway** to route calls to [inference providers](https://llmgateway.io/providers) and show the cached token counts they report.

**DeepInfra** has the lowest uncached total of the three direct offers we compared on January 1, 2027. For 10,000 hypothetical requests, its token charges come to **$6.72**, or **$0.36** less than SiliconFlow. If SiliconFlow bills enough of the same input at its cached rate, it can take the lead.

## Check the version before the price

On December 1, 2025, `deepseek-chat` and `deepseek-reasoner` meant DeepSeek V3.2 on DeepSeek's own API. On April 24, 2026, [DeepSeek announced that both names pointed to V4 Flash](https://api-docs.deepseek.com/updates/). Its [current pricing page](https://api-docs.deepseek.com/quick_start/pricing) doesn't quote V3.2.

We compared public rates for direct, pay-per-token chat offers with a documented identifier for [DeepSeek V3.2](https://huggingface.co/deepseek-ai/DeepSeek-V3.2). The comparison excludes V3.2-Exp, V3.2-Speciale, batch discounts and promotional rates. We didn't send requests to these endpoints.

- [DeepInfra](https://deepinfra.com/deepseek-ai/DeepSeek-V3.2/api) and [SiliconFlow](https://docs.siliconflow.com/en/api-reference/chat-completions/chat-completions) both document `deepseek-ai/DeepSeek-V3.2`. SiliconFlow lists the experimental version separately.
- [Amazon Bedrock](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-deepseek-deepseek-v3-2.html) lists `deepseek.v3.2` as active and supports in-region inference. We used Standard on-demand pricing in US East (N. Virginia).

## What three DeepSeek V3.2 providers charge without cache hits

Suppose each of 10,000 requests sends **2,000 input tokens** and generates **400 billable output tokens**. That's 20 million input tokens and 4 million output tokens. Assume every request succeeds on the first attempt and none of the input comes from cache.

Prices below are **USD per million tokens**, checked January 1, 2027. The last column is the total for the whole example, before taxes and fees.

| Direct offer                                                           | Input | Output |      Total |
| ---------------------------------------------------------------------- | ----: | -----: | ---------: |
| [DeepInfra](https://deepinfra.com/pricing)                             | $0.26 |  $0.38 |  **$6.72** |
| [SiliconFlow](https://www.siliconflow.com/models)                      | $0.27 |  $0.42 |  **$7.08** |
| [Amazon Bedrock, N. Virginia](https://aws.amazon.com/bedrock/pricing/) | $0.62 |  $1.85 | **$19.80** |

Multiply the uncached input price by 20 and the output price by 4. For DeepInfra that's **20 × $0.26 + 4 × $0.38 = $6.72**. The AWS table doesn't list a separate V3.2 cache-read rate. Don't count those tokens as free.

**If requests must stay in Stockholm**, [AWS quotes](https://aws.amazon.com/bedrock/pricing/) $0.74 per million input tokens and $2.22 per million output tokens. That comes to **$23.68**. Neither of the other price listings specifies a Stockholm deployment. Confirm where inference runs before treating them as substitutes.

## When prompt caching puts SiliconFlow ahead

[DeepInfra](https://deepinfra.com/pricing) lists cache reads at **$0.13 per million tokens** and [SiliconFlow](https://www.siliconflow.com/models) at **$0.14**. Both save $0.13 per million compared with new input. If they cache the same number of tokens, DeepInfra keeps its $0.36 lead. SiliconFlow breaks even at about **2.77 million extra cached tokens** ($0.36 ÷ $0.13, in millions).

Keep the same 20 million input and 4 million output tokens. Now suppose DeepInfra bills 20% of input as cached and SiliconFlow bills 40%. These are hypothetical shares, not measured hit rates. Add the same 4 million output tokens as before: $1.52 for DeepInfra and $1.68 for SiliconFlow.

| Offer       | New input + cache reads | Total with output |
| ----------- | ----------------------- | ----------------: |
| DeepInfra   | 16 × $0.26 + 4 × $0.13  |         **$6.20** |
| SiliconFlow | 12 × $0.27 + 8 × $0.14  |         **$6.04** |

SiliconFlow now costs **$0.16 less**. The 8 million cached tokens count toward the 20 million input tokens. Charging for 20 million at full price and then adding 8 million cache reads would count them twice.

[DeepInfra's prompt caching guide](https://docs.deepinfra.com/chat/prompt-caching) explains why prompt order matters. Put the shared instructions and examples first. Move the changing ticket or question to the end. Use the cached token count the provider reports, even if you expected a larger part of the prompt to match.

## Price your own workload

1. Keep only deployments that serve the exact version in an acceptable region. Check the provider's current listing and your account's access.
2. For each offer, multiply new input, cache reads and billable output in millions by their separate rates. If you don't have cache data yet, start with zero hits.
3. Add any cache-write charges, request fees and billable retries. Include payment or routing fees before dividing by the number of completed tasks. In the first example, an extra $0.36 on the cheaper route would erase its lead.

The prices above are for buying directly. For a gateway route, check [who funds a retry](/blog/best-ai-gateways-2027) and confirm the exact model and provider on the [live models page](https://llmgateway.io/models).

We charge a [platform fee](https://llmgateway.io/pricing) when you buy pay-as-you-go credits. [Direct top-ups with a non-US card](https://docs.llmgateway.io/learn/billing) also carry a card fee that hosted Stripe Checkout skips. We charge no platform fee when you bring your own provider keys.

---

- **[Sign up for LLM Gateway](https://llmgateway.io/signup)**
- [Find cached tokens and charges in a request's cost breakdown](https://docs.llmgateway.io/features/cost-breakdown)
- [How cache-aware routing compares providers](/blog/cache-aware-llm-routing)
