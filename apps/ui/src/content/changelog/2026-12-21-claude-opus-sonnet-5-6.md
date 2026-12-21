---
id: "143"
slug: "claude-opus-sonnet-5-6"
date: "2026-12-21"
title: "Claude Opus 5.6 and Sonnet 5.6"
summary: "Anthropic's Claude Opus 5.6 and Claude Sonnet 5.6 are on the gateway at the same prices as the 5.5 models, with a 1M context window and always-on adaptive thinking. Check your effort level and schema handling before you switch."
tags: ["llmgateway"]
image:
  src: "/changelog/claude-opus-sonnet-5-6.png"
  alt: "Claude Opus 5.6 and Sonnet 5.6 title card with the LLM Gateway logo"
  width: 1200
  height: 630
---

A new model version usually means a pricing review and a round of request changes before you can compare it with the one you run today. **Claude Opus 5.6** and **Claude Sonnet 5.6** keep the per-token prices, context window and output limit of the 5.5 models, so you can test them by changing the model ID.

## Pick a model

| Spec           | `claude-opus-5-6`                                 | `claude-sonnet-5-6`                               |
| -------------- | ------------------------------------------------- | ------------------------------------------------- |
| Built for      | Long-running agentic coding and knowledge work    | Well-scoped coding, agent and enterprise work     |
| Context        | 1M tokens                                         | 1M tokens                                         |
| Max output     | 128K tokens                                       | 128K tokens                                       |
| Input / output | $4 / $20 per 1M tokens                            | $2 / $10 per 1M tokens                            |
| Cache read     | $0.20 per 1M tokens                               | $0.10 per 1M tokens                               |
| Cache write    | $5 (5-minute) / $8 (1-hour) per 1M tokens         | $2.50 (5-minute) / $4 (1-hour) per 1M tokens      |
| Thinking       | Always on, `reasoning_effort` from `low` to `max` | Always on, `reasoning_effort` from `low` to `max` |

Prices are for global endpoints. Bedrock `us` and Vertex AI `eu` cost 10% more, cached tokens included.

Both take text and images, and support tool use and JSON schema output. PDF input works on every platform except Amazon Bedrock. Web search is native everywhere else; on Bedrock, [the gateway runs the search](https://docs.llmgateway.io/features/web-search#gateway-run-search) and bills it at the search engine's price.

```bash
curl https://api.llmgateway.io/v1/chat/completions \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-opus-5-6",
    "reasoning_effort": "high",
    "messages": [{ "role": "user", "content": "Review this pull request for concurrency bugs." }]
  }'
```

## Check these before you switch

- **Effort defaults to `medium`.** Claude Sonnet 5.5 defaults to `high`, so a Sonnet request without `reasoning_effort` now thinks less. On `/v1/messages`, adaptive thinking without an effort is still sent as `high`. Set the level yourself.
- **JSON can end unfinished.** When the output never matches your schema, Anthropic stops with `schema_enforcement_failed` and still bills the tokens. The gateway returns `finish_reason: "length"`, or `stop_reason: "max_tokens"` on `/v1/messages`. Parse the JSON only after a normal stop.
- **Schemas are stricter.** Most keywords outside JSON Schema return a `400`. Replace `nullable` with a type list that includes `null`.
- **Tools can't be forced.** The gateway sends `tool_choice: "required"` or a named function as `auto`, so handle replies without a tool call.
- **Conversations must end on a user or tool message.** A trailing assistant message returns a `400`.
- **Claude Opus 5.6 requires 30-day data retention** on every platform, except for organizations approved for zero retention.

Both models are listed on Anthropic, Amazon Bedrock, Google Vertex AI and Microsoft Foundry. With your own cloud account, enable the model there first. On Bedrock and Vertex AI, Claude Opus 5.6 also needs data retention turned on. On Foundry, choose the **Hosted on Anthropic** option.

---

**[Read the reasoning docs →](https://docs.llmgateway.io/features/reasoning)** | **[See Claude Opus 5.6 →](https://llmgateway.io/models/claude-opus-5-6)**
