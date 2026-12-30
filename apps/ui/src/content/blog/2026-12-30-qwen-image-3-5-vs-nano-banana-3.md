---
id: "blog-qwen-image-3-5-vs-nano-banana-3"
slug: "qwen-image-3-5-vs-nano-banana-3"
date: "2026-12-30"
title: "How to Use Qwen Image 3.5 (vs Nano Banana 3)"
summary: "Generate, edit and cut out images with Qwen Image 3.5 through one API. See seven first-try results next to Nano Banana 3, with the prompts, prices, speed and the cases Qwen lost."
categories: ["Guides"]
model: "qwen-image-3.5"
faqs:
  - question: "How much does Qwen Image 3.5 cost?"
    answer: "$0.012 per image up to 2.25 megapixels and $0.024 above that, up to 2K. Each reference image adds $0.008. There are no thinking or text token charges."
  - question: "Is Qwen Image 3.5 better than Nano Banana 3?"
    answer: "It depends on the picture. In our seven tests, Qwen did better on hard light and on a scene built from three references. Nano Banana 3 did better on a transparent logo, a chain of five edits and a dense infographic. It was one sample per prompt, so test your own prompts before you decide."
  - question: "Can Qwen Image 3.5 make transparent images?"
    answer: "Yes. Set `background` to `transparent` and you get a PNG with an alpha channel. In our test the background was not fully clear: most of it sat at alpha 1 to 8 out of 255, so check it on a strong color."
  - question: "How many reference images does Qwen Image 3.5 accept?"
    answer: "Up to 10 per request, at $0.008 each. Nano Banana 3 accepts up to 14 at about $0.0017 each, so it becomes the cheaper model once you send several references."
image:
  src: "/blog/qwen-image-3-5-vs-nano-banana-3.webp"
  alt: "The same fisherman portrait prompt in two results: Qwen Image 3.5 on the left with a hard beam across half of the face, Nano Banana 3 on the right with softer light over most of the face"
  width: 1536
  height: 1024
---

Picking an image model from its launch gallery tells you little. You see the best shots, not the misspelled planet. So we sent seven prompts to **Qwen Image 3.5** and Nano Banana 3, kept the first result from each and wrote down what went wrong.

The short version: without reference images, Qwen Image 3.5 costs less than half as much and did better with light and mood. Nano Banana 3 was faster and more careful with instructions, transparency and dense text. Both run through **LLM Gateway** with the same key, so you can switch by changing the `model` and `size` fields.

## Generate an image with Qwen Image 3.5

Create an [API key](https://docs.llmgateway.io/learn/api-keys), then send a prompt and a size:

```bash
curl -s https://api.llmgateway.io/v1/images/generations \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "qwen-image-3.5",
    "prompt": "A lighthouse in a storm at dusk, one beam of light through heavy rain, photoreal",
    "size": "1536x1024"
  }' | jq -r '.data[0].b64_json' | base64 --decode > lighthouse.png
```

Sizes are where a first request can go wrong:

- **Send pixels, not a tier.** `1536x1024` works. `1K` and `2K` return a `400`.
- **Always set a size.** Without one the model picks its own and can bill you for 2K.
- **The price changes at 2.25 megapixels.** `1024x1024` and `1536x1024` bill at the 1K price, `2048x2048` and `2688x1536` at the 2K price.
- **The shape is up to you.** Any width and height works from 512x512 up to 2048x2048 total pixels, with a ratio between 1:8 and 8:1.

The endpoint is OpenAI-compatible, so the OpenAI SDK works too: our [image API guide](/blog/generate-images-api) shows the setup.

### Get a transparent background

Add `background` and name what should stay in the picture:

```bash
curl -s https://api.llmgateway.io/v1/images/generations \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "qwen-image-3.5",
    "prompt": "A flat sticker of a red panda holding a coffee cup, thick outline",
    "size": "1024x1024",
    "background": "transparent"
  }' | jq -r '.data[0].b64_json' | base64 --decode > sticker.png
```

You get a PNG with an alpha channel. Place it on a strong color before you ship it, because the background can keep a faint haze. The logo test below shows why.

### Edit with reference images

Send 1 to 10 images as HTTPS or base64 data URLs and refer to them by number in the prompt:

```bash
curl -s https://api.llmgateway.io/v1/images/edits \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "qwen-image-3.5",
    "images": [
      { "image_url": "https://llmgateway.io/blog/qwen-image-3-5/ref-person.webp" },
      { "image_url": "https://llmgateway.io/blog/qwen-image-3-5/ref-product.webp" },
      { "image_url": "https://llmgateway.io/blog/qwen-image-3-5/ref-place.webp" }
    ],
    "prompt": "The woman from image 1 sits on the terrace from image 3 and holds the bottle from image 2.",
    "size": "1536x1024"
  }' | jq -r '.data[0].b64_json' | base64 --decode > scene.png
```

This request costs $0.036: $0.012 for the image plus $0.008 for each of the three references. There is no mask field, so describe the area you want to change in words.

The picture below used all 10 references in one request: two people, a dog, a bicycle, an umbrella, a basket, a guitar, a blanket, a lantern and the meadow. At 2K it cost $0.104.

<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/ten-references.webp" alt="A woman plays a blue guitar on a patchwork blanket under an oak by a lake, next to a man with a yellow umbrella, a dog, a wicker basket, a red bicycle and a copper lantern" width="1600" height="900" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption>Qwen Image 3.5, ten reference images in one request</figcaption></figure>

### Try it in the Image Studio

No code needed: open the [Lounge Image Studio](https://lounge.llmgateway.io/image) and pick Qwen Image 3.5. Choose one of ten sizes, attach up to 10 references and describe the picture. **Compare** runs the same prompt on a second model and shares one size between them, so pair Qwen with a model that also takes pixel sizes. The studio has no switch for transparent backgrounds, so use the API for those.

## Qwen Image 3.5 vs Nano Banana 3 on the same prompts

We wrote every prompt before seeing any result. Each model got one try with the same shape and a matching size, with no picking and no second attempts. The time and price under each picture are what that request took and cost.

One sample per prompt shows what can happen, not how often. Read these as examples.

### 1. A portrait in hard light

> A photoreal close portrait of an elderly fisherman inside a dark wooden boat shed, lit only by one low shaft of evening sun that crosses half of his face, dust floating in the beam, the other half of his face in deep shadow with detail still visible, wet wool sweater, gray stubble, 85mm lens, natural skin texture, no text.

<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr)); gap: 1rem; align-items: start; margin: 1.5rem 0;">
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/portrait-qwen.webp" alt="Fisherman in a dark boat shed, a hard beam of light lighting one half of his face" width="1200" height="1789" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption><strong>Qwen Image 3.5</strong><br />60.7 s, $0.024</figcaption></figure>
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/portrait-nano.webp" alt="Fisherman in a dark boat shed, soft light over most of his face" width="1200" height="1800" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption><strong>Nano Banana 3</strong><br />27.2 s, $0.063</figcaption></figure>
</div>

**Better: Qwen.** The beam really splits the face, and you can see water on the wool. Nano Banana 3 has crisper skin, but the light covers most of the face and the sweater looks dry. Neither man looks clearly elderly.

### 2. A poster in three scripts

> A finished event poster for a night market. Big headline: "NIGHT MARKET". Under it the Japanese line: "夜市 毎週土曜日". Then this small text, exactly as written, in three short lines: "Every Saturday, 6 PM to midnight", "Pier 9, Harbor Street", "Free entry. Bring your own bowl." At the bottom, one line in Arabic: "أهلا وسهلا بالجميع". Illustrated style with paper lanterns, food stalls and steam, deep indigo and warm orange palette, clean layout, no other text.

<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr)); gap: 1rem; align-items: start; margin: 1.5rem 0;">
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/poster-qwen.webp" alt="Night market poster with a large flat headline in capitals and Japanese, English and Arabic text" width="1200" height="1490" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption><strong>Qwen Image 3.5</strong><br />59.5 s, $0.024</figcaption></figure>
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/poster-nano.webp" alt="Night market poster with a curved headline in small capitals and a detailed harbor scene" width="1200" height="1500" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption><strong>Nano Banana 3</strong><br />17.5 s, $0.059</figcaption></figure>
</div>

**Close, slightly Qwen.** Every line is correct on both, Japanese and Arabic included. Qwen has more impact as a poster. Nano Banana 3 drew a richer scene, but set the headline in small capitals and added a chalkboard with scribbles although the prompt asked for no other text.

### 3. A product shot

> A keynote-quality product shot of an unbranded pair of wireless over-ear headphones in brushed titanium and matte black, floating at a slight angle over a dark reflective surface, a single soft rim light from behind and a thin warm highlight along the headband, precise machined details, fabric ear cushions, near-black gradient background, no text, no logo.

<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr)); gap: 1rem; align-items: start; margin: 1.5rem 0;">
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/headphones-qwen.webp" alt="Titanium headphones with a glowing warm line along the headband over a bright pool of light" width="1400" height="781" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption><strong>Qwen Image 3.5</strong><br />85.7 s, $0.024</figcaption></figure>
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/headphones-nano.webp" alt="Titanium headphones on a near-black background with a quiet reflection" width="1400" height="787" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption><strong>Nano Banana 3</strong><br />19.9 s, $0.059</figcaption></figure>
</div>

**Split.** Qwen delivered the rim light and the warm line along the headband, but the floor is a bright pool instead of a dark reflection. Nano Banana 3 has the more believable hinges and ear cups. Its light is weaker, so the picture feels flatter.

### 4. A logo with a transparent background

> A logo icon for a fictional tea company: a simple flat fox curled around a teacup, its tail forming the steam, two colors only, burnt orange and dark green, bold clean shapes, centered, with open gaps between the tail and the cup, transparent background, no text.

<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr)); gap: 1rem; align-items: start; margin: 1.5rem 0;">
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/logo-qwen.webp" alt="Fox logo with a head and tail around a green cup, the steam a separate shape" width="1024" height="1024" loading="lazy" style="margin: 0; border-radius: 12px; background: conic-gradient(#ffffff 90deg, #e5e7eb 90deg 180deg, #ffffff 180deg 270deg, #e5e7eb 270deg) 0 0 / 24px 24px;" /><figcaption><strong>Qwen Image 3.5</strong><br />32.6 s, $0.012</figcaption></figure>
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/logo-nano.webp" alt="Fox logo with a complete sleeping fox whose tail turns into the steam of a green cup" width="1024" height="1024" loading="lazy" style="margin: 0; border-radius: 12px; background: conic-gradient(#ffffff 90deg, #e5e7eb 90deg 180deg, #ffffff 180deg 270deg, #e5e7eb 270deg) 0 0 / 24px 24px;" /><figcaption><strong>Nano Banana 3</strong><br />26.8 s, $0.055</figcaption></figure>
</div>

**Better: Nano Banana 3, clearly.** Its fox is complete and the tail turns into the steam. Qwen drew a head and a tail with no readable body.

The transparency differs too. In Nano Banana 3's file, 75% of the pixels are fully clear. In Qwen's file, a similar share sits at alpha 1 to 8 out of 255. It looks transparent, but a faint haze can show on strong colors. The checkerboard above is our page showing through both files.

### 5. Three references in one photo

<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(6rem, 1fr)); gap: 1rem; align-items: start; margin: 1.5rem 0;">
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/ref-person.webp" alt="Woman with curly auburn hair, round tortoiseshell glasses and a mustard sweater" width="640" height="640" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption>Image 1</figcaption></figure>
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/ref-product.webp" alt="Teal bottle with a bamboo cap and a copper ring" width="640" height="640" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption>Image 2</figcaption></figure>
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/ref-place.webp" alt="Rooftop terrace with a long wooden table at golden hour" width="640" height="640" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption>Image 3</figcaption></figure>
</div>

> Combine the three reference images into one natural photo: the woman from image 1 sits at the wooden table on the rooftop terrace from image 3 and holds the teal water bottle from image 2 in her right hand. Keep her face, hair, glasses and sweater the same, keep the bottle's bamboo cap and copper ring, match the golden hour light, and frame her from the waist up. No text.

<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr)); gap: 1rem; align-items: start; margin: 1.5rem 0;">
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/references-qwen.webp" alt="The woman sits on the terrace with a calm expression and holds the bottle in her right hand" width="1400" height="939" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption><strong>Qwen Image 3.5</strong><br />90.1 s, $0.048</figcaption></figure>
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/references-nano.webp" alt="The woman sits at the table on the terrace, smiles with teeth and holds the bottle in her left hand" width="1400" height="933" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption><strong>Nano Banana 3</strong><br />58.6 s, $0.059</figcaption></figure>
</div>

**Better: Qwen.** The bottle is in her right hand as asked, and her face stays closer to the reference. She is slightly large for the scene. Nano Banana 3 has the more natural table and light, but put the bottle in her left hand and gave her a new smile.

### 6. Five edits in a row

Each edit started from the result of the one before.

<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr)); gap: 1rem; align-items: start; margin: 1.5rem 0;">
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/cabin-start.webp" alt="Wooden cabin with a dark green door beside a lake in summer" width="1200" height="800" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption>The starting photo</figcaption></figure>
<ol style="margin: 0;"><li>Change the season to deep winter: snow on the roof, the ground and the trees. Keep the cabin, the camera angle and the composition exactly the same.</li><li>Now make it night. Warm light glows from both windows of the cabin and there are stars in the sky. Keep everything else the same.</li><li>Add a wooden sign to the right of the door that reads "NORTH CABIN" in white capital letters. Keep everything else the same.</li><li>Add a red canoe leaning upright against the left wall of the cabin. Keep everything else the same.</li><li>Turn it back to daytime with a clear blue sky, but keep the snow, the sign, the canoe and the cabin exactly as they are.</li></ol>
</div>

<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr)); gap: 1rem; align-items: start; margin: 1.5rem 0;">
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/cabin-night-qwen.webp" alt="Snowy cabin at night with a large North Cabin sign above the door and a red canoe" width="1200" height="805" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption><strong>Qwen Image 3.5</strong><br />After edit 4</figcaption></figure>
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/cabin-night-nano.webp" alt="Snowy cabin at night with a small North Cabin sign to the right of the door and a red canoe" width="1200" height="800" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption><strong>Nano Banana 3</strong><br />After edit 4</figcaption></figure>
</div>

<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr)); gap: 1rem; align-items: start; margin: 1.5rem 0;">
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/cabin-day-qwen.webp" alt="The cabin in daylight with washed-out trim and the large sign" width="1200" height="805" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption><strong>Qwen Image 3.5</strong><br />After edit 5. All five: 267 s, $0.10</figcaption></figure>
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/cabin-day-nano.webp" alt="The cabin in daylight with green trim, the small sign and the canoe" width="1200" height="800" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption><strong>Nano Banana 3</strong><br />After edit 5. All five: 131 s, $0.21</figcaption></figure>
</div>

**Better: Nano Banana 3.** Its sign is to the right of the door as asked, and the door and window frames stay green to the end. Qwen's night is more convincing, but its sign is too large and hangs above the door. The green trim fades after the second edit and never comes back, and the last picture looks smeared up close.

Nano Banana 3 took liberties too: it froze the lake and added chimney smoke in the first edit. Alibaba also has a setting for consistent edits that LLM Gateway does not expose, so this is not Qwen's best case.

### 7. An infographic full of facts

> A dense, clean infographic titled "THE EIGHT PLANETS". Show all eight planets of the Solar System in order from the Sun, drawn with correct relative look. Next to each planet print its name, its diameter in kilometers and the length of one day (its rotation period). Add a small footer with the average distance from the Earth to the Sun in kilometers. Use correct real-world numbers, a dark background, thin divider lines and a clear grid. All text in English.

<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr)); gap: 1rem; align-items: start; margin: 1.5rem 0;">
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/planets-qwen.webp" alt="Planet infographic in a table, with the last planet labeled Nepture and cut off at the edge" width="1300" height="1938" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption><strong>Qwen Image 3.5</strong><br />82.5 s, $0.024</figcaption></figure>
<figure style="margin: 0;"><img src="/blog/qwen-image-3-5/planets-nano.webp" alt="Planet infographic with eight cards, each with a name, diameter and day length" width="1300" height="1950" loading="lazy" style="margin: 0; border-radius: 12px;" /><figcaption><strong>Nano Banana 3</strong><br />31.0 s, $0.073</figcaption></figure>
</div>

**Better: Nano Banana 3.** Qwen's table is easier to read and its numbers are correct, but the last row says **“Nepture”** and that planet is cut off. You can't publish it without a fix. We found no error in Nano Banana 3's version, though it drew every planet at the same size and added a column nobody asked for.

## What each image costs

| List price           | Qwen Image 3.5 | Nano Banana 3                                |
| -------------------- | -------------- | -------------------------------------------- |
| Image at 1K          | $0.012         | $0.0336                                      |
| Image at 2K          | $0.024         | $0.0504                                      |
| Each reference image | $0.008         | about $0.0017                                |
| Thinking and text    | none           | $0.005 to $0.023 more per image in our tests |

Reference images change the answer. A Qwen reference costs almost five times as much, so the lower image price is used up after a few:

| References | Qwen at 1K  | Nano at 1K  | Qwen at 2K  | Nano at 2K  |
| ---------- | ----------- | ----------- | ----------- | ----------- |
| 0          | **$0.0120** | $0.0336     | **$0.0240** | $0.0504     |
| 1          | **$0.0200** | $0.0353     | **$0.0320** | $0.0521     |
| 3          | **$0.0360** | $0.0386     | **$0.0480** | $0.0554     |
| 4          | $0.0440     | **$0.0403** | **$0.0560** | $0.0571     |
| 5          | $0.0520     | **$0.0420** | $0.0640     | **$0.0588** |
| 10         | $0.0920     | **$0.0504** | $0.1040     | **$0.0672** |

On list prices, **Nano Banana 3 is cheaper from 4 references at 1K and from 5 at 2K**. With the thinking tokens we were billed for, the switch came one reference later. The API reports what a request cost in `usage.cost`.

## How long you wait

| Median time per image | Qwen Image 3.5    | Nano Banana 3     |
| --------------------- | ----------------- | ----------------- |
| At 1K, 6 images       | 45.5 s (33 to 90) | 24.6 s (15 to 45) |
| At 2K, 5 images       | 82.5 s (60 to 90) | 27.2 s (18 to 59) |

We measured this on one day, December 30, 2026. If someone is waiting in front of a screen, the difference matters. For a batch job, it may not.

## Which one to use

| You need                           | Start with     | Why                                                       |
| ---------------------------------- | -------------- | --------------------------------------------------------- |
| Many images from text, on a budget | Qwen Image 3.5 | Less than half the price at 1K and 2K                     |
| Mood, drama and hard light         | Qwen Image 3.5 | It followed the light in our portrait and product prompts |
| A photo from up to 3 references    | Qwen Image 3.5 | Closer to the references here, and still cheaper          |
| A scene from 5 or more references  | Nano Banana 3  | Lower list price, and it takes up to 14                   |
| Logos and cut-outs                 | Nano Banana 3  | Fully clear background, plus layered SVG output           |
| A series of edits to one picture   | Nano Banana 3  | Less drift over five edits                                |
| Dense text and facts               | Nano Banana 3  | No errors found in our infographic                        |
| Fast answers, or output above 2K   | Nano Banana 3  | Shorter waits, and sizes up to 8K                         |

Whichever you pick, read every word in the picture before you publish it.

---

- **[Try LLM Gateway free](https://llmgateway.io/signup)**
- **[See Qwen Image 3.5 prices and limits](https://llmgateway.io/models/qwen-image-3.5)**
- **[Read the image generation docs](https://docs.llmgateway.io/features/image-generation#alibaba-models)**
- **[Generate images with one API](/blog/generate-images-api)**
