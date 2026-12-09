---
id: "137"
slug: "happywan-happyhorse-stop-seed"
date: "2026-12-08"
title: "HappyWan and HappyHorse Video, stop and seed"
summary: "Alibaba's HappyWan and HappyHorse video models join the catalogue with per-second pricing by resolution. Chat completions now forward stop and seed to the providers that support them instead of dropping them, and Airside carriers whose endpoints only take inline images can list vision models."
tags: ["llmgateway", "airside"]
image:
  src: "/changelog/happywan-happyhorse-stop-seed.png"
  alt: "A glowing film clapperboard on a circuit board chip, surrounded by a play button, a film reel, a stop sign and a dice on small pedestals"
  width: 1536
  height: 1024
---

Three smaller additions this week: four video models from Alibaba, two request parameters that used to be dropped without a word, and a fix for Airside carriers that only accept inline images.

## HappyWan and HappyHorse Video

Alibaba's two new video families are available through `alibaba` and billed per second of generated video, with the price set by resolution.

- **HappyWan** generates clips of 2 to 45 seconds at up to 1080p, with audio on or off. It takes first and last frames and up to 10 reference images.
- **HappyHorse** generates clips of 3 to 15 seconds, always with audio. It takes a first frame or up to 9 reference images, the gateway picks the matching text, image or reference mode from your request, and videos come back without the provider's watermark.

The [video generation docs](https://docs.llmgateway.io/features/video-generation) list each model's sizes and durations, and the [models page](https://llmgateway.io/models?filters=1&videoGeneration=true) shows current prices.

```bash
curl https://api.llmgateway.io/v1/videos \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "happywan",
    "prompt": "A paper boat sailing down a rain gutter, macro shot",
    "size": "1280x720",
    "seconds": 5
  }'
```

## stop and seed Are Forwarded

`/v1/chat/completions` used to drop `stop` and `seed` for every provider, so stop sequences and seeded sampling did nothing. Both are now forwarded in the provider's own format, where the provider mapping that serves the request supports them:

| Provider format        | `stop`                           | `seed`                  |
| ---------------------- | -------------------------------- | ----------------------- |
| OpenAI-compatible chat | `stop`                           | `seed`                  |
| Anthropic Messages     | `stop_sequences`                 | Not supported           |
| AWS Bedrock Converse   | `inferenceConfig.stopSequences`  | Not supported           |
| Google                 | `generationConfig.stopSequences` | `generationConfig.seed` |

`stop` takes a string or up to 4 strings. `/v1/messages` maps `stop_sequences` the same way.

Forwarding depends on the mapping, not only on the format. A provider mapping that declares its supported parameters without `stop` or `seed` does not receive them, and models served through a provider's Responses API receive neither. Check `supported_parameters` in `GET /v1/models` before you rely on either one.

## Airside: Inline-Only Image Listings

Some carrier endpoints accept images only as inline `data:` URLs and reject a remote image URL. Airside's vision check now tests both, and a listing that needs inline images is marked **Inline images only**. For those listings the gateway downloads the remote image, with the same URL safety checks and size limits as before, and sends it inline, so callers can keep passing URLs.

Also in this release: when the gateway inlines a remote image, it now accepts PNG, JPEG, WebP and GIF files served as `application/octet-stream`.

---

**[Video generation docs →](https://docs.llmgateway.io/features/video-generation)** | **[Browse all models →](https://llmgateway.io/models)**
