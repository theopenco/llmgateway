---
id: "153"
slug: "slack-and-discord-bots"
date: "2026-12-29"
title: "Slack and Discord Bots"
summary: "Connect a Slack or Discord channel, ask a model and check usage with your own project key. Airside members can turn on provider error warnings for the channel."
tags: ["llmgateway", "airside"]
image:
  src: "/changelog/slack-and-discord-bots.png"
  alt: "Slack and Discord Bots on an LLM Gateway release card"
  width: 1200
  height: 630
  useAsSocialCard: true
---

Sharing a bot used to mean deciding whose API key everyone would use. The **Slack bot and Discord app** let the installer choose a channel and each member link their own project. Slash command replies are private.

**Availability:** The bot software ships with LLM Gateway. Hosted installs require platform approval and configuration. Check [Slack and Discord](https://llmgateway.io/bots) for availability. Self-hosting? Follow the [app setup guide](https://github.com/theopenco/llmgateway/blob/main/docs/channel-bots/README.md).

## Ask from a channel

[Connect a channel](https://llmgateway.io/bots), then create a one-time link code on LLM Gateway. Choose your platform. In Slack, run the copied command. In Discord, select `/llmgateway` and paste the copied text in **prompt**. The code expires in five minutes. Never paste the API key into chat.

| Command                                            | What it does                                                      |
| -------------------------------------------------- | ----------------------------------------------------------------- |
| `/llmgateway usage 7d by model`                    | Rank models by requests in your usage scope.                      |
| `/llmgateway credits`                              | Show organization credits to owners and admins.                   |
| `/llmgateway ask --model MODEL_ID Explain a retry` | Call the selected model with your project key.                    |
| `/llmgateway image A paper city at sunrise`        | Generate an image.                                                |
| `/llmgateway audio Welcome to the city`            | Create an audio clip.                                             |
| `/llmgateway video A train crosses a paper bridge` | Start a five-second video. Check progress with `status VIDEO_ID`. |

The bots call the [MCP server](https://llmgateway.io/mcp). MCP clients can now use `generate-audio`, `generate-video` and `get-video` directly. Generation uses the linked project’s billing and limits. Usage and balance checks don’t call a model.

## Send Airside warnings to the team

The installer can opt in for a provider their Airside company actively claims. The whole channel sees a warning when a mapping reaches at least 40% errors over four hours on at least 250 credit requests. Retried errors are excluded.

---

**[Read the command guide →](https://docs.llmgateway.io/features/channel-bots)** | **[Connect a channel →](https://llmgateway.io/bots)**
