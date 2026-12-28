---
id: "151"
slug: "streaming-usage"
date: "2026-12-28"
title: "Usage on Canceled Requests"
summary: "Canceling a stream stops the upstream call. Check estimatedCost on the API log record for estimates. Completed Responses API calls now break out cache writes and audio input."
tags: ["llmgateway"]
image:
  src: "/changelog/streaming-usage.png"
  alt: "A purple stop button interrupts a stream of glass blocks beside an hourglass"
  width: 1536
  height: 1024
  useAsSocialCard: true
---

Stop a long answer before the final usage event and the provider may never send a token count. **Canceled request accounting** uses the counts the provider did send and estimates what’s missing.

## Check the API log record

Cancel before the gateway calls a provider and there’s no charge. After that, chat, Messages and Responses requests can incur charges for the prompt and the output delivered so far. If the gateway estimated a missing count, the API log record has `estimatedCost: true`. The dashboard shows the cost without that flag.

For an unreported prompt, the gateway checks how much of the previous turn the provider could still have cached. If that information isn’t available, it treats the prompt as new input.

## Separate cache writes from reads

On completed `/v1/responses` calls, look inside `usage.input_tokens_details`. A response with cache activity might include:

```json
{
  "cached_tokens": 2048,
  "cache_write_tokens": 1024,
  "cache_creation": {
    "ephemeral_5m_input_tokens": 1024,
    "ephemeral_1h_input_tokens": 0
  }
}
```

Audio input appears as `audio_tokens` when reported. These counts are already part of `input_tokens`. The two lifetimes split the write count, so don’t add them again.

---

**[Canceled requests →](https://docs.llmgateway.io/features/cost-breakdown#canceled-requests)** | **[Understand prompt caching →](https://llmgateway.io/blog/prompt-caching-explained)**
