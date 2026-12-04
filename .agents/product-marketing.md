# Product Marketing Context

_Last updated: 2026-12-04. Built only from public sources in this repo: `README.md`, `apps/ui` marketing pages (`src/app/products`, `src/app/pricing`, `src/app/compare`, `src/components/home/product-family.tsx`, `src/components/landing/faq.tsx`), `apps/docs/content`, and the blog and changelog skills. Update it when positioning changes._

## Sources of truth

- Counts and fees (models, providers, platform fee, uptime SLA): `MARKETING_STATS` in `packages/shared/src/marketing.ts`. Never type a number that file already owns.
- Model and provider pricing: `packages/models`. Never hardcode model or provider lists in copy; link the live [models page](https://llmgateway.io/models) or [providers page](https://llmgateway.io/providers) (root `AGENTS.md`).
- Plan gating and limits: the matching `apps/docs` page. Never invent prices, limits, capabilities or quotes.

## Product overview

- **One-liner:** Open-source LLM API gateway: one OpenAI-compatible API for every major model, with routing, failover, caching and cost analytics on every request.
- **Category:** AI gateway / LLM API gateway, plus a product family built on it.
- **Type:** Hosted SaaS at llmgateway.io, or self-hosted from the AGPLv3 core (enterprise features need a license).
- **Business model:** Pay-as-you-go credits at provider rates plus a flat platform fee on credit purchases; bring your own provider keys (BYOK) with no platform fee; flat monthly DevPass and Lounge plans; Enterprise contracts.

## Products

| Product       | Audience                           | What it is                                                                                                                                                                                                                                       |
| ------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| LLM Gateway   | Product and platform teams         | One OpenAI-compatible API for chat, embeddings, images, video, speech and transcription. Routing by price, latency, throughput or uptime, automatic fallback, caching, project-scoped keys with spending limits, BYOK. Guardrails on Enterprise. |
| Observability | Platform and finance teams         | Cost, latency, errors and cache hits per request; spend by model, provider and API key. Full prompts and responses with Enterprise data retention.                                                                                               |
| DevPass       | Developers who code with AI agents | Flat monthly plans (Lite, Pro, Max) with a model allowance. One key for Claude Code, Cursor, OpenCode and other coding tools; usage tracked per tool. devpass.llmgateway.io                                                                      |
| Lounge        | Everyone at work                   | Chat app on the web and iPhone/iPad: any catalogue model, side-by-side comparison, group chats, image, video, speech and decision studios, live voice calls. lounge.llmgateway.io                                                                |
| Airside       | Inference providers                | Self-serve console where providers ("carriers") claim their listing, register models ("fleet"), file prices ("fares"), pass review and see their traffic. airside.llmgateway.io                                                                  |
| Enterprise    | Security, platform and procurement | SAML SSO, audit logs, guardrails, provider compliance policies, zero data retention, uptime SLA, dedicated infrastructure. Starts with a 30-Day Production Pilot.                                                                                |

## Target audience

- **Companies:** Teams shipping LLM features to production that use more than one model or provider, and teams that must control AI spend and data handling.
- **Decision-makers:** Engineering and platform leads (integration, reliability), finance (spend visibility), security and compliance (SSO, audit, retention), individual developers (DevPass).
- **Primary use case:** Replace several provider SDKs, keys and dashboards with one endpoint and one bill.
- **Jobs to be done:**
  - Switch or compare models without rewriting code.
  - Keep requests working when a provider degrades.
  - See and cap what each key, project and model costs.
  - Pass a security review with SSO, audit logs and data controls.
  - Pay one flat price for AI coding tools.

## Problems and pain points

- **Core problem:** Every provider has its own SDK, keys, billing and outages. Teams juggle dashboards and cannot see total cost per feature.
- **Why alternatives fall short:** Direct provider APIs lock you to one vendor and fail with it. Hosted marketplaces cannot be self-hosted and charge on your own keys. Self-built proxies need ongoing work for every new model and provider.
- **What it costs them:** Engineering time per integration, downtime when one provider fails, surprise bills.

## Competitive landscape

Comparison pages live in `apps/ui/src/app/compare/` (OpenRouter, LiteLLM, Portkey, Vercel AI Gateway, AWS Bedrock, Azure AI Foundry, GitHub Copilot). Re-read the relevant page before writing comparisons; facts about competitors change.

- **vs OpenRouter:** both route, fall back and track usage. LLM Gateway adds an AGPLv3 core you can self-host and no platform fee on BYOK.
- **vs self-hosted proxies (LiteLLM):** LLM Gateway is also hosted, with billing, analytics and Enterprise controls included.
- **vs cloud model platforms (Bedrock, Azure AI Foundry):** one API across labs instead of one cloud's catalogue.

## Differentiation

- Open source (AGPLv3) and self-hostable, or hosted with no setup.
- No platform fee when you bring your own provider keys.
- OpenAI-compatible: migration is usually a new base URL, key and model ID.
- Cost, latency and cache data on every request, broken down by key, model and provider.
- SOC 2 Type II; DPA and subprocessor list on request.
- One family: the same account and catalogue power the gateway, DevPass, Lounge and Airside.

## Objections

| Objection                        | Response                                                                                                          |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| "Migration will take a rewrite." | Change the base URL, key and model ID; test streaming and tool calls before moving production traffic.            |
| "Another hop adds risk."         | Automatic fallback across providers; public status page; uptime SLA on Enterprise Cloud (none on pay-as-you-go).  |
| "Will it pass security review?"  | SOC 2 Type II, SSO, audit logs, guardrails, zero data retention on Enterprise. Logs are metadata only by default. |
| "We do not want lock-in."        | AGPLv3 core you can self-host; standard OpenAI-compatible API.                                                    |

## Brand voice

Taken from the `blog` and `changelog` skills' house style:

- Lead with the problem, then the fix.
- Benefits over features, specific over vague: real endpoints, real field names, real numbers from the sources of truth.
- Confident and plain. Active voice, short paragraphs.
- No exclamation points; no "very", "really", "simply"; no "seamless", "streamline", "revolutionary"; no jargon or buzzwords.
- No long dashes (em or en) in new copy.
- State plan gating explicitly ("Available on the Enterprise plan").
- API examples use `https://api.llmgateway.io/v1/...` and `$LLM_GATEWAY_API_KEY`.

## Glossary

| Term                  | Meaning                                                                   |
| --------------------- | ------------------------------------------------------------------------- |
| BYOK                  | Bring your own provider keys; no platform fee.                            |
| Credits               | Prepaid balance billed at provider rates plus the platform fee.           |
| Auto Route            | Lounge and gateway option that picks a provider by availability and cost. |
| Allowance             | The monthly model usage included in a DevPass plan.                       |
| Carrier, fleet, fares | Airside terms for a provider, its models and its prices.                  |

## Proof points

- Use only counts from `MARKETING_STATS` and claims already public on the site or docs (SOC 2 Type II, AGPLv3, uptime SLA on Enterprise Cloud).
- No customer testimonials, logos or case studies in new copy unless the user supplies an approved public one.

## Banned content

Follow the confidentiality rule in root `AGENTS.md`. In marketing copy specifically, never include:

- Customer, partner or user names, emails or org IDs, or anything that identifies a customer.
- Revenue, spend, credit balances, contract values or any other dollar figure not already on a public pricing page.
- Internal dashboards, tickets, Slack or Linear links, infrastructure hostnames.
- Hardcoded model, provider or provider-country lists.
- Invented metrics, quotes, prices or limits.

## Goals

- **Conversion actions:** sign up and create an API key (`/signup`); get a DevPass; enter the Lounge; list models on Airside; book an Enterprise call (`/enterprise#contact`).
