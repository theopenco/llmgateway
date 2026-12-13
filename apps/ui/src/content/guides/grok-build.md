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
		src="https://www.youtube-nocookie.com/embed/4cxp5bDWYG0"
		title="Grok Build desktop setup with LLM Gateway"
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
2. Paste a [gateway API key](https://docs.llmgateway.io/learn/api-keys) into **OpenAI API Key**, enable it, and save. Use a separate key for the editor so you can identify its requests.
3. Choose a compatible chat model. If you add a custom model, copy its exact ID from the [model catalogue](https://llmgateway.io/models).

Using [DevPass](https://devpass.llmgateway.io)? Choose a model included in the [coding catalogue](https://devpass.llmgateway.io/coding-models). Use its canonical ID without an upstream provider prefix. Coding plans don't support pinned providers.

## Verify the request

Start a new chat, select the model explicitly instead of **Auto**, and send a short prompt such as “Reply with the word ready.” In the [LLM Gateway dashboard](https://llmgateway.io/dashboard), open **Activity** for the project that issued your key. Match the timestamp and model to the message you just sent. A reply alone doesn't prove that the request went through the gateway.

## Scope and billing

- **Chat:** Your gateway key pays for the requests it handles. Grok Build's OpenAI key support is limited to standard, non-reasoning chat models. A model in the catalogue may not work in every mode.
- **Tab completion:** Grok Build still uses its built-in models. The override doesn't replace every editor or agent feature.
- **Data handling:** Grok Build sends your key through its servers for prompt assembly. Its zero data retention policy doesn't apply to custom keys.
- **Teams and Enterprise:** The [Grok Build Token Rate](https://docs.grok.com/x-subscription/cursor-token-rate) can still apply to eligible third-party tokens, even with your own key.

## Troubleshooting

**No request in Activity?** Check that the override and key are enabled, the URL ends in `/v1`, and you're looking at the project that owns the key.

**Authentication failed?** Confirm the key is active and that you pasted it without a `Bearer` prefix.

**Model or tool rejected?** Check the ID and plan eligibility, then test a plain chat before trying an agent task. See [Grok Build's API key documentation](https://docs.grok.com/build/agents-window/help/models-and-usage/api-keys) for supported features.
