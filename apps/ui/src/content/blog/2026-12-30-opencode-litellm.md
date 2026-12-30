---
id: "blog-opencode-litellm"
slug: "opencode-litellm"
date: "2026-12-30"
title: "How to Connect OpenCode to LiteLLM"
summary: "Connect OpenCode 1 or 2 to a LiteLLM proxy with a tested config. Includes the misleading error for a wrong key and how to fix missing models."
categories: ["Guides", "Integrations"]
faqs:
  - question: "Does OpenCode support LiteLLM out of the box?"
    answer: "OpenCode 2 does. It has a litellm provider that reads the proxy's model list, so you only set the base URL and a key. OpenCode 1 needs a custom provider with the @ai-sdk/openai-compatible package and a list of models."
  - question: "Do I need /v1 at the end of the LiteLLM base URL?"
    answer: "Not for LiteLLM. OpenCode documents that its LiteLLM provider works with or without it, and in our test a custom OpenAI-compatible provider worked both ways too, because LiteLLM answers on both paths. Other gateways may only answer on /v1."
  - question: "Why does OpenCode say 'Model unavailable' for a LiteLLM model?"
    answer: "Either the name doesn't match a model_name in your LiteLLM config, or the key was refused. OpenCode 2.7.0 shows the same message for both, so check the proxy log for a 401 first."
  - question: "Where does OpenCode store the LiteLLM key?"
    answer: "Nowhere, if you reference an environment variable with {env:LITELLM_API_KEY}. If you enter the key through /connect, OpenCode saves it with your other credentials; opencode auth list shows them and opencode auth logout removes one."
image:
  src: "/blog/opencode-litellm.png"
  alt: "How to connect OpenCode to LiteLLM, a guide by LLM Gateway"
  width: 1200
  height: 630
---

You already run a LiteLLM proxy and want your coding agent to go through it. Most guides show the config for OpenCode 1, and OpenCode 2 replaced that format. The error you get when something is off also points at the wrong cause.

We ran both versions against a local proxy on December 30, 2026: OpenCode 2.7.0 and 1.18.29 with LiteLLM 1.116.0. The OpenCode configs below are the ones that connected. Our proxy returned a fixed test reply instead of calling OpenAI, so this checks the connection, not the answers of a model.

## Start a LiteLLM proxy

Skip this if yours is already running. Save a minimal config as `litellm_config.yaml`:

```yaml
model_list:
  - model_name: gpt-6.2-sol
    litellm_params:
      model: openai/gpt-6.2-sol
      api_key: os.environ/OPENAI_API_KEY
      additional_drop_params: ["reasoningSummary"]

general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
```

Then install and start it:

```bash
uv tool install 'litellm[proxy]'
export LITELLM_MASTER_KEY="sk-choose-a-long-random-value"
litellm --config litellm_config.yaml --host 127.0.0.1 --port 4000
```

OpenCode sends a `reasoningSummary` field that the Chat Completions API rejects, so [LiteLLM recommends](https://docs.litellm.ai/docs/tutorials/opencode_integration) dropping it on every reasoning model.

`model_name` is the name OpenCode will use. Check that the proxy lists it before you touch the agent:

```bash
curl -s http://127.0.0.1:4000/v1/models \
  -H "Authorization: Bearer $LITELLM_MASTER_KEY"
```

For a team, give each person a [virtual key](https://docs.litellm.ai/docs/proxy/virtual_keys) instead of the master key. Virtual keys need a Postgres database behind the proxy.

## Connect OpenCode 2 to LiteLLM

OpenCode 2 has a built-in `litellm` provider. Put this in `opencode.jsonc` in your project, or in `~/.config/opencode/` for every project:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "litellm": {
      "settings": {
        "baseURL": "http://127.0.0.1:4000",
        "apiKey": "{env:LITELLM_API_KEY}"
      }
    }
  }
}
```

Export the key and send one prompt:

```bash
export LITELLM_API_KEY="$LITELLM_MASTER_KEY"
opencode run -m litellm/gpt-6.2-sol "Reply with the word pong."
```

There is no model list to maintain. OpenCode reads the proxy's `/v1/model/info` and takes each model's context limit, output limit and tool support from there. It refreshes the list every 10 minutes, so a model you add to the proxy shows up by itself.

If you'd rather not edit a file, run `/connect` inside OpenCode, choose LiteLLM and enter a key. Browser sign-in is there too, for proxies on [LiteLLM 1.99.0 or later](https://opencode.ai/docs/providers).

## Connect OpenCode 1 to LiteLLM

OpenCode 1 has no LiteLLM provider, so you describe one. The keys have different names (`provider`, `options`), and you list each model yourself:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "litellm": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "LiteLLM",
      "options": {
        "baseURL": "http://127.0.0.1:4000/v1",
        "apiKey": "{env:LITELLM_API_KEY}"
      },
      "models": {
        "gpt-6.2-sol": {
          "name": "GPT-6.2 Sol",
          "limit": { "context": 922000, "output": 128000 }
        }
      }
    }
  }
}
```

Set `limit` for every model. OpenCode uses it to decide when to compact a long session, and it can't guess the number for a name it has never seen.

`opencode --version` tells you which format you need. OpenCode 2 still reads the old one, so an existing file keeps working after an upgrade. Don't mix both styles inside one provider.

## Fix the errors people run into

| What you see                            | What it means                                                           | Fix                                                                                    |
| --------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `Model unavailable: litellm/…`          | Wrong model name **or** a refused key                                   | Look for a `401` on `/v1/model/info` in the proxy log. If there is none, fix the name. |
| `Not Found: {"detail":"Not Found"}`     | The base URL has an extra path, such as `/api`                          | Use the proxy's root, with or without `/v1`                                            |
| `Invalid model name passed in model=…`  | The proxy doesn't know that name                                        | Copy the `model_name` exactly, including case                                          |
| `403` with `key_model_access_denied`    | The virtual key isn't allowed to use that model                         | Add the model to the key                                                               |
| `No connected db.`                      | You used a virtual key on a proxy without a database                    | Add Postgres, or use the master key                                                    |
| `Unknown parameter: 'reasoningSummary'` | LiteLLM forwards a field the upstream provider rejects                  | Set `additional_drop_params: ["reasoningSummary"]` on that model                       |
| Tools never run in OpenCode 2           | Neither LiteLLM nor models.dev describes the model as able to use tools | Add `"capabilities": { "tools": true }` to the model in your config                    |

The first row is the misleading one. We set a wrong key on purpose, and OpenCode 2.7.0 answered `Model unavailable: litellm/gpt-6.2-sol`. It never mentioned the key. The proxy log had the real answer: `401 Unauthorized`.

The last five rows come from the [LiteLLM error reference](https://docs.litellm.ai/docs/proxy/error_reference), its source code and OpenCode tutorial, and the [OpenCode docs](https://opencode.ai/docs/providers). We didn't reproduce those.

## Do you need a proxy to maintain?

LiteLLM makes sense when the gateway has to run inside your own network, or when you already depend on its budgets and keys. What comes with it is a service to patch, a database once you hand out virtual keys, and a model list to look after. [Wildcard names](https://docs.litellm.ai/docs/wildcard_routing) keep that list short.

If you only wanted one key for many models in OpenCode, a hosted gateway removes that work. **LLM Gateway** is a built-in provider in OpenCode as well: run `/connect`, search for LLM Gateway and paste a key. The [OpenCode guide](/guides/opencode) covers the rest. It's [open source](/open-source), so you can self-host it later without changing the agent's setup much.

[LLM Gateway vs LiteLLM](/blog/llm-gateway-vs-litellm) goes through the differences, including the cases where LiteLLM is the better pick.

---

- **[Set up OpenCode with LLM Gateway](/guides/opencode)**
- **[Compare LiteLLM alternatives](/blog/litellm-alternatives)**
- **[Try LLM Gateway free](https://llmgateway.io/signup)**
