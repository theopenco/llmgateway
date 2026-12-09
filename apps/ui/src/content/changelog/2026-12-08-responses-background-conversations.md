---
id: "135"
slug: "responses-background-conversations"
date: "2026-12-08"
title: "Responses API: Background Mode and Conversations"
summary: "POST /v1/responses now accepts background: true, so a long request returns at once and you poll for the result or cancel it. Stored responses can list their input items and be deleted, and the Conversations API keeps multi-turn state on the gateway for every chat model."
tags: ["llmgateway"]
image:
  src: "/changelog/responses-background-conversations.png"
  alt: "A glowing hourglass inside a looping arrow on a circuit board chip, surrounded by stacked chat bubbles, a clock, a list card and a stop button on small pedestals"
  width: 1536
  height: 1024
---

Clients built on OpenAI's Responses API expect more than create and read. They start long jobs in the background and poll for them, list what a response was generated from, and keep a conversation on the server instead of resending history. Those calls used to fail or be silently ignored on LLM Gateway. The Responses API now supports **background mode**, **input items**, **delete** and the **Conversations API**, on every chat model in the catalogue.

## Background Mode

Send `background: true` and the request returns immediately with a `queued` response:

```bash
curl https://api.llmgateway.io/v1/responses \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-5-5",
    "input": "Write a migration plan for moving our jobs table to partitions.",
    "background": true
  }'
```

Poll `GET /v1/responses/{id}` until `status` moves from `queued` or `in_progress` to `completed`, `incomplete`, `failed` or `cancelled`. To stop a run, call `POST /v1/responses/{id}/cancel`: the response ends as `cancelled` and the gateway tries to stop the model call. Cancelling a response that already finished returns it unchanged. If the run finishes at the same moment, the reply can still say `in_progress`, so check its `status` and keep polling until it is final.

- Background responses are always stored, so `store: false` and `stream: true` are rejected with `400`.
- A model call that already started is still billed, as a cancelled request or in full if it finished first.
- Routing, logging and billing are the same as for a foreground request.

## Input Items, Delete and Full Reads

| Route                                | What it does                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------------ |
| `GET /v1/responses/{id}`             | Now returns the fields the response was created with, such as `tools` and `metadata` |
| `GET /v1/responses/{id}/input_items` | Lists the input items, with `after`, `limit` (1 to 100), `order` and `include`       |
| `DELETE /v1/responses/{id}`          | Deletes a stored response so it can no longer be read or chained from                |
| `POST /v1/responses/{id}/cancel`     | Cancels a background response that is queued or in progress                          |

## Conversations

Create a conversation once, then pass its id on each turn. The gateway prepends the conversation's items to the input and appends the new input and output when the response completes, whether it was streamed, non-streamed or run in the background.

```bash
curl https://api.llmgateway.io/v1/conversations \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "metadata": { "topic": "onboarding" } }'

curl https://api.llmgateway.io/v1/responses \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-5.2",
    "input": "What did we decide about pricing?",
    "conversation": "conv_..."
  }'
```

`/v1/conversations/{id}` and `/v1/conversations/{id}/items` follow OpenAI's shapes: retrieve, update metadata, delete, and list, add, retrieve or delete items. A conversation holds up to 1,000 items. `conversation` cannot be combined with `previous_response_id`, and because the turn must be stored it is rejected with `store: false`.

## Storage

Stored responses are kept for 30 days, and conversations for 30 days after their last use, independent of your organization's data retention level. Neither is billed as storage, and the conversation routes generate no usage. All of these routes need a regular API key and are scoped to its project. Deleting a response does not erase its input and output items early: they stay until they expire, because later turns reuse them. Organizations with a zero data retention policy must send `store: false`, so background mode and conversations are not available to them.

---

**[Data retention docs →](https://docs.llmgateway.io/features/data-retention)** | **[Get an API key →](https://llmgateway.io/signup)**
