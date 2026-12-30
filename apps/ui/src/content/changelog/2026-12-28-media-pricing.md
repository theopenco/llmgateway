---
id: "147"
slug: "media-pricing"
date: "2026-12-28"
title: "Image and Video Pricing Tables"
summary: "Check the price for a specific output size, quality or clip length on the model page. Airside carriers can also declare how many input images their vision endpoints accept."
tags: ["llmgateway", "airside"]
image:
  src: "/changelog/media-pricing.png"
  alt: "A transparent filmstrip loops around a landscape tile and a coin"
  width: 1536
  height: 1024
  useAsSocialCard: true
---

The lowest rate on a model card may not cover the clip you want to make. **Image and video pricing tables** now show which settings change the price before you send a request.

## Compare the same output

Open a model’s **Pricing** tab. For images, compare sizes and quality levels, or check the token rates for models billed by token. For video, use the estimator to compare resolutions, duration, audio and reference video where supported.

For example, on Seedance 2.6 you can let the model pick the length with `"seconds": -1` on `POST /v1/videos`. The gateway reserves credits for the 30-second maximum and bills the actual tokens. A reference video can change the rate even when the output length stays the same.

## Route around image input limits

In [Airside](https://docs.llmgateway.io/features/airside#images-per-request), carriers can set **Images per request** on a vision listing. The gateway counts images across the whole chat and skips deployments whose limit you exceed. If you pin a capped provider or there’s no alternative, you get a `400` with the limit before inference.

---

**[Video pricing →](https://docs.llmgateway.io/features/video-generation)** | **[Compare models →](https://llmgateway.io/models)**
