---
id: "blog-discord-app"
slug: "discord-app"
date: "2026-12-29"
title: "Make a Trailer With the Discord App"
summary: "Use the LLM Gateway Discord app to sketch a scene, record a voice line and start a video job. Choose models and pay with your own project credits."
categories: ["Guides", "Integrations"]
faqs:
  - question: "Which Discord commands let me choose a model?"
    answer: "Use --model before the prompt with ask, image, audio or video. Choose a video model that supports five-second clips. Usage, credits and status do not call a model."
  - question: "Does the Discord app read my server history?"
    answer: "No. It receives the slash command, not the conversation. Include the context you want the model to use."
  - question: "Do I have to pay for a video again to check its status?"
    answer: "No. Use status with the original job ID. Repeating the video command starts another billable job."
image:
  src: "/blog/discord-app.png"
  alt: "Make a Trailer With the Discord App on an LLM Gateway release card"
  width: 1200
  height: 630
  useAsSocialCard: true
---

A five-second trailer needs a setting, a line of dialogue and a camera move. Giving everyone on your Discord server the same API key to try those ideas makes it hard to control who pays.

With the **LLM Gateway** Discord app, one person installs the app in a channel. Each creator links a different project key. Commands return private replies, so you can decide which drafts to share.

## Add the Discord app to your server

Check [Slack and Discord](/bots) first. If Discord says **not configured**, installation isn’t available on this deployment yet. You don’t need a key until the app is installed.

Choose [Add to Discord](/integrations/discord). Select a server where you can install apps and a channel for commands. Already have the app? Go straight to [Slack and Discord](/bots), choose **Discord**, enter a dedicated [project key](https://docs.llmgateway.io/learn/api-keys) with a spending limit, and create a link code.

Choose **Copy prompt**. Select `/llmgateway` in Discord and paste `link` and the code in **prompt**, not in a regular message. Use the code once within five minutes. Never send a project key in Discord.

## Sketch the opening shot

In each example, enter the text after `/llmgateway` in **prompt**. Start with the setting:

```text
/llmgateway image A lighthouse made of sea glass on a black sand beach. Moonlight. Wide shot.
```

Open the result and pick one detail to carry forward. Here it’s the sea glass. The bot doesn’t read your channel history or pass the previous image to a video model. Repeating that detail in the next prompt gives the model a visual direction, not an exact reference frame.

## Record a line, then direct the camera

```text
/llmgateway audio When the tide goes out, the lighthouse wakes.
/llmgateway video A sea glass lighthouse on black sand. Slowly push toward the lens as it lights up.
```

Those are separate generations. The first creates an audio clip. The second starts a five-second video job and returns an ID. To choose a specific model, put `--model MODEL_ID` between `video` and the description. Check the [video guide](https://docs.llmgateway.io/features/video-generation) for supported durations.

Use the ID from the reply to check progress:

```text
/llmgateway status VIDEO_ID
```

Repeating `video` starts another billable job. Checking `status` retrieves the existing one. Save the result when it’s ready. For inline image and audio files, open the private link within ten minutes while signed in to the linked account. Treat temporary video links like the file itself.

To finish the trailer, line up the voice clip with the light turning on in your editor. The bot returns the assets separately. Upload the cut you like to your channel.

## Check what the session used

Run `/llmgateway usage today` to see requests, tokens and costs for the current UTC date. The report covers the usage you can see in the project, not just the trailer. A separate key with a spending limit keeps the next round of experiments within budget.

---

- **[Add the Discord app](/integrations/discord)**
- **[See the media commands](https://docs.llmgateway.io/features/channel-bots)**
- **[Use the same project in Slack](/blog/slack-bot)**
