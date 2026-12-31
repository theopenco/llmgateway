---
id: "157"
slug: "airside-api"
date: "2026-12-31"
title: "Airside From Your Own Code"
summary: "Airside now has an API and an MCP server. List and change models, file prices and landing fees, run preflight tests, and read traffic, incidents and payouts from your own systems or an AI agent. New prices still wait for our approval by default."
tags: ["airside"]
image:
  src: "/changelog/airside-api.png"
  alt: "Airside card with the headline Airside From Your Own Code beside a paper plane"
  width: 1200
  height: 630
---

A provider's prices usually live in its own systems. Filing a new one on LLM Gateway still meant opening [Airside](https://airside.llmgateway.io) and typing it in again. The **Airside API** takes the change from your own code, and the **Airside MCP server** gives an AI agent the same access.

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

A price or landing fee filed through the API waits for our approval, and your live price stays in effect until then. The answer says so with `"status": "pending"` and `"statusReason": "review_required"`. We can agree with a provider that these changes apply at once.

Pausing, resuming and delisting a model apply at once, as they do in the console.

## Connect an agent

The MCP server runs at `https://internal.llmgateway.io/v1/airside/mcp` and uses the same keys. It has 18 tools. An agent with a read key sees only the 10 that read.

Before an agent files a price or takes a model out of service, the server answers with a preview and changes nothing. The agent has to send the same request again with the confirmation from that preview, within five minutes. If the price, fee, status or approval setting changes in between, nothing is filed and the agent needs a new preview.

## Also new in the console

- **Approval history:** **Filings** shows who filed what, with which API key, the old and new values we have on record, and our decision. You can download it as CSV.
- **Billing details:** owners enter on the **Payouts** page where we pay them. The API and the MCP server cannot read or change this.

---

**[Read the Airside API docs →](https://docs.llmgateway.io/features/airside-api)** | **[Connect an agent →](https://docs.llmgateway.io/features/airside-mcp)**
