---
id: "blog-airside-api"
slug: "airside-api"
date: "2026-12-31"
title: "Manage Your LLM API Listing From Your Own Code"
summary: "Providers can now manage their LLM API listing on LLM Gateway without opening the console. File a price from your own system, check incidents on a schedule, or let an AI agent prepare a filing. Here is a first request, a price change and what still waits for our approval."
categories: ["Guides", "Engineering"]
faqs:
  - question: "Can I change my LLM API prices on LLM Gateway from my own system?"
    answer: "Yes. Send the full price schedule to the Airside API with a read and write key. The new price waits for approval by LLM Gateway, unless we agreed with you that API prices apply at once. Your current price stays live until then."
  - question: "Which Airside API key should I use?"
    answer: "Use a read key for reports, monitoring and a first agent. It can call every GET endpoint and change nothing. Use a read and write key only for a system that files prices or changes models."
  - question: "Can an AI agent change my prices without asking?"
    answer: "The Airside MCP server answers the first price request with a preview and changes nothing. The agent must send the same request again with the confirmation from that preview. Set your client to ask you before it does. The filing then waits for our approval by default."
image:
  src: "/blog/airside-api.png"
  alt: "LLM Gateway card with the headline Manage Your LLM API Listing From Your Own Code"
  width: 1200
  height: 630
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

List your models first with `GET /models?status=active`. Each one has an `id`, which is the listing, and a `modelId`, which is what developers send. The price goes to the listing's `id` and needs a read and write key:

```bash
curl -X POST "https://internal.llmgateway.io/v1/airside/models/$LISTING_ID/price-filings" \
  -H "Authorization: Bearer $AIRSIDE_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{
    "inputPerMillion": "0.4",
    "outputPerMillion": "1.2",
    "note": "Lower serving cost"
  }'
```

Prices are strings in USD per 1 million tokens. The answer is the filing:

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

- **Send the whole schedule.** A filing replaces all prices of the model. If you leave out the cached input price or the regions, the new schedule does not have them.
- **Reuse the `Idempotency-Key` when you retry.** The same request with the same key returns the first answer and files nothing twice. The key counts for 24 hours, so make a new one for each new change. If you get `idempotency_in_progress` for more than two minutes, we lost the first answer. Check whether the change was made, and only if it was not, send it with a new key.
- **Expect one open filing per model.** A second one gets `409` with the code `filing_pending`. Sending the prices that are live already gets `400` with `no_change`.

## Check incidents on a schedule

A read key is enough for monitoring:

```bash
curl "https://internal.llmgateway.io/v1/airside/incidents?window=1h" \
  -H "Authorization: Bearer $AIRSIDE_API_KEY"
```

You get the failing models with `requestCount`, `errorCount` and `errorRate`, which is a fraction: `0.05` is 5%. Failures of your API and of our gateway are counted apart. Pick the threshold that makes sense for you and send the alert from your side.

`GET /incidents/errors` adds the status codes and when they happened. It does not repeat the error text your API sent, because that can hold customer content. You find it in your own logs.

## Let an agent prepare the filing

The MCP server uses the same keys. In Claude Code, one command connects it:

```bash
claude mcp add --transport http --scope user airside https://internal.llmgateway.io/v1/airside/mcp \
  --header "Authorization: Bearer $AIRSIDE_API_KEY"
```

Then ask for the change in plain words:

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

`changes` lists only prices that move by more than ten times, or that appear or disappear. It is there to catch a slipped decimal point. `removedRegions` names regions the new schedule would drop.

If you agree, the agent sends the same request again with the `confirmation` from the preview. That works for five minutes, and only for exactly this change. Airside compares the live price, the status and the approval setting once more at the moment it files. If one of them changed, it files nothing, says that the state changed and the agent needs a new preview.

The server cannot see who agreed. It asks the agent to check with you, so keep your client's own approval prompt on for tools that write. Or start with a read key: the agent then sees 10 of the 18 tools, and none of them can change anything.

## How approval works

New models and changes to an active model are reviewed, as in the console. Prices filed through the API wait for us by default:

| Change                                  | Takes effect            |
| --------------------------------------- | ----------------------- |
| New model                               | When we approve it      |
| Prices, landing fee, traffic discount   | When we approve them \* |
| Details of an active model              | When we approve them    |
| Pause, resume, delist, or drop a region | At once                 |

\* We can agree with you that prices and fees filed through the API apply at once. This is a second setting on top of automatic approval in the console, because a key can leak.

Read `status` and `statusReason` in every answer. `pending` means that your old price is still live. To follow up, read `GET /filings/{id}`. When we decide, `status` changes to `approved` or `rejected`, and `reviewNote` may say why. The approval history also records which key asked for a change.

## Limits

| What                    | Limit          | Counted per |
| ----------------------- | -------------- | ----------- |
| Reads                   | 120 per minute | Key         |
| Writes                  | 30 per minute  | Key         |
| `GET /incidents/errors` | 10 per minute  | Company     |
| Preflights              | 100 per day    | Company     |
| Keys                    | 10 active      | Company     |
| Wrong keys              | 60 per minute  | IP address  |

After a `429`, wait for the number of seconds in `Retry-After`. Wrong keys are unknown, revoked or expired ones; a valid key keeps working from the same address. Requests from an agent count toward the same limits.

Some things stay in the console on purpose: bank details, crew, your upstream provider key and the API keys themselves. A key works only while its creator is an owner of the company, so plan for that when someone leaves.

## Start with a read key

- **[Create a key in Airside](https://airside.llmgateway.io/dashboard/api-keys)** if your provider is approved
- **[Read the Airside API docs](https://docs.llmgateway.io/features/airside-api)** for every endpoint and error code
- **[Connect an agent](https://docs.llmgateway.io/features/airside-mcp)** for the setup in Claude Code, Codex and Cursor
- **[Get your LLM API listed](/blog/get-listed-on-ai-gateway)** if you are not on LLM Gateway yet
