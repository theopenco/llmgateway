---
id: "blog-gpt-6-3-astra-pricing"
slug: "gpt-6-3-astra-pricing"
date: "2026-12-30"
title: "GPT-6.3 Astra Price: API, Codex and Sol Compared"
summary: "GPT-6.3 Astra costs $8 per 1M input and $40 per 1M output tokens. See the long-context jump, Codex usage and its cost per task against GPT-6.2 Sol."
categories: ["Guides"]
model: "gpt-6.3-astra"
faqs:
  - question: "How much does GPT-6.3 Astra cost?"
    answer: "At OpenAI's Standard rate, $8 per 1M input tokens, $0.40 per 1M cached input tokens and $40 per 1M output tokens. Above 272,000 input tokens, the whole request is billed at $16, $0.80 and $60. OpenAI's own Batch API costs half and Fast mode twice as much. Prices were read on December 30, 2026."
  - question: "Is GPT-6.3 Astra more expensive than GPT-6.2 Sol?"
    answer: "Per token, yes: four times as much on input, cached input and output at the Standard rate. Per task, it depends on the effort you set. In Artificial Analysis's index, Astra at medium effort and Sol at max effort both scored 54, at $1.20 and $1.14 per task."
  - question: "Does GPT-6.3 Astra use up Codex limits faster than GPT-6.2 Sol?"
    answer: "In credits per token at Standard speed, four times as fast: 200 input and 1,000 output credits per 1M tokens, against 50 and 250 for Sol. OpenAI still estimates a similar number of local messages per five hours on Plus, 18 to 150 for Astra and 17 to 180 for Sol, and says these ranges are not fixed limits."
  - question: "Can I use GPT-6.3 Astra on the free ChatGPT plan?"
    answer: "No. OpenAI lists Astra for Plus, Pro, Business, Enterprise and Edu, in ChatGPT and in Codex. In Codex, Free and Go get GPT-6 Luna."
image:
  src: "/blog/gpt-6-3-astra-pricing.png"
  alt: "GPT-6.3 Astra price guide by LLM Gateway"
  width: 1200
  height: 630
---

GPT-6.3 Astra has one price on the API, another unit in Codex and a third number that decides your bill: how many tokens it needs to finish the job. The first is easy to look up. The other two explain why a model that costs four times as much per token as GPT-6.2 Sol sometimes costs about the same per task.

The API prices below are OpenAI's Standard rates, read on December 30, 2026 from OpenAI's [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) and [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol) model pages. **LLM Gateway** charges the same token rates when OpenAI serves the request. Some US regions of AWS cost 10% more.

## GPT-6.3 Astra price on the API

| Standard rate, USD per 1M tokens | GPT-6.3 Astra | GPT-6.2 Sol |
| -------------------------------- | ------------- | ----------- |
| Input                            | $8.00         | $2.00       |
| Cached input                     | $0.40         | $0.10       |
| Cache write, 30 minutes          | $10.00        | $2.50       |
| Cache write, 12 hours            | $20.00        | $5.00       |
| Output                           | $40.00        | $10.00      |

OpenAI's own Batch API costs half of that on both models. Fast mode, called Priority until July 2026, costs double on both. Sol also has an Ultrafast mode at three times the Standard rate through February 28, 2027, and six times from March 1. Astra doesn't.

### What caching saves

Caching can matter more than the mode. Take a coding agent that sends 100,000 input tokens and gets 2,000 tokens back on Astra:

| Cost of one Astra turn                  | New input not written to the cache | Written for 30 minutes | Written for 12 hours |
| --------------------------------------- | ---------------------------------- | ---------------------- | -------------------- |
| 80,000 input tokens come from the cache | $0.27                              | $0.31                  | $0.51                |
| Nothing comes from the cache            | $0.88                              | $1.08                  | $2.08                |

A 12-hour write costs twice as much as a 30-minute one. It pays off once you reuse the same text at least twice after breaks of more than 30 minutes, because each break would otherwise mean a new write.

### What you can use where

- **OpenAI directly:** the Batch discount applies to its own Batch API, and 12-hour cache writes to its Responses API.
- **LLM Gateway:** the chat endpoint accepts 30-minute cache writes. The [batch endpoint](https://docs.llmgateway.io/features/batch) bills the same price as live requests.

### The jump at 272,000 tokens

Once a request goes above 272,000 input tokens, the higher rate applies to **all** of it, including the part below the line:

| Astra, Standard rate per 1M tokens | Up to 272K input | Above 272K input |
| ---------------------------------- | ---------------- | ---------------- |
| Input                              | $8.00            | $16.00           |
| Cached input                       | $0.40            | $0.80            |
| Cache write, 30 minutes            | $10.00           | $20.00           |
| Cache write, 12 hours              | $20.00           | $40.00           |
| Output                             | $40.00           | $60.00           |

With no cache reads or writes and 4,000 output tokens, a request at 272,000 input tokens costs $2.34. One token more and it costs $4.59. If your agent compacts its history, set the threshold below that line.

## What Astra costs per task against Sol

The per-token gap is a flat 4×. The per-task gap moves, because the two models use different numbers of tokens to get to an answer. Artificial Analysis runs both on [the same set of tasks](https://artificialanalysis.ai/models/comparisons/gpt-6-3-astra-vs-gpt-6-2-sol) and publishes the average cost. The table leaves out Astra's "persistent" setting, which scores 61 like max but costs $32.18 a task:

| Effort | Astra score | Astra cost | Astra time | Sol score | Sol cost | Sol time |
| ------ | ----------- | ---------- | ---------- | --------- | -------- | -------- |
| Low    | 39          | $0.41      | 1.3 min    | 36        | $0.22    | 1.8 min  |
| Medium | 54          | $1.20      | 2.9 min    | 48        | $0.47    | 3.6 min  |
| High   | 58          | $2.40      | 5.2 min    | 51        | $0.65    | 5.1 min  |
| xHigh  | 59          | $3.39      | 7.6 min    | 52        | $0.73    | 5.9 min  |
| Max    | 61          | $9.33      | 16.9 min   | 54        | $1.14    | 9.3 min  |

Read it across the diagonal. **Astra at medium and Sol at max both score 54, for $1.20 and $1.14 a task.** Astra gets there in about a third of the time.

The other end is where money disappears. Going from high to max on Astra adds three points and almost quadruples the cost. Sol at high costs about a quarter of Astra at high and scores seven points less, which is a good trade for work you can check with a test suite.

These are weighted averages from one index of nine evaluations, read on December 30, 2026. Your prompts, tools and context sizes will move them, so treat the table as a starting point for your own test.

## How much of your Codex plan it uses

Codex counts [credits](https://learn.chatgpt.com/docs/pricing) instead of dollars, and the same 4× shows up. These are the rates at Standard speed. Fast uses two credits for every one on both models:

|                                               | GPT-6.3 Astra | GPT-6.2 Sol |
| --------------------------------------------- | ------------- | ----------- |
| Credits per 1M input tokens                   | 200           | 50          |
| Credits per 1M cached input tokens            | 10            | 2.5         |
| Credits per 1M output tokens                  | 1,000         | 250         |
| Estimated local messages per 5 hours, on Plus | 18 to 150     | 17 to 180   |

The last row looks like it contradicts the first three. OpenAI describes the ranges as estimates rather than fixed limits, and weekly limits can apply on top. A message that asks for a rename and one that asks for a refactor sit at opposite ends of the range.

Pro plans have no five-hour limit at the moment, but weekly limits may apply. Free and Go don't include Astra in Codex.

## Which one to pick

- **Start with Sol at high** for edits, tests, migrations with clear rules and anything a script can verify.
- **Move to Astra at medium** when Sol needs max effort to get there. The cost is about the same and you wait less.
- **Keep Astra at max for the few jobs** where being wrong is expensive. It costs about 8× as much per task as Sol at max.

This page is about price. For context windows, capabilities and the cost of both at monthly volumes, open the [GPT-6.3 Astra vs GPT-6.2 Sol spec comparison](/models/compare/gpt-6.3-astra-vs-gpt-6.2-sol).

## Run the same task on both

The quickest way to settle it is your own prompt. Both models sit behind one endpoint on LLM Gateway, so only `model` and `reasoning_effort` change. The `openai/` prefix selects OpenAI, and `X-No-Fallback` [prevents switching to another provider](https://docs.llmgateway.io/features/routing#disabling-fallback-with-x-no-fallback-header). If either call can't run on OpenAI, the script stops instead of comparing another provider's price.

Pinning a provider needs a pay-as-you-go key; DevPass keys get a 403. Export that key as `LLM_GATEWAY_API_KEY`, save this as `compare.sh` and run it with `bash compare.sh`:

```bash
set -eo pipefail

for run in "openai/gpt-6.2-sol max" "openai/gpt-6.3-astra medium"; do
  read -r model effort <<< "$run"
  jq -n --arg model "$model" --arg effort "$effort" '{
    model: $model,
    reasoning_effort: $effort,
    messages: [{
      role: "user",
      content: "Write a Postgres query that finds gaps longer than one hour in events.created_at."
    }]
  }' | curl -fsS https://api.llmgateway.io/v1/chat/completions \
    -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
    -H "Content-Type: application/json" \
    -H "X-No-Fallback: true" \
    --data-binary @- | jq '{
      model,
      answer: .choices[0].message.content,
      output_tokens: .usage.completion_tokens,
      cost_usd: .usage.cost
    }'
done
```

Read the two answers first, then compare `output_tokens` and `cost_usd`. Swap in a prompt from your own backlog before you decide anything.

Tokens are billed at the Standard rates above. Buying credits adds a [5% platform fee](https://docs.llmgateway.io/learn/billing), and a direct top-up with a card issued outside the US adds another 1.5%. With [your own OpenAI key](https://docs.llmgateway.io/learn/provider-keys), LLM Gateway charges no fee.

---

- **[Try LLM Gateway free](https://llmgateway.io/signup)**
- **[See GPT-6.3 Astra providers and live uptime](/models/gpt-6.3-astra)**
- **[Set reasoning effort per request](https://docs.llmgateway.io/features/reasoning)**
- **[Compare 14 AI coding plans](/blog/best-ai-coding-plans)**
