---
id: "157"
slug: "airside-api"
date: "2026-12-31"
title: "Airside From Your Own Code"
summary: "Airside now has an API and an MCP server. List and change models, file prices and landing fees, run preflight tests, and read traffic, incidents and payouts from your own systems or an AI agent. Price updates wait for review by default."
tags: ["airside"]
image:
  src: "/changelog/airside-api.png"
  alt: "Airside card with the headline Airside From Your Own Code beside a paper plane"
  width: 1200
  height: 630
  useAsSocialCard: true
---

A provider's prices usually live in its own systems. Filing a new one on LLM Gateway still meant opening [Airside](https://airside.llmgateway.io) and typing it in again. The **Airside API** takes the change from your own code, and the **Airside MCP server** lets an agent prepare it with the same key.

## What you can do

| Task                                                            | Key access     |
| --------------------------------------------------------------- | -------------- |
| Read models, prices, filings and the approval history           | Read           |
| Read traffic, incidents and payout statements                   | Read           |
| Run a preflight test, submit a model, change its details        | Read and write |
| File prices, landing fees and traffic discounts                 | Read and write |
| Pause, resume or delist a model, or ask to have it listed again | Read and write |

An owner of your company creates the key in Airside under **API keys**. Check it with one request:

```bash
curl "https://internal.llmgateway.io/v1/airside/key" \
  -H "Authorization: Bearer $AIRSIDE_API_KEY"
```

## What still needs approval

We review launch prices for new models. For each provider, we decide whether to review price, landing fee and discount updates or approve them automatically. API and MCP updates wait for review unless we also enable automatic approval for API filings.

If the API returns `"status": "pending"` and `"statusReason": "review_required"`, the current price stays in effect during review.

Pausing, resuming and delisting a model apply at once, as they do in the console.

## Connect an agent

The MCP server runs at `https://internal.llmgateway.io/v1/airside/mcp` and uses the same keys. A read key gives an agent 10 read tools. A read and write key adds 8 more.

The server previews price and fee updates, pauses and delistings. The agent must repeat the request with the preview’s confirmation within five minutes. Airside checks the relevant values again before filing. If a price, fee, status or approval setting in that preview has changed, the agent needs a new preview.

## Also new in the console

- **Approval history:** see who filed a change, which key they used and the decision under **Filings**, or download the history as CSV.
- **Billing details:** company owners manage bank details under **Payouts**. Neither the API nor MCP can read or change them.

---

**[Read the Airside API docs →](https://docs.llmgateway.io/features/airside-api)** | **[Connect an agent →](https://docs.llmgateway.io/features/airside-mcp)**
