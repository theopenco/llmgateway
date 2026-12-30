---
id: "145"
slug: "mid-conversation-tools"
date: "2026-12-28"
title: "Add Tools Mid-Conversation"
summary: "Load a tool when an agent needs it. Compatible providers can keep the earlier prompt intact, including Gemini on Google AI Studio with an experimental opt-in."
tags: ["llmgateway"]
image:
  src: "/changelog/mid-conversation-tools.png"
  alt: "A purple puzzle piece fits into a mint glass speech bubble"
  width: 1536
  height: 1024
  useAsSocialCard: true
---

Loading a skill halfway through a chat used to mean changing the tool list at the start of the prompt. That change can cost you a cache hit. **Mid-conversation tools** let you put the definition next to the turn that introduced it.

## Add the tool after the loader returns

On `/v1/responses`, append this item to `input` after the loader’s result:

```json
{
  "type": "additional_tools",
  "role": "developer",
  "tools": [
    {
      "type": "function",
      "name": "list_branches",
      "description": "List branches in the current repository.",
      "parameters": { "type": "object", "properties": {} }
    }
  ]
}
```

On `/v1/chat/completions`, keep the definitions in `tools` and add `"loads_tools": ["list_branches"]` to the tool result message.

Where possible, the gateway selects a provider that accepts the definition in place. If none can, it moves the tools up front, which changes the cached prefix.

## Try Gemini Interactions

Send `x-google-interactions: true` on every turn to try the experimental Interactions API on supported Google AI Studio models. The opt-in is open to everyone. With no header, Gemini still uses `generateContent`.

---

**[Mid-conversation tools →](https://docs.llmgateway.io/features/mid-conversation-tools)** | **[Test the cache behavior →](https://llmgateway.io/blog/mid-conversation-tool-calling)**
