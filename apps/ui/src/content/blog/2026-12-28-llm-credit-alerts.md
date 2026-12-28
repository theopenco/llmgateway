---
id: "blog-llm-credit-alerts"
slug: "llm-credit-alerts"
date: "2026-12-28"
title: "LLM Credit Alerts and API Key Budgets"
summary: "Set LLM credit alerts before a batch job runs out of funds. Use GET /v1/key to tell a recurring key limit from a low organization balance."
categories: ["Guides", "Product"]
faqs:
  - question: "Do credit balance alerts stop requests?"
    answer: "No. They send email when usage takes the organization below a threshold. A key or project budget controls spending."
  - question: "Why didn’t I get an alert after saving a threshold?"
    answer: "If the balance was already below it, the threshold won’t fire until the balance rises above it and then drops below it again. Check owner verification and recipient email preferences too."
  - question: "When does a recurring API key limit reset?"
    answer: "The active window ends at periodResetsAt. The next billed request starts a fresh window, so a daily limit need not reset at midnight."
image:
  src: "/blog/llm-credit-alerts.png"
  alt: "A mint battery with three illuminated sections and a purple key with a built-in clock"
  width: 1536
  height: 1024
  useAsSocialCard: true
---

Your overnight batch stops halfway through. The organization has credits, and nobody got a low-balance email. Both can be true if the key running the batch hit its own daily limit.

LLM credit alerts in **LLM Gateway** watch a shared balance. Your application can now check the active spending window for its own key. Here’s how to use the two together without waking the wrong person.

## Set LLM credit alerts around your refill time

Start with a practical question: how long does a top-up take if the person who approves it is offline? Check a busy stretch of that length in your usage history. Use the credits consumed over that stretch, plus room for one more batch, as your first warning. Choose a second, lower threshold for the point where you’d pause nonessential jobs.

An organization owner or admin can set these under **Billing → Credit Balance Alerts**:

1. Enter a dollar amount and select **Add**. You can save up to five thresholds.
2. Select the billing address or members with verified email addresses. With no recipients selected, alerts go to the billing address or, if none is set, to a verified owner.
3. Select **Save Alerts**.

Email delivery starts only after at least one owner has verified their email. Each recipient’s credit balance email preference still applies.

Custom alerts replace reminders based on a percentage of the last top-up. They work with auto top-up on or off. They don’t pause jobs for you.

## Follow one threshold through a refill

Imagine the balance is already below your warning line when you save it. Nothing goes out. A top-up brings the balance above the line. When usage takes it below the line again, the alert fires once. The next hundred requests can reduce the balance further without sending the same warning a hundred times.

A small refill that leaves the balance below the line won’t rearm it. Check the balance after a partial top-up before relying on a second email.

## Read the key’s window before the next batch

Use the same regular gateway key the worker uses. Run this on a trusted backend, never in public browser code:

```bash
curl -fsS https://api.llmgateway.io/v1/key \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" | \
  jq '.data | {
    limit, usage, periodLimit, periodUsage,
    periodDurationValue, periodDurationUnit, periodResetsAt
  }'
```

| What you see                                    | What to check next                                                                                        |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `periodLimit` is `null`                         | This key has no recurring cap. Check its lifetime limit, project budget and funding separately.           |
| A limit is set, but `periodResetsAt` is `null`  | No window is active. The next billed request starts one.                                                  |
| `periodUsage` has reached `periodLimit`         | Wait until the reset or have an authorized teammate review the limit. Adding credits won’t reset the key. |
| The key has room, but a balance warning arrived | Other keys share the balance. Review organization usage before scheduling more work.                      |

The money fields are decimal strings. Compare them as decimals, not alphabetically. Values can briefly lag recent requests while usage settles. Two workers can see the same headroom, so treat the read as a scheduling hint, not a reservation.

DevPass allowance meters are separate from the key’s own window. A [project budget](https://docs.llmgateway.io/features/project-budgets) adds a check across keys, but spending totals can lag by about a minute. Concurrent jobs can overshoot the limit, and requests can go through if the gateway can’t read the totals. For a strict cap, have workers reserve funds against a shared balance before starting a job.

---

- **[Try LLM Gateway free](/signup)**
- **[Read the key usage reference](https://docs.llmgateway.io/developers/devpass-usage#key-period-limit)**
- **[Choose the right budget scope](/blog/llm-budget-limits)**
