---
id: grok-build
slug: grok-build
title: Grok Build Integration
seoTitle: "Use Grok Build with LLM Gateway: OpenAI Base URL Setup"
date: 2026-09-23
description: Connect Grok Build (formerly Cursor) to LLM Gateway for chat. Set the OpenAI base URL, add your key, and verify a request. Tab completion stays separate.
---

[Cursor is now Grok Build](https://grok.com/news/cursor-is-now-grok-build). These steps connect the **desktop app** to LLM Gateway for supported chat requests. They don't configure the separate Grok Build TUI.

## Video walkthrough

<div className="relative aspect-video">
	<iframe
		className="absolute inset-0 h-full w-full rounded-lg border-0"
		src="https://www.youtube-nocookie.com/embed/hpMetK4YNIU"
		title="Grok Build desktop setup: DevPass and pay as you go"
		loading="lazy"
		allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
		referrerPolicy="strict-origin-when-cross-origin"
		allowFullScreen
	></iframe>
</div>

## Sign in and open model settings

[Download Grok Build](https://grok.com/product/download#build), sign in, and open **Grok Build Settings → Models → API Keys**. On macOS, look under **Grok Build → Preferences**. If you're still on an older release, the menu may say **Cursor Settings**.

On [The X Subscription](https://docs.grok.com/build/agents-window/models-and-pricing), bringing your own key requires Premium or higher. Free and Plus don't include it. If you kept a legacy Cursor plan, check its [API key rules](https://docs.grok.com/build/agents-window/help/models-and-usage/api-keys). A gateway key doesn't unlock this setting.

## Add the gateway connection

1. Enable **Override OpenAI Base URL** and enter `https://api.llmgateway.io/v1`. Don't append `/chat/completions`.
2. Paste the key for your billing method into **OpenAI API Key**, enable it, and save.
3. Choose a compatible chat model. If you add a custom model, copy the exact ID.

| Billing       | Key and model                                                                                                                                                                                                                     |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pay as you go | Create a [project key](https://docs.llmgateway.io/learn/api-keys) for the editor. Choose a supported ID from the [model catalogue](https://llmgateway.io/models).                                                                 |
| DevPass       | Use the single key from your [DevPass dashboard](https://devpass.llmgateway.io/dashboard). Pick an included [coding model](https://devpass.llmgateway.io/coding-models) by its canonical ID, without an upstream provider prefix. |

**DevPass key masked?** Reuse the full key you saved when you set up DevPass. If you no longer have it, rotate the key once in the DevPass dashboard, save the new secret, and update every tool using the old key. Rotation invalidates the previous key.

## Verify the request

Start a new chat, select the model explicitly instead of **Auto**, and send a short prompt such as “Reply with the word ready.” A reply alone doesn't prove the route. Match the timestamp and model to a request in the right dashboard:

- **Pay as you go:** Open **Activity** for the project that issued your key in the [LLM Gateway dashboard](https://llmgateway.io/dashboard).
- **DevPass:** Open **Coding Agents → Grok Build** in the [DevPass dashboard](https://devpass.llmgateway.io/dashboard/agents/grok-build) and check **Requests**.

## Scope and billing

- **Chat:** Your gateway key pays for the requests it handles. Grok Build's OpenAI key support is limited to standard, non-reasoning chat models. A model in the catalogue may not work in every mode.
- **Tab completion:** Grok Build still uses its built-in models. The override doesn't replace every editor or agent feature.
- **Data handling:** Grok Build sends your key through its servers for prompt assembly. Its zero data retention policy doesn't apply to custom keys.
- **Teams and Enterprise:** The [Grok Build Token Rate](https://docs.grok.com/x-subscription/cursor-token-rate) can still apply to eligible third-party tokens, even with your own key.

## Troubleshooting

**No request listed?** Check that the override and key are enabled, the URL ends in `/v1`, and you're using the dashboard for that key.

**Authentication failed?** Confirm the key is active and that you pasted it without a `Bearer` prefix.

**Model or tool rejected?** Check the ID and plan eligibility, then test a plain chat before trying an agent task. See [Grok Build's API key documentation](https://docs.grok.com/build/agents-window/help/models-and-usage/api-keys) for supported features.
