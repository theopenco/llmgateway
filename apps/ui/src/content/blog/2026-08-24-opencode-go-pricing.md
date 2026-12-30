---
id: "blog-opencode-go-pricing"
slug: "opencode-go-pricing"
date: "2026-08-24"
updatedAt: "2026-12-30"
title: "OpenCode Go Pricing: Plans, Limits and Models"
summary: "OpenCode Go costs $10 a month, Go Plus $40, Go Teams $20 per member. See each model's monthly limit, the 5-hour and weekly caps, and when Go Plus pays off."
categories: ["Guides"]
faqs:
  - question: "How much does OpenCode Go cost?"
    answer: "Go costs $10 per month, Go Plus $40 per month and Go Teams $20 per member per month, before tax. Paying for 3, 6 or 12 months of Go or Go Plus is 5%, 7.5% or 10% cheaper. Checked on December 30, 2026."
  - question: "What are OpenCode Go's usage limits?"
    answer: "The paid models share one monthly allowance. You can use at most 20% of it in 5 hours and 50% in a week. What it covers depends on the model: if you use only one, the $10 plan covers up to $200 a month on GLM-5.3, $100 on DeepSeek V4.1 Flash and $15 on models such as Kimi K3, Grok 4.7 and GPT-6 Luna."
  - question: "What is the difference between OpenCode Go and Go Plus?"
    answer: "The models are the same. Go Plus costs four times as much and raises each model's monthly limit by two to four times. On models with a $15 limit you get four times the usage, so the price per unit is equal. On GLM-5.3 and DeepSeek V4.1 Flash you only get twice the usage."
  - question: "Does OpenCode Go include Claude or GPT models?"
    answer: "Only the smallest ones: Claude Haiku 5.5, GPT-6 Luna and GPT-5.6 Luna. Claude Opus, Claude Sonnet and GPT Sol are not on Go. OpenCode sells them pay-as-you-go through Zen."
  - question: "What happens when I reach an OpenCode Go limit?"
    answer: "You can wait for the limit to reset, use one of Go's free models, or turn on Use balance to continue from your prepaid balance. Switching to another paid model doesn't help, because all paid models share one allowance."
image:
  src: "/blog/opencode-go-pricing.png"
  alt: "A circuit board with a glowing price meter on the central chip surrounded by model icons, representing OpenCode Go's dollar-metered pricing"
  width: 1536
  height: 1024
---

OpenCode itself is free and open source. What you pay for is model access, and OpenCode Go is the subscription for that. The plan price is simple. The part that surprises people is that $10 buys up to $200 of usage on one model and $15 on another.

This page has the current plans, the limit for every paid chat model and the point where Go Plus starts to make sense. The numbers come from OpenCode's [Go docs](https://opencode.ai/docs/go/) and its [live model list](https://opencode.ai/inference/go/v1/models), read on December 30, 2026.

## OpenCode Go plans and prices

| Plan     | Price                | Who it covers                                    |
| -------- | -------------------- | ------------------------------------------------ |
| Go       | $10 a month          | One member, plus the workspace's API keys        |
| Go Plus  | $40 a month          | One member, plus the workspace's API keys        |
| Go Teams | $20 per member/month | Each member gets their own limits, $5 above Go's |

Go and Go Plus also come in longer terms: 5% off for 3 months, 7.5% for 6 and 10% for 12. A year of Go is $108. Go Teams is monthly only, and tax is extra on all of them.

Go isn't tied to OpenCode the agent. The docs list Claude Code, Codex, Pi and others as working clients. The docs ask clients to send a stable session ID with each conversation.

## How the limits work

Every request is priced at the model's per-token rate and taken out of one monthly allowance. Two shorter caps sit inside it:

- **5 hours:** 20% of the monthly allowance, counted from your first request
- **1 week:** 50% of the monthly allowance, reset on Monday at 00:00 UTC

The allowance is a share, and each model fills it at a different speed. $1.50 on a model with a $15 limit uses 10% of your month. On a model with a $60 limit, it takes $6 to use the same 10%.

On the $10 plan, you can use $3 of Kimi K3 in a five-hour window and $7.50 in a week. On GLM-5.3 it is $40 and $100.

## OpenCode Go limits by model

This is how much usage each plan covers in a month if you use only that model. Prices are per 1M tokens.

| Model                       | Go   | Go Plus | Input  | Output |
| --------------------------- | ---- | ------- | ------ | ------ |
| GLM-5.3                     | $200 | $400    | $1.40  | $4.40  |
| DeepSeek V4.1 Flash 1214 \* | $100 | $200    | $0.15  | $0.60  |
| Hy4.1 flash                 | $100 | $200    | $0.07  | $0.281 |
| LongCat-2.5                 | $60  | $240    | $0.30  | $1.20  |
| Muse Ember 1.1              | $60  | $240    | $0.07  | $0.35  |
| SubQ Savant 1.4 and 1.5     | $60  | $240    | $0.10  | $0.50  |
| GLM-5.3-Flash               | $60  | $180    | $0.15  | $0.50  |
| MiniMax M3                  | $60  | $180    | $0.30  | $1.20  |
| Qwen3.7 Plus                | $60  | $180    | $0.40  | $1.60  |
| Kimi K3.1 Pro               | $60  | $120    | $2.00  | $10.00 |
| MiMo-V2.6-Flash             | $60  | $120    | $0.14  | $0.28  |
| Qwen3.8 Flash               | $30  | $90     | $0.15  | $0.47  |
| MiniMax M3.1 Flash          | $20  | $80     | $0.15  | $0.60  |
| Kimi K3                     | $15  | $60     | $3.00  | $15.00 |
| Kimi K3.2 Flash             | $15  | $60     | $0.30  | $1.20  |
| GLM-5.4                     | $15  | $60     | $1.40  | $4.40  |
| Qwen4 Max                   | $15  | $60     | $1.50  | $4.50  |
| Qwen3.8 Max                 | $15  | $60     | $2.00  | $6.00  |
| Grok 4.7                    | $15  | $60     | $2.00  | $6.00  |
| Gemini 4 Argon              | $15  | $60     | $4.00  | $20.00 |
| Claude Haiku 5.5            | $15  | $60     | $0.10  | $0.50  |
| GPT-6 Luna                  | $15  | $60     | $0.10  | $0.50  |
| GPT-5.6 Luna                | $15  | $60     | $0.20  | $1.20  |
| DeepSeek V4 Pro \*          | $15  | $60     | $0.66  | $1.98  |
| MiMo-V2.6-Pro               | $15  | $60     | $0.435 | $0.87  |
| MiniMax M4                  | $15  | $60     | $0.80  | $3.10  |
| Hy4                         | $15  | $60     | $0.834 | $2.501 |
| Step 5                      | $15  | $60     | $1.00  | $2.70  |

\* DeepSeek models cost twice as much on weekdays from 01:00 to 04:00 and 06:00 to 10:00 UTC.

A few models charge more for long prompts: Grok 4.7, Claude Haiku 5.5, MiniMax M3, Qwen3.7 Plus and both GPT Luna models. The faster variants of GLM-5.3, Kimi K3.1 Pro and DeepSeek V4.1 Flash have a $20 limit on Go and $80 on Go Plus. Two models, Beam Contributor and Iceman Contributor Free, are free and train on your data.

DeepSeek V4.1 Flash, DeepSeek V4 Pro and LongCat-2.5 can be blocked at first. If so, a workspace admin has to select **Global** under Settings › Privacy › Regions. Muse Ember 1.1 is limited to the regions Meta permits.

### What that means in tokens

With three uncached input tokens for every output token, a month on the $10 plan covers roughly:

| If you use only…    | Tokens a month on Go | On Go Plus  |
| ------------------- | -------------------- | ----------- |
| DeepSeek V4.1 Flash | 381 million          | 762 million |
| GLM-5.3-Flash       | 253 million          | 758 million |
| GLM-5.3             | 93 million           | 186 million |
| Claude Haiku 5.5    | 75 million           | 300 million |
| Kimi K3.1 Pro       | 15 million           | 30 million  |
| Qwen3.8 Max         | 5 million            | 20 million  |
| Kimi K3             | 2.5 million          | 10 million  |

Coding agents reuse most of their context, and cached input is far cheaper, so real sessions go further. The order of the list stays about the same.

## Go vs Go Plus

Go Plus costs four times as much. Whether you get four times the usage depends on the model:

- **On the $15 models**, such as Kimi K3, Grok 4.7 and Qwen4 Max, the limit rises to $60. You pay 4× and get 4×.
- **On GLM-5.3 and DeepSeek V4.1 Flash**, the limit only doubles. You pay 4× and get 2×.

So Go Plus buys room rather than a discount. Take it when you hit the five-hour or weekly cap most weeks. If you only run over now and then, turn on Use balance instead: the upgrade costs $30 a month, and a small overflow costs less than that.

## Go vs Zen vs DevPass

**OpenCode Zen** is the pay-as-you-go option from the same team. It has the models Go leaves out, including Claude Opus, Claude Sonnet and GPT Sol. There's no monthly fee, but each card top-up costs 4.6% plus $0.31. Our [Go vs Zen breakdown](/blog/devpass-vs-opencode-go-vs-zen) compares the two per model.

**[DevPass](https://devpass.llmgateway.io)** is our own plan, so weigh this part accordingly. It turns every $1 into $2 of usage on every coding model: $58 on Lite ($29), $158 on Pro ($79) and $358 on Max ($179). Daily caps apply, and premium models such as Claude Opus and Kimi K3 have a weekly cap as well.

Go's $10 plan ranges from $1.50 to $20 of usage per $1, so the better deal depends on the model:

- **Take Go** if you mostly use GLM-5.3, DeepSeek V4.1 Flash or GLM-5.3-Flash. Per dollar, no DevPass plan matches the $10 plan there.
- **Take DevPass** if you need Claude Opus, Claude Sonnet or GPT Sol in a subscription, or if you mostly use Qwen3.8 Max, where it buys about 73% more tokens per dollar.

The [DevPass vs OpenCode Go comparison](https://devpass.llmgateway.io/compare/opencode-go) has the token calculation behind that.

<BlogCta variant="devpass" location="mid_article" />

## What changed since August 2026

Older articles describe a different plan. In August 2026, Go had one $10 tier with at most $60 of usage a month, $30 a week and $12 per five hours, and it had just moved from request counts to dollars. Go Plus, Go Teams, the shared allowance and limits above $60 came later. If a page says Go is capped at $60, it's describing the August version.

---

- **[Compare DevPass and OpenCode Go](https://devpass.llmgateway.io/compare/opencode-go)**
- **[Read the full coding plan ranking](/blog/best-ai-coding-plans)**
- **[Connect OpenCode to LLM Gateway](/guides/opencode)**
