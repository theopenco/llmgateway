---
id: "blog-mid-conversation-tool-calling"
slug: "mid-conversation-tool-calling"
date: "2026-12-28"
title: "Mid-Conversation Tool Calling and Prompt Caching"
summary: "Use mid-conversation tool calling to load an agent skill without rewriting the earlier prompt. Compare cached input on the turn that adds a tool."
categories: ["Engineering", "Guides"]
faqs:
  - question: "What is mid-conversation tool calling?"
    answer: "An agent introduces a tool definition at the point it becomes available. On supported routes, earlier turns keep the same prompt prefix."
  - question: "Does adding a tool guarantee a cache hit?"
    answer: "No. Support depends on the route, the provider’s minimum cacheable length and whether the earlier prefix is still cached."
  - question: "Should I resend additional_tools after compaction?"
    answer: "Yes. After /v1/responses/compact, send the definitions again. With `previous_response_id` the gateway replays the earlier item for you."
image:
  src: "/blog/mid-conversation-tool-calling.png"
  alt: "A gripper adds a violet tool to the end of a chain of glass links"
  width: 1536
  height: 1024
  useAsSocialCard: true
---

A coding agent spends ten turns reading a bug report. On turn eleven it needs to check the release branches. If you add a repository tool to the start of the prompt now, the provider may have to process the entire conversation again.

Mid-conversation tool calling lets **LLM Gateway** put the new definition after the turn that loaded it. On a compatible route the first ten turns can stay in the prompt cache.

## Try mid-conversation tool calling with one skill

Keep a small loader in the initial tool list. This gives the agent a way to ask for more capabilities. It also avoids the full cache miss that Claude incurs when a conversation goes from zero tools to one.

Here’s a replay of a turn on the Responses API. The application has already handled `load_skill` and decided this user can list branches. The new tool goes immediately after the loader’s output.

```bash
curl -fsS https://api.llmgateway.io/v1/responses \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "anthropic/claude-opus-4-8",
    "tools": [{
      "type": "function", "name": "load_skill",
      "parameters": {
        "type": "object",
        "properties": {"name": {"type": "string"}},
        "required": ["name"]
      }
    }],
    "input": [
      {"role": "user", "content": "Load the repo skill and list the release branches."},
      {"type": "function_call", "call_id": "call_repo", "name": "load_skill", "arguments": "{\"name\":\"repo\"}"},
      {"type": "function_call_output", "call_id": "call_repo", "output": "Repository skill loaded."},
      {
        "type": "additional_tools", "role": "developer",
        "tools": [{
          "type": "function", "name": "list_branches",
          "description": "List branches in the current repository.",
          "parameters": {"type": "object", "properties": {}}
        }]
      }
    ]
  }' | jq '{calls: [.output[] | select(.type == "function_call") | .name], cached: .usage.input_tokens_details.cached_tokens}'
```

Look for a call to `list_branches`. Your application still has to authorize and execute it. The definition tells the model what it can ask for. It doesn’t grant repository access.

## Keep the definition in the same place

When you replay history, leave the item where it first appeared. If you use `previous_response_id`, the gateway replays it for you. After compaction, send the tools again. A stored `conversation` works differently: supply them on every request and expect them up front.

Chat Completions uses a different shape. Declare both functions in the top-level `tools` array and mark the loader’s result like this:

```json
{
  "role": "tool",
  "tool_call_id": "call_repo",
  "content": "Repository skill loaded.",
  "loads_tools": ["list_branches"]
}
```

If you force the new tool by name with `tool_choice`, it moves up front. The same happens on a route that can’t accept an in-place addition.

## Measure the turn that changes

The short example tests the request shape. It’s too small to demonstrate meaningful cache reuse. For that, use a longer fixture with several thousand tokens of stable context.

1. Start two independent conversations with the same task. Give each a distinct, stable prefix so one run can’t warm the other’s cache.
2. On a supported Google AI Studio model, send `x-google-interactions: true` from the first request of one conversation. Leave it off the other. Keep the model, provider, tool choice and timing the same.
3. Add the tool at the same point. Compare `usage.input_tokens_details.cached_tokens` on that turn, then repeat with fresh prefixes. Check the tool call as well as the cache count.

The experimental header opts into Gemini Interactions. Without it the gateway uses `generateContent` and puts definitions up front. Google’s caching is best effort. If both runs miss, check the provider, prefix length and time between turns before changing the agent.

---

- **[Try LLM Gateway free](/signup)**
- **[See the routing and Gemini restrictions](https://docs.llmgateway.io/features/mid-conversation-tools)**
- **[Read how prompt caching works](/blog/prompt-caching-explained)**
