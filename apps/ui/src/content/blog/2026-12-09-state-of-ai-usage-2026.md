---
id: "blog-state-of-ai-usage-2026"
slug: "state-of-ai-usage-2026"
date: "2026-12-09"
title: "The State of AI Usage in 2026"
summary: "The state of AI usage in 2026, measured from production traffic on LLM Gateway: open-weight models went from 4% to 70% of tokens, the three US frontier labs kept half of all requests, coding agents now send most of the tokens, and 88% of input tokens are cache reads."
categories: ["Engineering"]
faqs:
  - question: "What share of AI usage is open-weight in 2026?"
    answer: "On LLM Gateway, open-weight models served 70% of tokens in November 2026, up from 4% in December 2025. Measured by requests the picture is different: open-weight models handled 18% of requests, because they are used for long, high-volume agent workloads while proprietary models still answer most individual calls."
  - question: "Which AI labs are used most in production?"
    answer: "It depends on the measure. By tokens, DeepSeek led every month from May 2026 and reached 59% in November. By requests, Anthropic, Google and OpenAI together still handled 54% of calls in November, with OpenAI the largest single lab."
  - question: "How much AI traffic comes from coding agents?"
    answer: "Clients that identify themselves as coding agents sent 59% of tokens on LLM Gateway in November 2026 from 7% of requests. That is a floor, since many agents run through generic SDKs and do not identify themselves."
  - question: "Where does this data come from?"
    answer: "From aggregated request metadata on LLM Gateway between December 2025 and November 2026: model, provider, token counts and the client's self-reported source. No prompt or response content is used, and all figures are shares or ratios, not absolute volumes."
image:
  src: "/blog/state-of-ai-usage-2026.png"
  alt: "State of AI usage in 2026: a glowing bar chart rising on a circuit board chip, surrounded by a pie chart, token coins, a robot head, an open padlock and a globe"
  width: 1536
  height: 1024
---

Most reports on AI adoption rely on surveys or benchmark scores. Neither tells you what teams run in production once the invoice arrives. This report on the state of AI usage in 2026 uses a different source: twelve months of aggregated traffic through **LLM Gateway**, from December 2025 to November 2026.

The short version: there was no single race this year. One group of models won the hardest calls, another won the volume, and agents changed what a "request" looks like.

- **Open-weight models took the volume.** Their share of tokens went from 4% to 70%.
- **Proprietary models kept the requests.** Anthropic, Google and OpenAI fell to 22% of tokens but still answered 54% of requests.
- **Open-weight traffic left the labs that made the models.** Independent inference providers served 94% of open-weight tokens in November, up from 9%.
- **Coding agents send most of the tokens.** Identified agents produced 59% of tokens from 7% of requests.
- **Caching is now the default shape of a prompt.** 88% of input tokens were cache reads, up from 2%.
- **Nobody runs old models.** 86% of November tokens went to models released in the previous 90 days.

The year in 30 seconds, with each lab as a cat. The video was made with image, video, speech and music models on LLM Gateway.

<video src="/blog/state-of-ai-usage-2026/state-of-ai-2026.webm" poster="/blog/state-of-ai-usage-2026/state-of-ai-2026-poster.jpg" controls playsInline preload="metadata" aria-label="Animated bar chart of each lab's share of tokens on LLM Gateway through 2026, with the labs shown as cartoon cats" style="width: 100%; border-radius: 12px; margin: 1.5rem 0;">
Your browser does not support embedded video. [Watch the video](/blog/state-of-ai-usage-2026/state-of-ai-2026.webm).
</video>

Most of the charts below are also available in an [interactive version](/state-of-ai/2026) with exact monthly values.

All figures are shares and ratios. Early months had far less traffic than later ones, so read December through March as a starting point, not a precise measurement.

## Tokens Grew 62x, Requests Grew 18x

Monthly token volume in November was 62 times what it was last December. Requests grew 18 times over the same period.

![Monthly tokens and requests on LLM Gateway indexed to December 2025](/blog/state-of-ai-usage-2026/growth-index.png)

The gap between the two lines is the story of the year. The average request carried about 5,900 tokens in December 2025 and about 20,000 in November, with a peak above 44,000 in September. Requests did not only become more frequent. They became much larger, because more of them carry a full agent context.

## Open-Weight Won the Volume, Not the Requests

Open-weight models served 4% of tokens last December. They passed half in June and ended November at 70%, after a peak of 73% in October.

![Open-weight share of tokens and requests on LLM Gateway by month](/blog/state-of-ai-usage-2026/open-weight-share.png)

Counted by requests, the same models reached 18% in November and never passed 31%. Open-weight models are being used for a specific kind of work: long-running, context-heavy loops where the price per token decides whether the workload is affordable at all. Short, one-off calls still go mostly to proprietary models.

So "open-weight overtook proprietary" is true by tokens and false by requests. Both numbers describe the same market.

## The US Frontier Labs: a Fifth of Tokens, Half of Requests

In December 2025, models from Anthropic, Google and OpenAI accounted for 96% of tokens on LLM Gateway, almost all of it Google. By November their combined share was 22%.

![Share of tokens by model creator on LLM Gateway by month](/blog/state-of-ai-usage-2026/lab-share.png)

DeepSeek was under 1% of tokens through February and led every month from May, reaching 59% in November. Google moved the other way, from 96% to 6%. The number of labs with at least 1% of tokens went from two to nine.

The request view is less dramatic. The three US frontier labs still handled 54% of requests in November, and OpenAI was the largest single lab by requests at 32%, with 10% of tokens.

![Combined share of tokens and requests for Anthropic, Google and OpenAI by month](/blog/state-of-ai-usage-2026/big-three.png)

A lab's token share and its request share now tell you different things. Token share shows who carries the bulk workloads. Request share shows who gets called when the answer matters more than the cost.

## Open-Weight Traffic Left the Labs' Own APIs

Open weights mean anyone with GPUs can serve the model, and this year they did. In December 2025, the model creator's own API served 91% of open-weight tokens. As late as June it was still 94%. In November, independent inference providers served 94%.

![Share of open-weight tokens served by independent inference providers and by the model creator's own API](/blog/state-of-ai-usage-2026/open-weight-hosting.png)

Most open-weight volume this year came from Chinese labs, and the hosting shift is sharpest there. China-headquartered providers served 93% of tokens on Chinese open-weight models last December and 7% in November. US-headquartered providers served 46%. Another 46% went to providers listed through [Airside](https://airside.llmgateway.io), our self-serve provider portal, which we have not classified by country. These figures describe where the serving company is headquartered, not where inference runs.

![Headquarters of the providers serving Chinese open-weight models, by share of tokens](/blog/state-of-ai-usage-2026/chinese-open-weight-hosts.png)

The lab and the host are now separate choices. A team can pick a model for its price and capability, then pick who runs it based on where inference happens and how data is handled. That is the question behind [LLM data residency](/blog/llm-data-residency), and the reason the new [EU endpoint](/changelog/eu-endpoint) only routes to EU deployments.

## Coding Agents Send Most of the Tokens

Some clients identify themselves through the [source header](https://docs.llmgateway.io/features/source). Counting only those that are coding agents, they sent 59% of tokens in November from 7% of requests. A year ago they were close to zero on both measures.

![Share of tokens and requests from clients that identify themselves as coding agents](/blog/state-of-ai-usage-2026/agent-share.png)

This is a floor. Roughly 40% of tokens come from clients that send no source at all, and many of those are agents built on general-purpose SDKs.

The size difference explains the split. The average request from an identified agent carried about 163,000 tokens in November. The average request from everything else carried about 9,000. An agent re-sends its instructions, tool definitions and working context on every step, so one task becomes dozens of large calls.

## Caching Is the Default Shape of a Prompt

When agents re-send the same context on every call, most of the input is identical to the previous request. Providers bill that repeated prefix at a lower cached rate, and this year it became most of the input.

![Cached input tokens as a share of all input tokens on LLM Gateway by month](/blog/state-of-ai-usage-2026/cached-input.png)

Cached tokens were 2% of input tokens in December 2025 and 88% in November. The first big jump came in May, the same month agent traffic took off.

Models also read far more than they write. In December 2025 there were about 18 input tokens for every output token. In November it was 59, after a peak of 82 in October. Output tokens were under 2% of all tokens.

![Input tokens per output token on LLM Gateway by month](/blog/state-of-ai-usage-2026/input-output-ratio.png)

Two practical points follow. Input and cached-input prices now matter more to a production bill than output prices. And a cost model that ignores [prompt caching](/blog/prompt-caching-explained) will be wrong by a wide margin for agent workloads.

## Production Runs on Models Under 90 Days Old

In November, 86% of tokens went to models released in the previous 90 days, and 96% to models released in the previous 180 days.

![Share of tokens on models released in the previous 90 days by month](/blog/state-of-ai-usage-2026/model-freshness.png)

Teams are not standardizing on a model and leaving it in place. When a lab ships a successor, traffic moves within weeks. The number of models with at least 1% of tokens went from 3 in December 2025 to 14 in November, with a peak of 21 in July.

This is the strongest argument for keeping the model a configuration value instead of a code dependency. The model you ship with this quarter is unlikely to be the one you run next quarter.

## What the State of AI Usage in 2026 Means for Teams

- **Measure in both tokens and requests.** A dashboard that shows only one will mislead you about where your volume and your quality-critical calls go.
- **Treat the host as a separate decision from the model.** For open-weight models, the provider decides price, speed, region and data handling. Check the [providers page](/providers) for who serves a model before you commit to one.
- **Budget for input, not output.** With 59 input tokens per output token, cache behavior and input price drive the bill.
- **Plan to switch models every quarter.** Keep the model ID in configuration, test successors when they ship, and avoid provider-specific code paths.
- **Tag your traffic.** Sending a source makes it possible to see what each agent or app costs.

## Methodology

- **Source.** Aggregated request metadata on LLM Gateway from December 1, 2025 to November 30, 2026: model, provider, token counts, and the client's self-reported source. No prompt or response content was read.
- **What is reported.** Shares, ratios and indexed growth only. We do not publish absolute volumes, spend, or anything about individual customers.
- **Tokens.** Input, cached input, output and reasoning tokens as reported by providers.
- **Open-weight.** A model counts as open-weight when its creator publishes the weights for download, using the same catalogue flag as the filter on the [rankings page](/rankings). Hosted speed tiers of an open model count as proprietary. Models outside the catalogue, about 3% of tokens, are excluded from lab and open-weight shares.
- **Coding agents.** Clients whose source identifies a coding agent or agent harness. Unidentified traffic is not counted as agent traffic.
- **Limits.** This is one gateway's traffic, not the whole market. It over-represents teams that route across several providers, and a small number of large workloads can move a monthly share.

The live version of this data is on the [rankings page](/rankings), which updates every few minutes, and the full catalogue is on the [models page](/models).

---

- **[Try LLM Gateway free](/signup)**
- **[Read how routing and fallback work](https://docs.llmgateway.io/features/routing)**
- **[Prompt caching explained](/blog/prompt-caching-explained)**
