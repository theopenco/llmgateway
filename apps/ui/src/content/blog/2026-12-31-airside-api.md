---
id: "blog-airside-api"
slug: "airside-api"
date: "2026-12-31"
title: "Manage Your LLM API Listing From Your Own Code"
summary: "Providers can now manage their LLM API listing on LLM Gateway without opening the console. File a price from your own system, check incidents on a schedule, or let an AI agent prepare a filing. Here is a first request, a price change and what still waits for our approval."
categories: ["Guides", "Engineering"]
faqs:
  - question: "Can I change my LLM API prices on LLM Gateway from my own system?"
    answer: "Yes. Use a read and write key to send the full schedule to the Airside API. The current price stays live during review. Updates apply immediately only if LLM Gateway has enabled automatic approval for both the provider and its API filings."
  - question: "Which Airside API key should I use?"
    answer: "Use a read key for reports, monitoring and a first agent. It can call every GET endpoint and change nothing. Use a read and write key only for a system that files prices or changes models."
  - question: "Can an AI agent change my prices without asking?"
    answer: "The Airside MCP server previews a price update before accepting it. It checks the agent’s confirmation, not your personal consent. Set your client to ask you before it confirms. Use a read key if you only want the agent to inspect prices."
image:
  src: "/blog/airside-api.png"
  alt: "LLM Gateway card with the headline Manage Your LLM API Listing From Your Own Code"
  width: 1200
  height: 630
  useAsSocialCard: true
---

You lower a price on your own platform. Then someone has to remember that the same model is listed elsewhere, sign in there and type the number again. If they forget, developers keep seeing the old price.

**LLM Gateway** lists models from many providers, and [Airside](https://airside.llmgateway.io) is the console where those providers run their listing. The Airside API lets you manage your LLM API listing from your own code. The Airside MCP server does the same for an AI agent.

## Three jobs you can take out of the console

- **Price changes.** The system that holds your prices can file the new one itself, in the same job that updates your own price page.
- **Watching incidents.** A scheduled job can read failed requests per model and post to the channel your team already watches.
- **Preparing a filing.** An agent can look up the listing, compare the prices and show you the exact change before anything is filed.

You can also run preflight tests, submit new models, pause or delist a model, and read traffic and payout statements.

## Make your first request

An owner of your company opens **API keys** in Airside, picks **Read** and copies the key. We show it once. Then ask the API who you are:

```bash
export AIRSIDE_API_KEY="llmgair_..."

curl "https://internal.llmgateway.io/v1/airside/key" \
  -H "Authorization: Bearer $AIRSIDE_API_KEY"
```

The answer names the key, its access and your company. All names and IDs in this post are samples.

```json
{
  "key": {
    "name": "Price sync",
    "access": "read",
    "expiresAt": "2027-12-31T09:00:00.000Z"
  },
  "company": { "name": "Acme" }
}
```

A key belongs to one company, so no request takes a company ID.

## File a price from your own system

List your models with `GET /models?status=active`. Set `LISTING_ID` to the listing’s `id`, not the public `modelId` developers send.

Before filing, create a **Read and write** key and replace the read key in `AIRSIDE_API_KEY`. Generate one `Idempotency-Key` for this change:

```bash
IDEMPOTENCY_KEY=$(uuidgen)
```

Send the complete price schedule. This example replaces all existing rates with just two token prices:

```bash
curl -X POST "https://internal.llmgateway.io/v1/airside/models/$LISTING_ID/price-filings" \
  -H "Authorization: Bearer $AIRSIDE_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $IDEMPOTENCY_KEY" \
  -d '{
    "inputPerMillion": "0.4",
    "outputPerMillion": "1.2",
    "note": "Lower serving cost"
  }'
```

These input and output prices are decimal strings in USD per million tokens. Here is a filing that needs review:

```json
{
  "filing": {
    "id": "Vb3kQ9xT2mLr7cHs5dWe",
    "type": "prices",
    "providerId": "acme",
    "listingId": "p8RnZ4yKq1TfW6uJc3Xs",
    "modelId": "example-chat",
    "status": "pending",
    "statusReason": "review_required",
    "filedBy": "carrier",
    "pricing": {
      "inputPerMillion": "0.4",
      "outputPerMillion": "1.2",
      "cachedInputPerMillion": null,
      "perRequest": null,
      "regions": []
    },
    "changes": null,
    "landingFee": null,
    "trafficDiscount": null,
    "note": "Lower serving cost",
    "reviewNote": null,
    "createdAt": "2026-12-31T09:15:00.000Z",
    "reviewedAt": null
  }
}
```

Three details matter when you automate this:

- **Send the whole schedule.** Once approved, it replaces the previous one. Include any cached input price, per-request charge and regional prices you want to keep.
- **Retry with the same values.** Keep the same API key, `Idempotency-Key`, method, path and exact request body. For 24 hours, a saved success returns the original answer without filing twice. If Airside cannot save the answer, the `Idempotency-Key` stays blocked for 24 hours. After two minutes of `409 idempotency_in_progress`, check the listing and its filings. Use a new `Idempotency-Key` only if you confirm the change did not go through.
- **Check for an open filing.** A second price filing for the same model gets `409 filing_pending` while the first is under review. Compare schedules before filing: even unchanged prices can create a new filing.

## Check incidents on a schedule

A read key is enough for monitoring:

```bash
curl "https://internal.llmgateway.io/v1/airside/incidents?window=1h" \
  -H "Authorization: Bearer $AIRSIDE_API_KEY"
```

For each affected model, `requestCount` and `errorCount` give you the totals. `errorRate` is a fraction: `0.05` means 5%. `upstreamErrorCount` and `gatewayErrorCount` distinguish failures on your side from failures on ours. Choose a threshold and have your job send the alert.

`GET /incidents/errors` adds the status codes and when they happened. It does not repeat the error text your API sent, because that can hold customer content. You find it in your own logs.

## Let an agent prepare the filing

Use a **Read and write** key for `AIRSIDE_API_KEY` if you want the agent to prepare a price update. To connect in Claude Code:

```bash
claude mcp add --transport http --scope user airside https://internal.llmgateway.io/v1/airside/mcp \
  --header "Authorization: Bearer $AIRSIDE_API_KEY"
```

This command saves the expanded header in your user configuration. Keep it private. Then ask for the change in plain words:

> Find our example-chat listing in Airside. Prepare a price filing for $0.40 input and $1.20 output per million tokens. Show me the preview and wait for my answer.

The agent looks up the listing with `airside_list_models` and calls `airside_file_prices`:

```json
{
  "listingId": "p8RnZ4yKq1TfW6uJc3Xs",
  "pricing": { "inputPerMillion": "0.40", "outputPerMillion": "1.20" },
  "idempotencyKey": "dff7d250-97cd-452f-a833-ca30e93ed99c"
}
```

That first call files nothing. It returns a preview, shortened here:

```json
{
  "code": "confirmation_required",
  "expiresAt": "2026-12-31T09:20:00.000Z",
  "status": "active",
  "currentPricing": {
    "inputPerMillion": "0.5",
    "outputPerMillion": "1.5",
    "cachedInputPerMillion": null,
    "perRequest": null,
    "regions": []
  },
  "removedRegions": [],
  "changes": [],
  "proposedPricing": { "inputPerMillion": "0.40", "outputPerMillion": "1.20" },
  "autoApprovesApiPrices": false
}
```

`changes` flags prices that rise more than tenfold, fall below a tenth, change to or from zero, or appear or disappear. `removedRegions` lists the regions your schedule would drop.

After you agree, the agent has five minutes from the preview to repeat the request with its `confirmation`. Airside checks the price, listing status and approval setting again when it files. If a value no longer matches, the change does not go through. Review a new preview before confirming again.

The server cannot see who agreed. It asks the agent to check with you, so keep your client's own approval prompt on for tools that write. Or start with a read key: the agent then sees 10 of the 18 tools, and none of them can change anything.

## How approval works

Confirming a preview tells the agent to submit the change. It does not replace LLM Gateway’s review.

| Change                                  | Takes effect               |
| --------------------------------------- | -------------------------- |
| New model                               | When we approve it         |
| Price updates, landing fees, discounts  | After review by default \* |
| Details of an active model              | When we approve them       |
| Pause, resume, delist, or drop a region | At once                    |

\* LLM Gateway decides for each provider whether to review updates or approve them automatically. API and MCP updates apply immediately only if we also enable automatic approval for API filings. Check `autoApprovesApiPrices` in `GET /providers`.

For a price update, read `filing.status` in the API response or `filingStatus` in the MCP result. Both include `statusReason`. A new `pending` filing leaves the current price in effect. A replay returns the original answer, not the latest decision. Check `GET /filings/{id}` for the current status and any `reviewNote`. The approval history also names the key used to file the change.

## Limits

| What                    | Limit          | Counted per |
| ----------------------- | -------------- | ----------- |
| Reads                   | 120 per minute | Key         |
| Writes                  | 30 per minute  | Key         |
| `GET /incidents/errors` | 10 per minute  | Company     |
| Preflights              | 100 per day    | Company     |
| Keys                    | 10 active      | Company     |
| Wrong keys              | 60 per minute  | IP address  |

The API and MCP share these limits. After 60 requests in a minute with unknown, revoked or expired keys from one IP address, further attempts with those keys get `429` instead of `401`. Valid keys from the same address still work. An IPv6 /64 counts as one address. After a `429`, wait for the number of seconds in `Retry-After`.

Bank details, crew management, provider credentials and key management stay in the console. A key works only while its creator is an active company owner with a verified email and the company has an approved provider.

## Start with a read key

- **[Create a key in Airside](https://airside.llmgateway.io/dashboard/api-keys)** if your provider is approved
- **[Read the Airside API docs](https://docs.llmgateway.io/features/airside-api)** for every endpoint and error code
- **[Connect an agent](https://docs.llmgateway.io/features/airside-mcp)** for the setup in Claude Code, Codex and Cursor
- **[Get your LLM API listed](/blog/get-listed-on-ai-gateway)** if you are not on LLM Gateway yet
