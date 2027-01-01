---
id: opencode
slug: opencode
title: OpenCode Integration
seoTitle: "Connect OpenCode to LLM Gateway"
description: Use OpenCode's built-in LLM Gateway provider, choose a model, and verify your connection with a coding task.
date: 2026-09-07
---

[OpenCode](https://opencode.ai) is an open-source coding agent for your terminal, desktop, and editor. LLM Gateway is a built-in provider, with usage tracked in your gateway dashboard.

This walkthrough was verified with OpenCode 1.18.27, including a file edit and a successful test run. The login commands were checked again on December 30, 2026 with OpenCode 2.7.0.

## Video walkthrough

<div className="relative aspect-video">
  <iframe
    className="absolute inset-0 h-full w-full rounded-lg border-0"
    src="https://www.youtube-nocookie.com/embed/OZzcmjzkCNo"
    title="OpenCode setup and coding demo with LLM Gateway"
    loading="lazy"
    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
    referrerPolicy="strict-origin-when-cross-origin"
    allowFullScreen
  ></iframe>
</div>

## Install

Use the&nbsp;[OpenCode download page](https://opencode.ai/download) for your platform, or install the CLI:

```bash
pnpm add -g @opencode/cli
opencode --version
```

That installs OpenCode 2. If you need OpenCode 1, install this package instead. Both use the command `opencode`, so keep only one of them:

```bash
pnpm add -g opencode-ai
```

## Connect your API key

Start OpenCode in your project:

```bash
opencode
```

Run `/connect`, search for **LLM Gateway**, and enter a key from your&nbsp;[LLM Gateway dashboard](https://llmgateway.io/dashboard). OpenCode saves credentials for later sessions.

Open `/models` to choose a model. Browse the&nbsp;[live catalogue](https://llmgateway.io/models) for current capabilities and pricing.

### Log in to OpenCode from the command line

OpenCode has no account you need before you can use it. `opencode auth login` connects a model provider, and you can do that for as many providers as you like:

```bash
opencode auth login    # choose a provider, then enter its key
opencode auth list     # see which providers are connected
```

To remove a saved credential:

```bash
opencode auth logout
```

A key in an environment variable works without logging in. If OpenCode finds `LLMGATEWAY_API_KEY`, `opencode auth list` shows LLM Gateway as connected through the environment.

> **Using DevPass?** Select a canonical model ID without an upstream provider prefix. Provider-pinned routing is not available on coding plans.

## Configure with an environment variable

For scripts or a project-specific configuration, set your key:

```bash
export LLMGATEWAY_API_KEY="your_api_key"
```

If OpenCode 2 was already running, its background server doesn't know the key yet. Restart it from the same terminal with `opencode service restart`.

Add an `opencode.json` in the project root:

```json
{
  "provider": {
    "llmgateway": {
      "options": {
        "apiKey": "{env:LLMGATEWAY_API_KEY}"
      }
    }
  },
  "model": "llmgateway/deepseek-v4-flash"
}
```

`llmgateway` is OpenCode's provider ID. The rest of the `model` string is the gateway model ID. The example uses the model tested in this walkthrough; replace it with one from the live catalogue.

The provider already defines the gateway endpoint, so this configuration only supplies the key and model. For a custom endpoint override, use `provider.llmgateway.options.baseURL` with `https://api.llmgateway.io/v1`.

## Verify a coding task

Ask OpenCode to fix a specific file and run its tests:

```text
Fix slugify.ts so all tests pass. Read the files, make the smallest fix,
run node --test slugify.test.ts, and summarize. Do not edit the tests.
```

Review the diff, approve commands as needed, and check the test output. Then confirm the request's model, tokens, and cost in your&nbsp;[dashboard](https://llmgateway.io/dashboard).

You can also run a one-shot task:

```bash
opencode run --model llmgateway/deepseek-v4-flash "Explain this project"
```

## Switching models

Use `/models` in the terminal, or list the provider's available IDs:

```bash
opencode models
```

OpenCode 1 can filter the list with `opencode models llmgateway`.

Copy an exact ID from that output into the `model` field or the `--model` option. Canonical IDs let the gateway choose the upstream provider; provider-prefixed IDs select a specific deployment when your account supports pinned routing.

![OpenCode completing the coding task through LLM Gateway](/images/guides/opencode/verified-session.png)

## Troubleshooting

### Provider not found

Check `opencode --version`. OpenCode 1 filters the model list by provider with `opencode models llmgateway`; OpenCode 2 prints every model with `opencode models`. Two entries belong to LLM Gateway: `llmgateway` uses canonical model IDs and works with DevPass keys, and `llmgateway-providers` pins an upstream provider.

### Using LiteLLM instead

To point OpenCode at your own LiteLLM proxy, follow&nbsp;[how to connect OpenCode to LiteLLM](/blog/opencode-litellm). It has a tested config for both OpenCode versions.

### Authentication error

Check that the key is active and available in the shell that launches OpenCode. The environment reference uses OpenCode's `{env:VARIABLE_NAME}` syntax.

### Model missing

Refresh the model picker or restart OpenCode. Copy the exact ID from the model list and compare it with the&nbsp;[gateway catalogue](https://llmgateway.io/models).

See&nbsp;[OpenCode's provider documentation](https://opencode.ai/v1/docs/providers/#llm-gateway) for additional configuration options.
