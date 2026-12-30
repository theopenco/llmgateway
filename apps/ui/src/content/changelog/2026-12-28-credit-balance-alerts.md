---
id: "146"
slug: "credit-balance-alerts"
date: "2026-12-28"
title: "Credit Balance Alerts and Key Limits"
summary: "Set up to five credit thresholds for your organization. Applications can also read a key’s recurring limit, usage and next reset from GET /v1/key."
tags: ["llmgateway", "devpass"]
image:
  src: "/changelog/credit-balance-alerts.png"
  alt: "A glass bell, a stack of mint tokens and an envelope above a chip"
  width: 1536
  height: 1024
  useAsSocialCard: true
---

A percentage of the last top-up can mean a different amount every month. **Credit balance alerts** let you choose the amounts that should trigger an email, even with auto top-up enabled.

## Choose who gets notified

Organization owners and admins can open **Billing → Credit Balance Alerts**, add up to five thresholds and select the billing address or verified members. Alerts can only go out after at least one owner verifies their email. With no recipients selected, they go to the billing address or, if none is set, to a verified owner.

Usage must take the balance below a threshold to trigger it. The balance has to rise above that amount before it can fire again. Custom thresholds replace percentage reminders for the organization.

## Check one key from your app

A key can hit its recurring limit while the organization still has credits. Read the current window with a regular gateway key from your backend:

```bash
curl -fsS https://api.llmgateway.io/v1/key \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" | \
  jq '.data | {periodLimit, periodUsage, periodDurationValue, periodDurationUnit, periodResetsAt}'
```

These fields describe the key, separately from DevPass allowance meters and the organization balance.

---

**[Notification settings →](https://docs.llmgateway.io/features/notifications#credit-balance-alerts)** | **[Read the setup guide →](https://llmgateway.io/blog/llm-credit-alerts)**
