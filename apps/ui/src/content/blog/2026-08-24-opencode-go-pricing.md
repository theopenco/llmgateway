---
id: "blog-opencode-go-pricing"
slug: "opencode-go-pricing"
date: "2026-08-24"
updatedAt: "2026-12-25"
title: "OpenCode Go's August 2026 Pricing, Explained"
summary: "How OpenCode Go's August 2026 pricing worked: one $10 plan with up to $60 of usage a month at per-token rates. What changed then, and what is different now."
categories: ["Guides"]
faqs:
  - question: "How much does OpenCode Go cost in 2026?"
    answer: "As of December 25, 2026, Go costs $10 per month, Go Plus $40 per month and Go Teams $20 per member per month. In August 2026, the $10 plan was the only one and included at most $60 of usage per month."
  - question: "What are OpenCode Go's usage limits?"
    answer: "As of December 25, 2026, the paid models share one allowance. You can use at most 20% of it in 5 hours and 50% in a week. How much it covers depends on the model: if you use only one, the monthly limit on the $10 plan is $200 for GLM-5.3, $100 for DeepSeek V4.1 Flash, $60 for GLM-5.3-Flash and Kimi K3.1 Pro, and $15 for models such as Kimi K3, Qwen3.8 Max, Grok 4.7 and GPT-6 Luna. In August 2026, the limits were $12 per 5 hours, $30 per week and $60 per month, and some models stopped at $15 or $30 a month."
  - question: "Does OpenCode Go include Claude or GPT models?"
    answer: "Some of them. As of December 25, 2026, Go includes Claude Haiku 5.5 and GPT-6 Luna, and also Gemini 4 Argon. If you use only one of them, the limit is $15 a month on Go and $60 on Go Plus. Claude Opus, Claude Sonnet and GPT Sol are not on Go; DevPass includes them on every plan. In August 2026, Go had GPT-5.6 Luna, but no Claude and no Gemini."
  - question: "What happens when I hit OpenCode Go's usage limit?"
    answer: "As of December 25, 2026, you can wait for the limit to reset, use one of Go's free models, or turn on Use balance to pay from your workspace balance. On Go Teams, Use balance is on from the start. Switching to another paid model doesn't help, because the paid models share one allowance."
image:
  src: "/blog/opencode-go-pricing.png"
  alt: "A circuit board with a glowing price meter on the central chip surrounded by model icons, representing OpenCode Go's dollar-metered pricing of August 2026"
  width: 1536
  height: 1024
---

> **Update (December 25, 2026):** This post describes OpenCode Go as it was in August 2026: one $10 plan with at most $60 of usage a month. Today there are [three plans](https://opencode.ai/go): Go for $10 a month, Go Plus for $40 a month and Go Teams for $20 per member per month. The paid models [share one allowance](https://opencode.ai/docs/go/), and how much it covers [depends on the model](https://opencode.ai/inference/go/v1/models): on the $10 plan, up to $200 a month if you use only GLM-5.3, but $15 if you use only Kimi K3. For current limits and prices, see [DevPass vs OpenCode Go](https://devpass.llmgateway.io/compare/opencode-go).

In August 2026, OpenCode Go changed how its $10/month plan worked. The old system counted requests per model in a rolling 5-hour window, with higher tiers to raise the ceiling. The new system metered usage in **dollars at each model's published per-token rate** — and left exactly one plan.

The update made Go much easier to reason about, and it quietly changed who it was for. Here's the OpenCode Go pricing model of August 2026 in full, what a dollar bought, and where the ceiling sat.

## What Changed in August 2026

Three things:

1. **Request counts became dollar metering.** Every request was billed against your allowance at the model's listed input/output rates — the same per-million-token math an API bill uses, just prepaid.
2. **Tiers became one plan.** $10/month, no higher tiers, no annual option, one subscriber per workspace.
3. **The catalog crossed the open-weight line.** Alongside the open coders — GLM-5.2, Kimi K3, Qwen3.8 Max, DeepSeek V4, MiniMax M3, MiMo V2.5 — Go got its first closed models: **Grok 4.5** and **GPT-5.6 Luna**.

## The August 2026 Limits, Exactly

The $10 plan stacked three time-window caps:

| Window          | Usage included, August 2026 |
| --------------- | --------------------------- |
| Rolling 5 hours | $12                         |
| Week            | $30                         |
| Month           | $60                         |

On top of that, each model carried its own monthly allocation:

| Allocation, August 2026 | Models                                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------- |
| $15/mo                  | Grok 4.5, GPT-5.6 Luna, GLM-5.3, Kimi K3, Qwen3.8 Max, DeepSeek V4 Pro, DeepSeek V4 Flash Vision Exp, MiMo V2.5 Pro |
| $30/mo                  | DeepSeek V4 Flash                                                                                                   |
| $60/mo                  | GLM-5.2, GLM-5.1, Kimi K2.7 Code, Kimi K2.6, Qwen3.7 Max, MiniMax M3, MiniMax M2.7, MiMo V2.5, LongCat-2.0, Hy3     |

Because metering ran at per-token rates, how far $60 went depended entirely on which model you picked. At Grok 4.5's rates at the time ($2/M input, $6/M output) the $15 allocation was a handful of serious agent sessions. At MiMo V2.5's rates ($0.14/M in, $0.28/M out) the monthly ceiling was, for most people, effectively unreachable.

Past a limit, requests dropped to the free models — at the time Ox Alpha Free, explicitly marked limited-time — or, if you enabled the **Use balance** option, Go drew on your Zen pay-as-you-go balance instead of blocking.

## The Math per Dollar

Here's the part worth being honest about: **$10 for up to $60 of usage was a 6× ratio, and that was the best ratio of any flat coding plan we knew of in August 2026** — including ours. [DevPass](https://devpass.llmgateway.io) turned every $1 into roughly $3 of usage at provider rates then; today it is $2.

The difference was what the ratio was attached to. Go's 6× ended at $60 of included usage — you could keep going from an opted-in Zen balance, but that was your own money at 1×. There was no bigger plan to move to, and the per-model allocations meant the models you'd most want for hard problems — Grok 4.5, GPT-5.6 Luna, Kimi K3 — stopped at $15 each.

As of December 25, 2026, both sides look different:

- **Go:** the ratio depends on the model ([Go's model list](https://opencode.ai/inference/go/v1/models)). If you use only that model, the $10 plan gives you 20× on GLM-5.3, 10× on DeepSeek V4.1 Flash, 6× on GLM-5.3-Flash and Kimi K3.1 Pro, and 1.5× on Kimi K3 and Qwen3.8 Max. Go Plus, at $40, has higher limits, but gives you 10× on GLM-5.3, 5× on DeepSeek V4.1 Flash, 4.5× on GLM-5.3-Flash, 3× on Kimi K3.1 Pro, and 1.5× on Kimi K3 and Qwen3.8 Max.
- **DevPass:** 2× the plan price, as one allowance shared by all coding models: $58 (Lite, $29), $158 (Pro, $79) or $358 (Max, $179). A daily cap applies to every model. Premium models such as Claude Opus and Kimi K3 also have a weekly cap: if you use only those, you can spend at most about half of Lite's allowance, 60% of Pro's or 75% of Max's in a month without a Reset Pass or carried-over allowance. [Claude Opus, Claude Sonnet and GPT Sol](https://llmgateway.io/models) are in the catalog, and pay-as-you-go overflow past a cap is opt-in.

So the decision today comes down to two questions:

- **Which model do you use most?** With three uncached input tokens for every output token, Go's $10 plan buys more tokens per dollar than DevPass at our cheapest provider on GLM-5.3, DeepSeek V4.1 Flash 1214 and GLM-5.3-Flash. DevPass buys more on Qwen3.8 Max. [The comparison page](https://devpass.llmgateway.io/compare/opencode-go) shows the calculation.
- **Do you need Claude Opus, Claude Sonnet or GPT Sol?** Go has none of them.

If you mostly use those three open models and need none of the models Go lacks, take Go's $10 plan. If you do need one of them, or mostly use Qwen3.8 Max, DevPass is the better fit. If your month doesn't fit inside the $10 plan, compare Go Plus and DevPass for the models you use.

<BlogCta variant="devpass" location="mid_article" />

## Where Go Fit in August 2026

The update repositioned Go from "cheap requests for open models" to something closer to a **starter meter**: transparent dollar pricing, a taste of the closed frontier, and a hard monthly stop that kept it at $10. That was a genuinely good product for evenings-and-weekends coding on open-weight models.

The current head-to-head — limits, token prices, overflow — is in our [DevPass vs OpenCode Go comparison](https://devpass.llmgateway.io/compare/opencode-go). For the wider field, see the [best AI coding plans in 2026](/blog/best-ai-coding-plans), where Go appears in the ranking.

---

- **[Try DevPass](https://devpass.llmgateway.io/pricing)** — flat plans from $29/mo with 2× usage across 140+ coding models, Claude and Gemini included
- **[Compare DevPass vs OpenCode Go](https://devpass.llmgateway.io/compare/opencode-go)** — the detailed head-to-head
- **[Read the full coding-plan ranking](/blog/best-ai-coding-plans)** — eleven plans, compared honestly

<BlogCta variant="devpass" location="bottom" />
