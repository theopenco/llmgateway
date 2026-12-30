---
id: "blog-state-of-ai-usage-2026"
slug: "state-of-ai-usage-2026"
date: "2026-12-09"
updatedAt: "2026-12-28"
title: "The State of AI Usage in 2026"
summary: "The state of AI usage in 2026 through December 27: open-weight models served 68% of classified tokens on 21% of classified requests. Across all traffic, 85% of input tokens were cache reads."
categories: ["Engineering"]
faqs:
  - question: "What share of AI usage is open-weight in 2026?"
    answer: "From December 1 to 27, 2026, open-weight models served 68% of tokens and 21% of requests that LLM Gateway could match to its catalogue. In December 2025, their token share was 4%."
  - question: "Which AI labs are used most in production?"
    answer: "DeepSeek led by classified tokens, with 58% in December through the 27th. Anthropic, Google and OpenAI together accounted for 22% of classified tokens and 40% of classified requests."
  - question: "How much AI traffic comes from coding agents?"
    answer: "Identified coding agents accounted for 36% of all tokens on 4% of requests from December 1 to 27, 2026. Clients that don’t identify themselves aren’t counted as coding agents."
  - question: "Where does this data come from?"
    answer: "Aggregated LLM Gateway request metadata from December 1, 2025 through December 27, 2026 UTC. The report uses no prompts or responses and publishes only shares, ratios and indexed growth."
image:
  src: "/blog/state-of-ai-usage-2026.png"
  alt: "State of AI usage in 2026: a glowing bar chart rising on a circuit board chip, surrounded by a pie chart, token coins, a robot head, an open padlock and a globe"
  width: 1536
  height: 1024
---

Which models did developers use most this year? Counting calls and counting tokens give different answers. For this report on the state of AI usage in 2026, we measured both across **LLM Gateway**.

**December 28 update.** The charts now include December 1 to 27, the last complete UTC days available. We haven’t projected the remaining days. In that window:

- Open-weight models handled **68% of classified tokens on 21% of classified requests**.
- Three US frontier labs accounted for 22% of classified tokens and 40% of classified requests.
- Independent providers served 92% of open-weight tokens.
- Identified coding agents accounted for 36% of tokens on 4% of requests.
- Providers read 85% of input tokens from cache.
- Models less than 90 days old accounted for 68% of classified tokens.

The original 30-second video shows each lab’s token share through **November**. The charts below include the December update.

<video src="/blog/state-of-ai-usage-2026/state-of-ai-2026.webm" poster="/blog/state-of-ai-usage-2026/state-of-ai-2026-poster.jpg" controls playsInline preload="metadata" aria-label="Animated bar chart of each lab's share of tokens on LLM Gateway through November 2026, with the labs shown as cartoon cats" style="width: 100%; border-radius: 12px; margin: 1.5rem 0;">
Your browser does not support embedded video. [Watch the video](/blog/state-of-ai-usage-2026/state-of-ai-2026.webm).
</video>

Explore the [interactive charts and data tables](/state-of-ai/2026) for exact monthly values.

**What counts as classified?** We could match 94.5% of December tokens and 71% of December requests to the model catalogue, compared with 95.7% and 97.3% in November. That coverage change matters when comparing request shares. Growth, agent and cache figures include all traffic.

## Tokens Grew Faster Than Requests

By December 27, token volume for the month had reached 76.6 times the total for all of December 2025. Requests reached 26.3 times that baseline. November, the last complete month, finished at 62 and 17.9 times the baseline respectively.

![Monthly tokens and requests on LLM Gateway indexed to December 2025](/blog/state-of-ai-usage-2026/growth-index.png)

Divide the token index by the request index and the effect of the shorter month cancels out. The average request carried about 2.9 times as many tokens as it did a year earlier.

## Open-Weight Won the Volume, Not the Requests

Open-weight models served 4% of classified tokens last December. They passed half in June, peaked at 73% in October and accounted for 68% in the first 27 days of December 2026.

![Open-weight share of tokens and requests on LLM Gateway by month](/blog/state-of-ai-usage-2026/open-weight-share.png)

The same models accounted for 21% of classified requests in December. That gap tells us something about request size. Divide each group’s share of tokens by its share of requests: the average open-weight request carried about eight times as many tokens as the average proprietary one.

## A Lab’s Share Depends on What You Count

In December 2025, models from Anthropic, Google and OpenAI accounted for 96% of classified tokens, almost all of them Google’s. A year later their combined share was 22%.

![Share of tokens by model creator on LLM Gateway by month](/blog/state-of-ai-usage-2026/lab-share.png)

DeepSeek was below 1% of classified tokens through February. It led by tokens from May onward and accounted for 58% of tokens but 17% of calls in December through the 27th. For Google, the split went the other way: 9% of tokens and 22% of calls.

Together the three US labs handled 40% of classified requests in December, compared with 54% in November. A larger share of December requests couldn’t be matched to the catalogue, so the change alone doesn’t tell us how many users switched.

![Combined share of tokens and requests for Anthropic, Google and OpenAI by month](/blog/state-of-ai-usage-2026/big-three.png)

For capacity planning, follow the tokens. For a change that affects every call, such as adding a network hop, look at the request share too.

## Open-Weight Traffic Left the Labs' Own APIs

In December 2025, model creators’ own APIs served 91% of open-weight tokens. In the first 27 days of December 2026, independent providers served 92%.

![Share of open-weight tokens served by independent inference providers and by the model creator's own API](/blog/state-of-ai-usage-2026/open-weight-hosting.png)

For open-weight models from Chinese labs, providers headquartered in China served 93% of tokens last December and 8% this December. US-headquartered providers served 37% this December. Another 54% went to providers we did not classify by country, including listings through [Airside](https://airside.llmgateway.io). A provider’s headquarters tells you where the company is based, not where inference runs.

![Headquarters of the providers serving Chinese open-weight models, by share of tokens](/blog/state-of-ai-usage-2026/chinese-open-weight-hosts.png)

The lab and the host are now separate choices. A team can pick a model for its price and capability, then pick who runs it based on where inference happens and how data is handled. That is the question behind [LLM data residency](/blog/llm-data-residency), and the reason the new [EU endpoint](/changelog/eu-endpoint) only routes to EU deployments.

## Coding Agents Make Larger Requests

Some clients identify themselves through the [source header](https://docs.llmgateway.io/features/source). Identified coding agents accounted for 59% of tokens on 7% of requests in November. In December through the 27th, those shares were 36% and 4%.

![Share of tokens and requests from clients that identify themselves as coding agents](/blog/state-of-ai-usage-2026/agent-share.png)

An identified agent request still carried almost nine times as many tokens as the average request across the gateway. An agent can send its instructions, tool definitions and working context on every step of a task.

We can’t infer a drop in agent adoption from the lower share. Other traffic can grow faster, and agents that use generic SDKs may not identify themselves.

## Caching Is the Default Shape of a Prompt

When agents re-send the same context on every call, most of the input is identical to the previous request. Providers bill that repeated prefix at a lower cached rate, and this year it became most of the input.

![Cached input tokens as a share of all input tokens on LLM Gateway by month](/blog/state-of-ai-usage-2026/cached-input.png)

Cache reads accounted for 2% of input tokens in December 2025, 88% in November and 85% in December through the 27th.

Models also read far more than they wrote. There were about 18 input tokens per output token last December, 82 at the October peak and 64 this December.

![Input tokens per output token on LLM Gateway by month](/blog/state-of-ai-usage-2026/input-output-ratio.png)

For a repeated workload, compare both the input rate and the cache read rate. A change as small as moving a tool definition can affect [how much of the prefix the provider can reuse](/blog/mid-conversation-tool-calling).

## Two Thirds of Tokens Went to Recent Models

In December through the 27th, models released in the previous 90 days handled 68% of classified tokens, down from 86% in November. Widen the window to 180 days and the December share was 95.5%.

![Share of tokens on models released in the previous 90 days by month](/blog/state-of-ai-usage-2026/model-freshness.png)

A model can age out of the 90-day window without a single team changing its configuration. The chart measures the age of the models in use, not the rate at which teams replace them.

## What the State of AI Usage in 2026 Means for Teams

- **Measure in both tokens and requests.** A small share of calls can account for most of the work.
- **Treat the host as a separate decision from the model.** For open-weight models, the provider decides price, speed, region and data handling. Check the [providers page](/providers) for who serves a model before you commit to one.
- **Budget for input.** At 64 input tokens per output token, cache behavior can change the economics of the same task.
- **Test replacements.** Keep the model configurable and compare a candidate on representative tasks before switching.
- **Tag your traffic.** Sending a source makes it possible to see what each agent or app costs.

## Methodology

- **Source.** Aggregated request metadata from December 1, 2025 through December 27, 2026 UTC: model, provider, token counts and self-reported source. No prompt or response content was read. December 2026 is partial.
- **What is reported.** Shares, ratios and indexed growth only. We do not publish absolute volumes, spend, or anything about individual customers.
- **Tokens.** Input, cached input, output and reasoning tokens as reported by providers.
- **Model coverage.** Model, lab, host and release-age figures exclude unmatched traffic. Age is measured at the end of each reporting window. Early months had less traffic, so small shifts in workloads can move their shares.
- **Open-weight.** We use the same downloadable-weights flag as the [rankings page](/rankings). Hosted speed tiers of an open model count as proprietary.
- **Coding agents.** Clients whose source identifies a coding agent or agent harness. Unidentified traffic is not counted as agent traffic.
- **Limits.** This is one gateway's traffic, not the whole market. It over-represents teams that route across several providers, and a small number of large workloads can move a monthly share.

The live version of this data is on the [rankings page](/rankings), which updates every few minutes, and the full catalogue is on the [models page](/models).

---

- **[Try LLM Gateway free](/signup)**
- **[Read how routing and fallback work](https://docs.llmgateway.io/features/routing)**
- **[Prompt caching explained](/blog/prompt-caching-explained)**
