---
id: claude-code
slug: claude-code
title: Claude Code Integration
seoTitle: Use Claude Code with Other Models via LLM Gateway
description: Point Claude Code at LLM Gateway with two environment variables, run it on a compatible tool-capable model, and verify a real file edit and test run.
date: 2026-09-07
---

Claude Code can use LLM Gateway's Anthropic-compatible endpoint while the gateway routes requests to your selected model. This walkthrough was verified with Claude Code 2.1.263.

## Video walkthrough

<div className="relative aspect-video">
  <iframe
    className="absolute inset-0 h-full w-full rounded-lg border-0"
    src="https://www.youtube-nocookie.com/embed/arip9L7LAPY"
    title="Claude Code setup and coding demo with LLM Gateway"
    loading="lazy"
    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
    referrerPolicy="strict-origin-when-cross-origin"
    allowFullScreen
  ></iframe>
</div>

## Install

Install Claude Code using the&nbsp;[official instructions](https://code.claude.com/docs/en/setup), then check `claude --version`.

## Configure the connection

Create a key in your&nbsp;[dashboard](https://llmgateway.io/dashboard), then set these variables in the terminal where you launch Claude Code:

```bash
export ANTHROPIC_BASE_URL=https://api.llmgateway.io
export ANTHROPIC_AUTH_TOKEN="your_api_key"
export ANTHROPIC_MODEL=deepseek-v4-flash
claude
```

Use the base URL exactly as shown. Claude Code adds `/v1/messages` itself. If an existing `ANTHROPIC_API_KEY` causes an authentication conflict, unset it in this shell before starting.

The example model supports the tool calls needed to read, edit, and test code. Find other compatible choices in the&nbsp;[live model catalogue](https://llmgateway.io/models?features=tools).

## Choose a model

Set `ANTHROPIC_MODEL` before launch, or override it for one session:

```bash
claude --model deepseek-v4-flash
```

An explicit `--model` value works for every compatible model, also when it's absent from the picker.

To add a custom picker option, current Claude Code also supports:

```bash
export ANTHROPIC_CUSTOM_MODEL_OPTION=deepseek-v4-flash
export ANTHROPIC_CUSTOM_MODEL_OPTION_NAME="DeepSeek V4 Flash"
```

## Turn on gateway model discovery

Set `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1` to add the gateway's Claude models to the `/model` picker. It's off by default and needs Claude Code 2.1.129 or later:

```bash
export ANTHROPIC_BASE_URL=https://api.llmgateway.io
export ANTHROPIC_AUTH_TOKEN="your_api_key"
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
claude
```

At startup, Claude Code then requests `/v1/models?limit=1000` from the base URL. According to&nbsp;[Anthropic's gateway documentation](https://code.claude.com/docs/en/llm-gateway-protocol):

- It keeps a model only if its ID contains `claude` or `anthropic`. Versions 2.1.129 to 2.1.222 need the ID to start with one of them, so an ID like `aws-bedrock/claude-sonnet-5` stays hidden there. Other models, such as `deepseek-v4-flash`, never appear this way. Use `--model` or `ANTHROPIC_CUSTOM_MODEL_OPTION` for those.
- It waits 3 seconds. Change that with `CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS` in version 2.1.269 or later.
- It saves the list in `~/.claude/cache/gateway-models.json` and refreshes it on each start. If the request fails, you see the last saved list or only the built-in models, without an error.

If a Claude model is missing, check these in order:

1. `claude --version` is recent enough.
2. The key is in `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY` or an `apiKeyHelper`. A credential set only through `ANTHROPIC_CUSTOM_HEADERS` skips discovery.
3. No `CLAUDE_CODE_USE_*` provider variable is set, because discovery doesn't run with one.
4. `curl -s "https://api.llmgateway.io/v1/models?limit=1000" -H "Authorization: Bearer $ANTHROPIC_AUTH_TOKEN"` returns the model. If Claude Code uses another credential, put that key in the command instead. The list follows your key, so project access and organization rules apply.
5. An administrator hasn't limited the picker with the `availableModels` setting or hidden discovered models with `replaceBuiltInOptions`.
6. It isn't hidden behind an alias. A model that `sonnet` or another alias already points to shows only as that alias.

`claude --debug` writes lines that start with `[gatewayDiscovery]` and say what happened.

## Verify the connection

Open a small project and ask the agent to read a file, make a change, and run its tests. Our recorded example fixes a TypeScript slugifier and passes all three tests with `deepseek-v4-flash` through LLM Gateway.

`Hello, LLM Gateway!` becomes `hello-llm-gateway`; repeated separators collapse into one hyphen; empty and punctuation-only inputs stay empty. The demo uses Node.js 24 to run `node --test slugify.test.ts` directly.

Review the diff and test output, then check the request in your&nbsp;[LLM Gateway dashboard](https://llmgateway.io/dashboard). Choose other compatible models from the&nbsp;[live catalogue](https://llmgateway.io/models?features=tools).

![Claude Code completing the coding task through LLM Gateway](/images/guides/claude-code/verified-session.png)

## Troubleshooting

- **Requests use the wrong endpoint:** check `ANTHROPIC_BASE_URL` in the shell that starts Claude Code and restart the agent after changing it.
- **Authentication fails:** verify the gateway key and resolve conflicting Anthropic authentication variables.
- **A model is missing from the picker:** launch with an explicit `--model` ID from the catalogue.
- **An optional tool is unsupported:** use a model with the required capability, or disable the tool for that session.

A&nbsp;[DevPass](https://devpass.llmgateway.io) plan key can also be used. Use canonical model IDs for plan routing.
