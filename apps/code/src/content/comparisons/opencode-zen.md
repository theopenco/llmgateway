---
id: "devpass-vs-opencode-zen"
slug: "opencode-zen"
date: "2026-12-25"
title: "DevPass vs OpenCode Zen"
metaTitle: "DevPass vs OpenCode Zen: Pricing and Token Rates (2026)"
description: "Compare OpenCode Zen’s at-cost pay-as-you-go pricing and card fees with DevPass’s 2× monthly allowance, including per-token rates for the same models."
competitor: "OpenCode Zen"
competitorLogo: "opencode-zen"
competitorTagline: "Pay-as-you-go model access at cost"
tagline: "Zen sells tokens at cost with card fees passed through. DevPass includes 2× its price in usage every month, with open models at LLM Gateway’s multi-provider rates."
devpassPrice: "$29–$179/mo"
competitorPrice: "Usage + card fees"
verdict: "Choose Zen for light or irregular usage, or to try free limited-time models: there’s no subscription and you pay 1× plus card fees. Choose DevPass if you code most days: every plan includes 2× its price in usage, though without a Reset Pass a weekly cap keeps you from using all of it on premium models such as Claude Opus 5.5 alone. Token rates depend on the model. On December 25, 2026, GLM-5.3-Flash, DeepSeek V4.1 Flash 1214, DeepSeek V4 Pro, Kimi K3 and Qwen3.8 Max cost less at our cheapest provider than on Zen. GLM-5.3, which Zen discounts by 60%, cost about 20% less for input but about 2% more for output and about 30% more for cached input. MiniMax M2.7, Gemini 3.8 Flash, Claude Opus 5.5 and Claude Sonnet 5.5 cost the same on both."
features:
  - label: "Pricing model"
    devpass: "Monthly subscription + optional overflow"
    competitor: "Pay as you go"
  - label: "Usage per dollar paid"
    devpass: "2× ($58 / $158 / $358 on $29 / $79 / $179)"
    competitor: "1× (at cost)"
  - label: "Payment fees"
    devpass: "None on top of the plan. Optional overflow credits: 5%, plus 1.5% on non-US cards"
    competitor: "4.6% + $0.31 per top-up (about 6% on $20), as of December 25, 2026"
  - label: "GLM-5.3 rate (per 1M in / out)"
    devpass: "$0.45 / $1.80 at our cheapest provider, 10% off (December 25, 2026)"
    competitor: "$0.56 / $1.76, 60% off with no end date given (December 25, 2026)"
  - label: "DeepSeek V4.1 Flash 1214 rate (per 1M in / out)"
    devpass: "$0.10 / $0.40 at our cheapest provider (December 25, 2026)"
    competitor: "$0.12 / $0.48, 60% off with no end date given (December 25, 2026)"
  - label: "Claude Opus 5.5 rate (per 1M in / out)"
    devpass: "$4.00 / $20.00 (December 25, 2026)"
    competitor: "$4.00 / $20.00 (December 25, 2026)"
  - label: "Free models"
    devpass: false
    competitor: true
  - label: "Usage controls"
    devpass: "Daily and premium weekly caps; optional overflow"
    competitor: "Workspace and member monthly spend limits"
  - label: "Team use"
    devpass: "One developer per subscription"
    competitor: "Workspace and member controls"
faqs:
  - question: "Does Zen mark up model tokens?"
    answer: "No. OpenCode sells Zen tokens at cost and adds a processing fee of 4.6% plus $0.31 to each top-up. On a $20 top-up that is $1.23, about 6%, as of December 25, 2026."
  - question: "Why are some models cheaper on DevPass than on Zen?"
    answer: "Zen keeps each model on providers OpenCode has benchmarked and doesn’t route to cheaper ones. LLM Gateway lists several providers for popular open models and routes on price, uptime and speed, so our cheapest provider can undercut Zen. On December 25, 2026 it was about 60–67% cheaper on GLM-5.3-Flash, 20% on Kimi K3 and 23% on Qwen3.8 Max. That is not true of every model: Zen has a 60% discount on GLM-5.3, which leaves our cheapest provider about 20% cheaper for input, about 2% dearer for output and about 30% dearer for cached input ($0.135 against $0.104). MiniMax M2.7, Claude Opus 5.5 and Claude Sonnet 5.5 cost the same on both. So does Gemini 3.8 Flash while both sides discount it by 50%; Zen’s discount runs through December 31, 2026."
  - question: "When is Zen cheaper than DevPass?"
    answer: "When you’d spend less than the plan price in a month. DevPass Lite costs $29 for $58 of usage, so if your monthly usage at Zen rates stays under about $27, Zen costs less even with the fee for one top-up. Above that, DevPass includes more usage per dollar. This assumes the same token rates on both: a model that DevPass routes to a provider charging more than Zen uses up the allowance faster. If you use only premium models such as Claude Opus 5.5 or Kimi K3, the weekly cap (10% of the allowance on Lite) limits you to at most about half of the $58 in a month without a Reset Pass or carried-over allowance, so Lite then includes about the same usage per dollar as Zen."
  - question: "Does Zen guarantee zero retention for every model?"
    answer: "No. Zen documents exceptions, including provider retention windows and different treatment of some free models. Check the current policy for the route you use."
---

## Token pricing and payment fees

OpenCode Zen is pay as you go, with no subscription. OpenCode sells tokens at cost and adds a processing fee of **4.6% + $0.31 per top-up** ([Zen pricing](https://opencode.ai/docs/zen/#pricing), read on December 25, 2026), so a $20 top-up costs $21.23. You get 1× usage per dollar, minus about 6% in fees.

DevPass includes **2× its price** in usage each month, with no fee on top. Per-token rates depend on the model: LLM Gateway can route to a cheaper or discounted provider, and Zen discounts some models itself:

| Per 1M tokens, input / output | DevPass (cheapest provider)                | OpenCode Zen                                      |
| ----------------------------- | ------------------------------------------ | ------------------------------------------------- |
| GLM-5.3-Flash                 | $0.05 / $0.20                              | $0.15 / $0.50                                     |
| GLM-5.3                       | $0.45 / $1.80 (10% off)                    | $0.56 / $1.76 (60% off, no end date given)        |
| DeepSeek V4.1 Flash 1214      | $0.10 / $0.40                              | $0.12 / $0.48 (60% off, no end date given)        |
| DeepSeek V4 Pro               | $0.66 / $1.98 off-peak, $1.30 / $2.60 peak | $1.74 / $3.48                                     |
| MiniMax M2.7                  | $0.30 / $1.20                              | $0.30 / $1.20                                     |
| Gemini 3.8 Flash              | $0.75 / $3.75 (50% off)                    | $0.75 / $3.75 (50% off through December 31, 2026) |
| Kimi K3                       | $2.40 / $12.00                             | $3.00 / $15.00                                    |
| Qwen3.8 Max                   | $1.54 / $4.631                             | $2.00 / $6.00                                     |
| Claude Opus 5.5               | $4.00 / $20.00                             | $4.00 / $20.00                                    |
| Claude Sonnet 5.5             | $2.00 / $10.00                             | $2.00 / $10.00                                    |

The Zen rates were read from [Zen’s pricing page](https://opencode.ai/docs/zen/#pricing) on December 25, 2026 at 08:28 UTC, the DevPass rates from the [live model list](https://api.llmgateway.io/v1/models) on December 25, 2026 at 08:35 UTC. The DevPass rate is the price pair of one provider: the one with the lowest input and output price combined, after discounts. Another provider can be cheaper on input or output alone. Peak hours for DeepSeek V4 Pro are 01:00–04:00 and 06:00–10:00 UTC, Monday to Friday; our cheapest provider is then a different one. Our discounts have no end date in the list.

Zen keeps each model on providers it has benchmarked rather than routing to the cheapest. LLM Gateway routes on price, uptime and speed, so a request can land above the lowest listed rate; check the live [coding catalog](/coding-models).

## When each one costs less

- **Zen** costs less if your month stays under roughly $27 of usage at Zen rates, bought in one top-up. It also has several free models for a limited time.
- **DevPass Lite** ($29 for $58) includes more usage per dollar above that, as long as the token rates are similar. How many tokens it buys depends on the model and the provider. At our cheapest GLM-5.3 provider, with three uncached input tokens for every output token, Lite’s allowance buys about as many tokens as $63 of usage on Zen, before card fees and at the December 25, 2026 prices above. All our other GLM-5.3 providers cost more than Zen for that mix, so there it buys fewer tokens than $58 would on Zen. Cached input also costs more at that cheapest provider ($0.135 against $0.104): with 27 cached input tokens added to every three uncached ones, Lite’s allowance buys about as much as $53 on Zen, or $60 at our cheapest provider for that mix. Premium models such as Claude Opus 5.5 and Kimi K3 also have a weekly cap, 10% of the allowance on Lite: if you use only those, you can spend at most about half of the $58 in a month without a Reset Pass or carried-over allowance.

## Controls and privacy

Zen provides monthly budgets for the workspace and its members, automatic top-ups when your balance runs low, and support for your own provider keys. Its retention policy has model-specific exceptions, including some upstream providers and free models; read the current [Zen documentation](https://opencode.ai/docs/zen/).

## DevPass pricing and limits

DevPass costs **$29/month for Lite, $79 for Pro, or $179 for Max**, for one developer. Each plan includes 2× its price in monthly usage ($58, $158, $358), with daily caps (8%, 9%, 10% of the monthly allowance), premium weekly caps (10%, 12%, 15%) and Reset Passes at $5, $15 and $45. Optional pay-as-you-go overflow costs extra. See [plan details](/pricing).

For the three-way breakdown with OpenCode Go, read [DevPass vs OpenCode Go vs OpenCode Zen](https://llmgateway.io/blog/devpass-vs-opencode-go-vs-zen). All OpenCode details on this page were read on December 25, 2026.
