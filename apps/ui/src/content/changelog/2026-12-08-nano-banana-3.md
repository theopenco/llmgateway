---
id: "138"
slug: "nano-banana-3"
date: "2026-12-08"
title: "Gemini Nano Banana 3"
summary: "Google's Nano Banana 3 is available on the API and in the Lounge Image Studio: editable layers as SVG, native transparent backgrounds, color and font control, edits that stay consistent over many turns, and output up to 8K, from $0.0336 per image."
tags: ["llmgateway", "lounge"]
image:
  src: "/changelog/nano-banana-3.png"
  alt: "A glass banana split into three floating layers above a circuit board chip, the top layer showing a transparency checkerboard, surrounded by cut-out, color, layers, zoom and picture icons on small pedestals"
  width: 1536
  height: 1024
---

Image models have been good at making a picture and bad at changing one: ask for a new headline and the layout shifts, ask for a cut-out and you get a white box to mask by hand. **Gemini Nano Banana 3**, released by Google today, is built for the edit. It is available now as `gemini-nano-banana-3` on every image endpoint and in the Lounge Image Studio.

<video src="/changelog/nano-banana-3-demo.webm" poster="/changelog/nano-banana-3.png" controls playsinline preload="metadata" style="width: 100%; border-radius: 12px; margin: 1.5rem 0;">
</video>

Every image in the video came from `gemini-nano-banana-3` through the gateway API or the Image Studio.

## What Is New

| Capability               | What you get                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------- |
| Editable layers, via SVG | A layered SVG where copy stays live text and every element is its own group                    |
| Transparent backgrounds  | A real RGBA PNG with an alpha channel, for stickers, icons, logos and product cut-outs         |
| Multi-turn consistency   | Characters, products, lighting and layout hold from one edit to the next                       |
| Color and font control   | Recolor with an exact hex code, or restyle text by naming a font                               |
| Adaptive scene effects   | Shadows shift with the object, labels follow curved surfaces, reflections react to the scene   |
| Object isolation         | Name an object and edit or extract it while the rest of the scene stays as it was              |
| Up to 8K                 | `1K` by default, `2K`, `4K` and `8K` on request, in 14 aspect ratios, with 14 reference images |

## Editable Layers as SVG

Ask for `output_format: "svg"` and you get a self-contained SVG instead of a flat image. The headline is a `<text>` element you can rewrite, restyle or move, and each object sits in its own `<g>` group.

```bash
curl -s https://api.llmgateway.io/v1/images/generations \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-nano-banana-3",
    "prompt": "A mid-century poster for a jazz festival in Paris, geometric saxophone, title PARIS JAZZ 2026",
    "output_format": "svg",
    "aspect_ratio": "3:4"
  }' | jq -r '.data[0].b64_json' | base64 -d > poster.svg
```

## Transparent Backgrounds in One Field

Set `background` to `transparent` and the gateway asks Google for an alpha channel, so there is no background to remove afterwards. `opaque` forces a solid background, and `auto`, the default, lets the model decide from your prompt and input image.

```bash
curl -s https://api.llmgateway.io/v1/images/generations \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-nano-banana-3",
    "prompt": "A die-cut sticker of an origami fox, bold outline",
    "background": "transparent",
    "size": "2K"
  }' | jq -r '.data[0].b64_json' | base64 -d > fox.png
```

The same field works on `/v1/images/edits` and as `image_config.background` in `/v1/chat/completions`. `GET /v1/models` reports `supports_transparent_background: true` for the model.

## Edit by Describing the Change

Color, font and object edits need no new parameters. Send the image and say what you want:

```bash
curl -s https://api.llmgateway.io/v1/images/edits \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-nano-banana-3",
    "images": [{ "image_url": "https://example.com/poster.png" }],
    "prompt": "Change the headline to SUMMER SALE in the same font and recolor the mug to #FF5A1F. Keep everything else unchanged."
  }'
```

## In the Lounge Image Studio

Pick Gemini Nano Banana 3 in the [Image Studio](https://lounge.llmgateway.io/image), attach up to 14 reference images, and choose a size from `1K` to `8K`. Switch the output to SVG to get the layered, editable file. Use Compare to run the same prompt against another image model side by side.

## Pricing

Billed at Google's rates: $1.50 per 1M input tokens, $7.50 per 1M text output tokens and $30 per 1M image output tokens.

| Size | Image tokens | Per image |
| ---- | ------------ | --------- |
| `1K` | 1,120        | $0.0336   |
| `2K` | 1,680        | $0.0504   |
| `4K` | 3,780        | $0.1134   |
| `8K` | 11,340       | $0.3402   |

Search grounding is billed at $0.014 per search.

---

**[Image generation docs →](https://docs.llmgateway.io/features/image-generation#gemini-nano-banana-3)** | **[Open the Image Studio →](https://lounge.llmgateway.io/image)**
