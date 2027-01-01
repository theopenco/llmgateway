---
id: "blog-portkey-alternatives-2027"
slug: "portkey-alternatives-2027"
date: "2027-01-01"
title: "5 Best Portkey Alternatives for Platform Teams in 2027"
summary: "Compare five Portkey alternatives and check when a shared weekly budget actually resets."
categories: ["Guides", "Engineering"]
faqs:
  - question: "What is Portkey called now?"
    answer: "Portkey now directs buyers to Prisma AIRS AI Gateway from Palo Alto Networks. Check which deployment and license you have before comparing a current quote with an older Portkey plan."
  - question: "Is a Portkey Virtual Key the same as a LiteLLM virtual key?"
    answer: "No. Portkey moved its old Virtual Keys into Model Catalog, where integrations hold provider credentials. A LiteLLM virtual key is what an application presents to the proxy. Recreate the application’s permissions separately from the provider connection."
  - question: "Will my Portkey weekly budget reset at the same time on Bifrost?"
    answer: "Portkey’s weekly workspace reset is Sunday at 00:00 UTC. A calendar-aligned one-week budget on Bifrost resets Monday at 00:00 UTC. Decide which day you need before moving the limit."
  - question: "Can a routing preference replace an enforced Portkey config?"
    answer: "A preference sets the order to try. If only approved providers may receive a request, enforce that restriction outside the calling app and check what happens when every approved provider is unavailable."
image:
  src: "/blog/portkey-alternatives-2027.png"
  alt: "A branching circuit connects a central switch to several destinations."
  width: 1200
  height: 630
---

Pick a Portkey API key with a default config and **Allow Config Override** turned off. Ask for a different saved config. [Portkey documents a `400` response](https://portkey.ai/docs/product/administration/enforce-default-config). If the replacement lets the app switch providers anyway, it fails the test even if the answer is right.

The best Portkey alternatives depend on who sets the rules. We’d pick Vercel AI Gateway for routing in the AI SDK, Bifrost for shared budgets on your own servers and **LLM Gateway** for hosted project limits with the option to self-host.

## Best Portkey alternatives by the control you need

We build LLM Gateway. We included products that document how to move at least one of the controls below. We checked the public instructions and prices on January 1, 2027.

| Control to move                               | Our pick                                                                                      | What changes                                                                                                                                                                                                             |
| --------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Provider preferences in the app               | [Vercel AI Gateway](https://vercel.com/docs/ai-gateway/models-and-providers/provider-options) | Hosted. In the AI SDK, `order` tries preferred providers first. `only` rules out the rest for that request. Bringing your own provider key requires the [paid gateway tier](https://vercel.com/docs/ai-gateway/pricing). |
| Model access and spend limits per application | [LiteLLM Proxy](https://docs.litellm.ai/docs/proxy/virtual_keys)                              | Self-host with PostgreSQL. Give each app a virtual key with its own models and budget. [Admin audit logs](https://docs.litellm.ai/docs/enterprise) are an Enterprise feature.                                            |
| One team budget across several keys           | [Bifrost](https://docs.getbifrost.ai/features/governance/virtual-keys)                        | The self-hosted edition checks key and team budgets together. [Enterprise](https://www.getmaxim.ai/pricing) adds controls such as audit logs and SAML single sign-on.                                                    |
| Policies for models, tools and agents         | [Kong AI Gateway](https://developer.konghq.com/ai-gateway/)                                   | Use Konnect to manage a local gateway or run it on premises. Attach [policies to a model](https://developer.konghq.com/ai-gateway/entities/ai-model/) for logging and rate limits.                                       |
| Provider fallback and project spending limits | [LLM Gateway](https://docs.llmgateway.io/features/routing)                                    | Use the hosted service or [self-host the AGPLv3 core](https://github.com/theopenco/llmgateway). Set limits per [key](https://docs.llmgateway.io/features/api-keys) and across a project.                                 |

## Price the controls you use

[Portkey is now Prisma AIRS AI Gateway](https://portkey.ai/). If your policies work and you want to keep managing them through Strata Cloud Manager, start with the cost of staying. [Palo Alto Networks](https://docs.paloaltonetworks.com/prisma-airs/activation-and-onboarding/license-ai-gateway) meters gateway traffic in tokens against Software NGFW credits.

- **Vercel:** `only` has no extra charge, but the app can omit it. A [team provider restriction](https://vercel.com/docs/ai-gateway/security-and-compliance/provider-allowlist) costs $0.10 per 1,000 billed requests. It’s available on paid Pro and Enterprise, or with purchased AI Gateway credits.
- **Kong:** [AI Management Plus](https://konghq.com/pricing) lists $25 a month per serverless AI gateway control plane and $200 per hybrid control plane. Count model proxies, paid plugins and usage separately.
- **LLM Gateway:** [Credit purchases carry a platform fee](https://llmgateway.io/pricing). With your own provider keys you pay the provider directly, without a platform fee. [Full provider compliance policies](https://docs.llmgateway.io/features/compliance), [guardrails](https://docs.llmgateway.io/features/guardrails) and [dynamic routes](https://docs.llmgateway.io/features/dynamic-routes) require Enterprise, including a [license when self-hosted](https://docs.llmgateway.io/self-host/enterprise-license).

## Write down what one key can do

Take one application and its background worker. Suppose they use separate keys, share a workspace budget and can send requests to two approved providers. Record these settings before you change either client.

1. **Who can call what?** Map each [workspace API key](https://portkey.ai/docs/product/enterprise-offering/org-management/api-keys-authn-and-authz) to the app that uses it. List the allowed models and who can change access. Portkey moved [Virtual Keys](https://portkey.ai/docs/product/ai-gateway/virtual-keys) into [Model Catalog](https://portkey.ai/docs/product/model-catalog). Recreate provider integrations separately from the keys you issue to apps. Record credential names, never the secrets.
2. **Who chooses the route?** Find the [default config on the key and any `x-portkey-config` header](https://portkey.ai/docs/product/ai-gateway/configs). Copy the target order and [fallback status codes](https://portkey.ai/docs/product/ai-gateway/fallbacks). Mark which settings callers can change. Keep the app and worker on the two approved providers, even on a retry.
3. **What can an operator read?** Portkey’s [Enterprise request logging settings](https://portkey.ai/docs/product/administration/configuring-request-logging) distinguish Full Logging from Metrics Only. Check whether a workspace can override the organization’s choice. Record who can read payloads and who can see the history of policy changes.
4. **Where does the data go?** In the [Prisma AIRS hybrid design](https://portkey.ai/docs/aigw/self-hosting/hybrid-deployments/architecture), the gateway processes requests in your environment. The management plane handles administration and analytics. Find out which storage account holds the raw logs and who controls it.

## Does the weekly budget reset on Sunday?

Suppose the worker uses up the shared weekly spend limit at **23:50 UTC on Saturday, January 2, 2027**. The app’s own key still has room. Try a billable chat request at **00:10 UTC on Sunday, January 3**. Assume all the week’s usage came on Saturday, the counters have caught up and no other limit applies.

| Weekly budget                                                                                                      | Sunday at 00:10 UTC                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| [Portkey workspace](https://portkey.ai/docs/product/administration/enforce-workspace-budget-limts-and-rate-limits) | **Allow.** Reset Weekly starts a fresh budget at 00:00 UTC on Sunday. Available on Enterprise and select Pro accounts. |
| [Bifrost team](https://docs.getbifrost.ai/features/governance/budget-and-limits)                                   | **Deny.** The calendar week starts on Monday at 00:00 UTC. The key’s remaining allowance cannot override the team cap. |
| [LLM Gateway project](https://docs.llmgateway.io/features/project-budgets)                                         | **Deny.** The rolling week still includes Saturday’s usage. It drops out an hour at a time the following Saturday.     |

For Bifrost, this example uses a `1w` budget with `calendar_aligned` enabled.

If your teams count on a Sunday reset, neither replacement matches it as configured. Giving each key the entire allowance without a shared cap would double the budget.

## Check the route before moving the worker

Disable response caching on the gateway you’re testing. On LLM Gateway, send [`x-no-cache: true`](https://docs.llmgateway.io/features/caching/gateway-caching) with each test request so a replay can’t hide an outage.

- **Primary unavailable.** Have the primary return `503` before output in staging. Use Portkey’s Trace ID to compare the original attempt order with the new logs. Then have both approved providers return `503`. Confirm that each received an attempt, the request failed and the third provider received nothing.
- **Provider rate limit.** If the Portkey config includes `429` in `on_status_codes`, run that case separately. LLM Gateway’s [ordered model fallback](https://docs.llmgateway.io/features/routing#ordered-model-fallback) can try another provider of the same model. If the last attempt returns a rate limit, the chain stops instead of starting the next model.
- **Policy denied.** Request a disallowed model with the worker key. Verify the denial and check that neither provider received the request. Repeat with the app key.
- **Logging.** Put a unique, harmless phrase in a test prompt. Under a metadata-only policy, check that you can find the request by ID but can’t find that phrase in the stored request or any log export. Change a rule and check the admin audit trail separately. On LLM Gateway, [audit logs](https://docs.llmgateway.io/features/audit-logs) require Enterprise and are available to organization owners and admins.

Move the app first. Replace its endpoint, key and model ID together. Remove Portkey headers once the new gateway enforces those rules.

While the app and worker use different gateways, split the remaining allowance between them or keep one shared counter. Leave the old route available for rollback until both clients pass the checks, then retire the old keys.

---

- **[Try LLM Gateway](https://llmgateway.io/signup)**
- [Set limits for a project](https://docs.llmgateway.io/features/project-budgets)
- [Compare provider fallback and credit policies](/blog/best-ai-gateways-2027)
