---
id: "144"
slug: "ordered-model-fallback"
date: "2026-12-28"
title: "Ordered Model Fallback and Routing Targets"
summary: "Choose up to three chat models in order, cap token prices and tell the gateway how quickly you want the first token."
tags: ["llmgateway"]
image:
  src: "/changelog/ordered-model-fallback.png"
  alt: "A glass marble at a railway switch with a broken track and a second route around it"
  width: 1536
  height: 1024
  useAsSocialCard: true
---

A second provider helps when one endpoint goes down. If every provider for that model is unavailable, you still need a backup. **Ordered model fallback** lets you choose it in the same request.

## Set the order

Send up to three distinct IDs to `POST /v1/chat/completions`. If you send both fields, `model` comes first and counts toward the three.

```json
{
  "model": "deepseek-v4-flash",
  "models": ["glm-4.7"],
  "messages": [
    {
      "role": "user",
      "content": "Give this ticket a short title: search is timing out."
    }
  ]
}
```

The gateway tries eligible providers for the first model. It moves on after an outage such as a timeout before output. A rate limit, a policy block or a budget denial stops the chain. Once a stream starts returning output or reasoning, it stays on that model.

## Set a price ceiling or a speed target

| Field                      | What it does                                                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `max_price`                | Filters catalogue rates by your `input` or `output` ceiling in USD per token. It doesn’t cap direct provider billing on your own key. |
| `preferred_max_latency`    | Favors routes that reach the first token within this many seconds.                                                                    |
| `preferred_min_throughput` | Favors routes that generate at least this many output tokens per second.                                                              |

The ceiling applies to every model. If none of a model’s eligible routes fit, the gateway returns `400` rather than moving to a cheaper model. Speed targets are preferences, not deadlines. Coding plans reject the two speed fields.

---

**[Routing reference →](https://docs.llmgateway.io/features/routing#ordered-model-fallback)** | **[Plan a fallback chain →](https://llmgateway.io/blog/llm-model-fallback)**
