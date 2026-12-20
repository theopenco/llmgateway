---
id: "141"
slug: "kling-4-5-preview"
date: "2026-12-17"
title: "Kling 4.5 Preview Is Live"
summary: "Make clips up to 45 seconds with sound in Lounge Video Studio or through the LLM Gateway API. Start with text or frames, then finish a 480p draft at 1080p."
tags: ["llmgateway", "lounge"]
image:
  src: "/changelog/kling-4-5-preview.png"
  alt: "Two illustrated rivals meet in a ring of vapor above the clouds in Before It Lands"
  width: 1536
  height: 1024
---

Getting the timing right can take several tries. [**Kling 4.5 Preview**](/models/kling-v4-5-preview) lets you try a shot at 480p, then finish the same take at 1080p without changing the motion, framing or sound. It’s available through Atlas Cloud in [Lounge Video Studio](https://lounge.llmgateway.io/video?model=kling-v4-5-preview) and the video API.

## Watch six shots become one minute

In _Before It Lands_, Jensen Huang flips a coin. Before it lands, he and Dario Amodei are fighting above the clouds. This is a fictional AI-generated anime, not footage of a real event.

<video src="/changelog/kling-4-5-preview/before-it-lands.webm" poster="/changelog/kling-4-5-preview/film.webp" controls playsinline preload="none" aria-label="Before It Lands, a one-minute fictional anime with music and sound effects" style="width: 100%; border-radius: 12px; margin: 1.5rem 0;"></video>

Kling generates 3 to 45 seconds per request, with audio on every clip. We made six direct 1080p takes in Studio, cut them together and added a score. The four-second pause at 00:34 starts with a new close-up. At the other cuts, the last drawing of one shot becomes the first drawing of the next.

## Keep characters consistent

The first cut changed the characters’ faces and shirts between shots. For the second cut, we made eight illustrations in Image Studio, corrected the hair and glasses, and repeated the same wardrobe description in each prompt. The walkthrough shows the Studio settings, reference frames and final edit.

<video src="/changelog/kling-4-5-preview/studio-walkthrough.webm" poster="/changelog/kling-4-5-preview/studio.webp" controls playsinline preload="none" aria-label="Captioned Video Studio walkthrough with before and after frames from the short" style="width: 100%; border-radius: 12px; margin: 1.5rem 0;"></video>

[Open the six prompts and settings](/changelog/kling-4-5-preview/shots.json). To try the first shot, choose **1080p final** and **7s** in Video Studio. Paste the first prompt and attach the [coin toss](/changelog/kling-4-5-preview/frames/open.jpg) as the first frame and the [blocked kick](/changelog/kling-4-5-preview/frames/block.jpg) as the last frame. Check the estimate before choosing **Generate**.

You can also use text alone, either frame on its own, or both frames. A frame sets the aspect ratio. With a frame, the prompt is optional.

## Try a draft through the API

For a cheaper motion test, send a request like this one. It starts a paid seven-second draft, separate from the direct renders used in the film.

```bash
curl -fsS https://api.llmgateway.io/v1/videos \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "atlascloud/kling-v4-5-preview",
    "seconds": 7,
    "draft": true,
    "prompt": "Hand-drawn anime. A brass coin spins above an empty crosswalk. Follow the coin as the street rises behind it. Sound: a metallic ping, then a low rumble."
  }'
```

Save the returned `id`. Check `GET /v1/videos/{id}` until the status is `completed`, then watch the draft at `GET /v1/videos/{id}/content`. To finish it within 14 days of creation, send only the same `model` and the approved gateway video ID as `draft_id` to `POST /v1/videos` from the same project.

A draft costs $0.06006 per second. Finishing costs another $0.22386 per second, the same rate as a direct 1080p render. Both use a funded project with access to Atlas Cloud. Coding-plan credits do not cover video generation.

---

**[Read the video API guide](https://docs.llmgateway.io/features/video-generation#kling-45-preview-generate-and-finish-a-draft)** | **[Try Kling 4.5 Preview](https://llmgateway.io/models/kling-v4-5-preview)**
