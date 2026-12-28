---
id: "150"
slug: "realtime-sessions"
date: "2026-12-28"
title: "GPT-Live Voice Sessions"
summary: "Connect a server-side voice client to the Live WebSocket endpoint and track active and standby time separately."
tags: ["llmgateway"]
image:
  src: "/changelog/realtime-sessions.png"
  alt: "A violet microphone suspended between two mint sound waves"
  width: 1536
  height: 1024
  useAsSocialCard: true
---

A Live client expects a different opening message from a Realtime client. **GPT-Live sessions** now have their own WebSocket endpoint, so you can use the Live event protocol with a regular gateway key.

## Start a session from your server

```ts
import WebSocket from "ws";

const ws = new WebSocket(
  "wss://api.llmgateway.io/v1/live/sessions?model=gpt-live-1.2",
  { headers: { Authorization: `Bearer ${process.env.LLM_GATEWAY_API_KEY}` } },
);

ws.on("open", () => {
  ws.send(
    JSON.stringify({
      type: "session.start",
      session: {
        instructions: "Help the caller choose a train departure.",
        audio: {
          format: { type: "audio/pcm", rate: 24000 },
          output: { voice: "marin" },
        },
      },
    }),
  );
});
```

Wait for `session.started` before sending audio. Handle delegated tasks in your client. Existing Realtime clients should keep using `/v1/realtime`.

## Close the session explicitly

Active and standby seconds have separate rates. Watch `session.usage.updated` for cumulative usage, then send `session.close` and wait for `session.closed`. Dropping the connection doesn’t erase time since the last report.

---

**[Live session protocol →](https://docs.llmgateway.io/features/realtime#gpt-live-sessions)** | **[Check model rates →](https://llmgateway.io/models)**
