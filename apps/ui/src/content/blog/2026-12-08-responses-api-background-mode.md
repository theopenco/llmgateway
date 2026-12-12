---
id: "blog-responses-api-background-mode"
slug: "responses-api-background-mode"
date: "2026-12-08"
title: "Responses API Background Mode on Any Model"
summary: "Responses API background mode lets a long request run without holding a connection open: you get an id back, poll for the result and cancel if you need to. LLM Gateway now supports it on every chat model, together with the Conversations API. Here is how it works, what is stored and what is billed."
categories: ["Guides"]
faqs:
  - question: "What is Responses API background mode?"
    answer: "Background mode is a flag on OpenAI's Responses API. With background set to true, the request returns at once with a queued response, the model call runs on the server, and you read the result later with GET /v1/responses/{id}. It suits long reasoning or agent requests that would otherwise hold an HTTP connection open for minutes."
  - question: "Does background mode work with models other than OpenAI's?"
    answer: "On LLM Gateway, yes. The gateway runs a background response through the same routing as any other request, so it works with every chat model in the catalogue, including Claude and Gemini, and with automatic provider fallback."
  - question: "Am I billed for a cancelled background response?"
    answer: "A model call that already started is still billed, as a cancelled request, or in full if it finished before the cancel arrived. Cancelling a response that already finished returns it unchanged."
  - question: "How long are background responses and conversations stored?"
    answer: "Stored responses are kept for 30 days. Conversations are kept for 30 days after their last use. Both are independent of your organization's data retention level and are not billed as storage. Send store false to opt out, which also rules out background mode and conversations. Organizations with a zero data retention policy must send store false, so neither feature is available to them."
image:
  src: "/blog/responses-api-background-mode.png"
  alt: "Responses API background mode concept: a glowing hourglass with a looping arrow on a circuit board chip, surrounded by chat bubbles, a clock, a queue of cards and a stop button"
  width: 1536
  height: 1024
---

Some requests take minutes. A reasoning model working through a migration plan, or an agent turn with many tool calls, can outlive the timeout of a serverless function, a load balancer or a mobile connection. When the connection drops, the work is lost, and the retry pays for it again.

OpenAI's answer is **Responses API background mode**: start the request, get an id, come back for the result. **LLM Gateway** now supports it on every chat model, with cancel, input items and the Conversations API. You can use it with the OpenAI SDK you already have.

## Start a request in Responses API background mode

Add `background: true` to a normal Responses request:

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

The reply comes back immediately. There is no output yet:

```json
{
  "id": "resp_SQOFSHUXc0TjEbEyDyv58VCC",
  "object": "response",
  "status": "queued",
  "background": true,
  "output": [],
  "usage": null
}
```

Behind that id, the gateway makes the same model call a foreground request would make. Routing, provider fallback, logging and billing do not change. Only the waiting moves from your connection to the gateway.

## Poll for the result

Read the response until its status settles:

| Status        | Meaning                                      |
| ------------- | -------------------------------------------- |
| `queued`      | Accepted, not started yet                    |
| `in_progress` | The model call is running                    |
| `completed`   | Finished, `output` and `usage` are filled in |
| `incomplete`  | Stopped early, for example at a token limit  |
| `failed`      | The call failed, `error` says why            |
| `cancelled`   | You cancelled it                             |

With the OpenAI SDK, point the client at LLM Gateway and poll:

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://api.llmgateway.io/v1",
  apiKey: process.env.LLM_GATEWAY_API_KEY,
});

let response = await client.responses.create({
  model: "claude-sonnet-5-5",
  input: "Write a migration plan for moving our jobs table to partitions.",
  background: true,
});

while (response.status === "queued" || response.status === "in_progress") {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  response = await client.responses.retrieve(response.id);
}

console.log(response.output_text);
```

The id is all a client needs. A worker can start the response, store the id on a job row, and a different process can read the result later.

## Cancel a run

`POST /v1/responses/{id}/cancel`, or `client.responses.cancel(id)`, stops a response that is queued or in progress. The response ends as `cancelled`, and the gateway tries to stop the model call at the provider. Cancelling a response that already finished returns it unchanged, so a cancel that arrives late is safe. Read the `status` in the reply: when the run finishes at the same moment, the reply can still say `in_progress`. Keep polling until the status is final.

A call that already reached a provider is still billed: as a cancelled request, or in full if it finished first.

## Keep state with conversations

Background mode pairs with server-side state. Instead of resending the whole history on every turn, create a conversation and pass its id:

```ts
const conversation = await client.conversations.create({
  metadata: { topic: "onboarding" },
});

const first = await client.responses.create({
  model: "gpt-5.2",
  input: "My name is Ada.",
  conversation: conversation.id,
});

const second = await client.responses.create({
  model: "gemini-3.5-flash-lite",
  input: "What is my name?",
  conversation: conversation.id,
});
```

The gateway prepends the conversation's items to each request and appends the new input and output once the response completes. That holds for streamed, non-streamed and background responses. Because the state lives on the gateway and not at a provider, the second turn can use a different model than the first.

You can also list a conversation's items, add or delete single items, and list the input items of any stored response with `GET /v1/responses/{id}/input_items`.

`previous_response_id` chaining still works. Use one or the other: a request with both is rejected.

## What is stored and what is billed

- **Retention.** Stored responses are kept for 30 days, conversations for 30 days after their last use. This is independent of your organization's data retention level and is not billed as storage.
- **Opting out.** `store: false` keeps a response out of storage. Background mode and conversations need storage, so they are rejected with it. Organizations with a zero data retention policy must send `store: false` and cannot use either.
- **Deleting early.** `DELETE /v1/responses/{id}` removes a stored response so it can no longer be read or chained from, and deleting one that is still running tries to cancel it. A turn that is finishing at that moment can still complete and be appended to its conversation. Its input and output items stay in storage until they expire, because later turns of a conversation reuse them.
- **Billing.** A background response costs what the same foreground request costs. The conversation routes themselves generate no usage.
- **Limits.** Background responses cannot be streamed. A conversation holds up to 1,000 items. These routes need a regular API key and are scoped to its project.

One operational note: a background response interrupted by a gateway restart ends as `failed`. Send the request again to create a new one.

## Run long requests in the background

- **[Try LLM Gateway free](https://llmgateway.io/signup)**
- **[Data retention and stored responses docs](https://docs.llmgateway.io/features/data-retention)**
- Related: [LLM web search API: add search to any model](/blog/llm-web-search-api)
