---
id: blog-litellm-alternatives
slug: litellm-alternatives
date: 2026-07-08
updatedAt: "2026-12-30"
title: "8 Best LiteLLM Alternatives: Hosted and Self-Hosted"
summary: "Compare 8 LiteLLM alternatives on hosting, fees, routing and upkeep: LLM Gateway, OpenRouter, Bifrost, Portkey and more, plus when to keep LiteLLM."
categories: ["Guides"]
faqs:
  - question: "What is the best open-source LiteLLM alternative?"
    answer: "LLM Gateway (AGPLv3) is the most complete open-source alternative — the self-hosted version includes the dashboard, caching, and analytics, not just the proxy. Bifrost is the best minimal option: a fast Go proxy you operate yourself."
  - question: "Why do teams switch away from LiteLLM?"
    answer: "Upkeep and gating. You run, scale and patch the LiteLLM proxy yourself, along with Redis for caching and Postgres for keys and spend. SSO is free for up to five users, and audit logs need the paid enterprise license."
  - question: "How hard is it to migrate from LiteLLM?"
    answer: "The API call is a two-line change, since both LiteLLM and its alternatives expose OpenAI-compatible endpoints. Budgets, virtual keys, and fallback configs need to be recreated in the new gateway — see the [migration guide](https://docs.llmgateway.io/migrations/litellm)."
  - question: "Is Helicone still a good LiteLLM alternative?"
    answer: "Not for new deployments. Helicone entered maintenance mode after its 2026 acquisition by Mintlify. For observability with active development, LLM Gateway and Portkey both include request-level analytics."
image:
  src: "/blog/litellm-alternatives.png"
  alt: "The best LiteLLM alternatives in 2026 — LLM gateway options branching from a central routing hub"
  width: 1536
  height: 1024
---

LiteLLM is a great way to start calling 100+ LLM providers through one API. If you run it as a proxy, you also deploy, scale, patch and monitor it: Redis for caching, Postgres for keys and spend, a second instance for high availability, and a config file that grows with every model.

That operational bill is why most teams start searching for LiteLLM alternatives. The proxy works; owning it is the problem.

We compared eight LiteLLM alternatives on what usually decides the switch: whether you can self-host, what the gateway costs on top of provider prices, how routing and failover work, and how much you have to run yourself. One of them, LLM Gateway, is ours. Facts about LiteLLM and OpenRouter were checked on December 30, 2026.

## Why Teams Look for LiteLLM Alternatives

The complaints are consistent:

- **You become the platform team.** The proxy is yours to deploy, scale, upgrade, and page yourself about at 3 a.m. None of that work ships product.
- **Config sprawl.** Model lists, fallback chains, budgets, and virtual keys all live in YAML that grows with every team that adopts it.
- **Some governance is paid.** SSO is [free for up to five users](https://docs.litellm.ai/docs/proxy/admin_ui_sso). Beyond that, and for audit logs, you need a LiteLLM Enterprise license.
- **Patching is on you.** Version 1.107.0 [shipped malware](/blog/litellm-compromised-again) on PyPI and in the official Docker image in October 2026. With your own proxy, noticing that and rolling back is your job.

If none of that bothers you, keep LiteLLM — it's a solid library, especially in-process from Python. If it does, here are the alternatives.

## What to Look for in a LiteLLM Alternative

Four questions separate the options fast:

1. **Managed, self-hosted, or both?** The whole point of leaving LiteLLM is usually shedding ops — but some teams still need the option to run it themselves.
2. **What does it cost on top of provider prices?** Most gateways don't mark up tokens. They differ in platform fees and in what they charge on your own keys.
3. **Is routing smart or manual?** Fallback lists you maintain by hand versus routing that weighs uptime, latency, and price for you.
4. **Are governance features included or gated?** Audit logs, guardrails, and team management are exactly the features that get paywalled.

## Comparison Table

| Feature               | LLM Gateway        | OpenRouter | Bifrost | Portkey | Vercel AI GW | Kong AI GW | TrueFoundry | Cloudflare AI GW |
| --------------------- | ------------------ | ---------- | ------- | ------- | ------------ | ---------- | ----------- | ---------------- |
| **Open source**       | Yes (AGPLv3)       | No         | Yes     | Partial | No           | Partial    | No          | No               |
| **Self-hostable**     | Yes                | No         | Yes     | Partial | No           | Yes        | Yes (VPC)   | No               |
| **Managed option**    | Yes                | Yes        | No      | Yes     | Yes          | Yes        | Yes         | Yes              |
| **BYOK (no markup)**  | Yes                | To $25K/mo | Yes     | Yes     | Yes          | Yes        | Yes         | No               |
| **OpenAI-compatible** | Yes                | Yes        | Yes     | Yes     | Yes          | Yes        | Yes         | Yes              |
| **Smart routing**     | Yes (weighted)     | Yes        | Basic   | Yes     | Yes          | Plugins    | Yes         | No               |
| **Guardrails**        | Enterprise         | Enterprise | Basic   | Yes     | No           | Plugins    | Yes         | No               |
| **Ops you own**       | None (or 1 Docker) | None       | Full    | Little  | None         | Full       | Your K8s    | None             |

## 1. LLM Gateway

**Best overall. Open source, self-hostable, zero BYOK markup.**

[LLM Gateway](https://llmgateway.io) is the closest thing to "LiteLLM without the ops." It's an open-source (AGPLv3) gateway that routes to 300+ models across 40+ providers through one OpenAI-compatible endpoint — available as a managed cloud where the proxy, caching, analytics, and billing are already wired together, or self-hosted with a single Docker command.

**What sets it apart:**

- **Both deployment models** — use the managed cloud and run zero infrastructure, or self-host the same AGPLv3 codebase on your own machines
- **Zero markup on BYOK** — bring your own provider keys and pay nothing on top of provider costs
- **Smart routing, not fallback lists** — providers are scored on uptime, throughput, price, and latency; failed requests retry and fail over transparently
- **Guardrails on the Enterprise plan** — prompt-injection, PII, jailbreak, and secret detection built into the gateway, no external integration to wire up
- **Team management built in** — roles, projects, and per-key limits are part of the product; audit logs need the Enterprise plan, as with LiteLLM
- **Built-in caching and analytics** — Redis-backed response caching plus per-request cost, latency, and cache-hit dashboards

Because both sides speak the OpenAI API, [migrating from LiteLLM](https://docs.llmgateway.io/migrations/litellm) is a two-line change:

```typescript
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://api.llmgateway.io/v1",
  apiKey: process.env.LLM_GATEWAY_API_KEY,
});
```

**Pricing:** Free to self-host. Managed cloud is pay-as-you-go with a 5% platform fee on credits — or 0% with your own provider keys.

**Best for:** Teams that picked LiteLLM for openness and control but don't want to operate a proxy fleet to keep them. See the full [LLM Gateway vs LiteLLM](/blog/llm-gateway-vs-litellm) breakdown or the [feature-by-feature comparison](/compare/litellm).

---

<BlogCta variant="gateway" location="mid_article" />

## 2. OpenRouter

**Managed routing with the largest model catalog.**

OpenRouter is the zero-infrastructure route: one API key, more than 800 models from over 100 providers, and no proxy to run. If your main LiteLLM complaint is ops, this is the simplest exit.

**Strengths:**

- Huge catalog, including community and fine-tuned models
- OpenAI-compatible API with usage tracking and request-level analytics
- No per-token markup; provider prices pass through

**Weaknesses:**

- Not open source and no self-hosting — a hard stop for some LiteLLM users
- 5.5% fee on card credit purchases (8% on Business); your own keys are free up to $25,000 of list-price usage a month on both plans, then 5%
- Response caching is still in beta

**Pricing:** Pay-as-you-go with a 5.5% fee on card credit purchases.

**Best for:** Developers who want maximum model variety with zero infrastructure and don't need to self-host.

---

## 3. Bifrost

**The fastest open-source proxy swap.**

Bifrost (from Maxim AI) is a self-hosted, open-source gateway written in Go, and the most direct like-for-like LiteLLM replacement on this list. Its pitch is efficiency: the project publishes benchmarks with routing overhead in microseconds per request.

**Strengths:**

- Open source and self-hosted, like LiteLLM, and shipped as a single Go binary
- Very low routing overhead at high request volumes
- Governance features (virtual keys, budgets) in the open-source core

**Weaknesses:**

- You still own the infrastructure — the upkeep stays with you
- Younger project with a smaller community and integration ecosystem
- No managed cloud; observability is thinner than platform gateways

**Pricing:** Free and open source; you run it. Paid support via Maxim.

**Best for:** Teams that want to keep self-hosting and care most about overhead per request. Benchmark both with your own traffic: LiteLLM has been moving its core to Rust.

---

## 4. Portkey

**Enterprise governance, now part of Palo Alto Networks.**

Portkey is an AI gateway aimed at enterprises: deep request tracing, guardrails, budgets, and compliance controls. Gateway 2.0 (March 2026) open-sourced most of the governance and observability stack under MIT, with persistent storage and compliance features remaining in the managed cloud. Palo Alto Networks acquired Portkey in May 2026, folding it into Prisma AIRS.

**Strengths:**

- Mature observability: traces, logs, and cost attribution
- Guardrails and policy controls suited to compliance-heavy teams
- Much of the platform is now MIT-licensed

**Weaknesses:**

- Full platform still requires their cloud for log storage and compliance features
- Usage-based pricing (from $49/month plus per-log fees) adds up at volume
- Now part of a large security vendor — a plus for some buyers, a lock-in concern for others

**Pricing:** Free tier; Production from $49/month plus $9 per 100k logs; enterprise by quote.

**Best for:** Enterprises that want governance and observability first and are comfortable inside a large vendor's security portfolio.

---

## 5. Vercel AI Gateway

**Zero markup, native to the AI SDK.**

Vercel AI Gateway routes to hundreds of models across 45+ providers and has been GA since 2025. It's the default provider for the Vercel AI SDK, with both OpenAI- and Anthropic-compatible endpoints.

**Strengths:**

- Zero markup on tokens, including BYOK
- First-class AI SDK integration — if you use `streamText`, it just works
- Failover, caching, and spend monitoring built in

**Weaknesses:**

- Managed only — no open source, no self-hosting
- Tied to a Vercel team account; some governance features cost extra
- Least compelling if you're not already in the Vercel ecosystem

**Pricing:** Pay-as-you-go credits with no token markup.

**Best for:** Teams building on the Vercel AI SDK who want the shortest path off a self-hosted proxy.

---

## 6. Kong AI Gateway

**LLM routing as plugins on API infrastructure you already run.**

Kong AI Gateway extends Kong's API gateway with AI plugins: multi-LLM routing, semantic caching, prompt guarding, and token-based rate limiting. If Kong already fronts your APIs, your platform team can manage LLM traffic with the tooling they know.

**Strengths:**

- One gateway layer for APIs and LLMs — same plugins, same observability, same team
- Semantic caching and prompt-security plugins
- Self-hostable open-source core plus the managed Konnect platform

**Weaknesses:**

- Heavyweight if you don't already run Kong — you'd be adopting an API platform to get an LLM proxy
- LLM features are plugins on a general-purpose gateway, not a purpose-built product
- No provider billing layer; you manage provider keys and spend elsewhere

**Pricing:** Open-source gateway is free; AI features expand under paid Konnect and Enterprise tiers.

**Best for:** Platform teams already standardized on Kong who want LLM traffic under the same roof.

---

## 7. TrueFoundry

**Kubernetes-native gateway inside your own VPC.**

TrueFoundry ships an AI gateway as part of its broader ML platform, deployed Kubernetes-native in your own cloud account with RBAC, budgets, and governance. It advertises low single-digit-millisecond overhead at hundreds of requests per second per vCPU.

**Strengths:**

- Runs entirely in your VPC — data never leaves your boundary
- Enterprise governance: RBAC, quotas, audit, cost controls
- Part of a full ML platform if you also need training and deployment tooling

**Weaknesses:**

- Not open source, and buying it means an enterprise sales motion
- Overkill if you only need a gateway rather than an ML platform
- You still operate the Kubernetes footprint it runs on

**Pricing:** Enterprise; by quote.

**Best for:** Enterprises with strict data-residency requirements and an existing Kubernetes practice.

---

## 8. Cloudflare AI Gateway

**Edge caching and cost visibility for Cloudflare shops.**

Cloudflare AI Gateway proxies LLM requests through Cloudflare's edge, adding caching, rate limiting, retries, and per-request analytics with minimal setup — point your provider's base URL at it and you're done.

**Strengths:**

- Trivial setup if you're on Cloudflare; generous free tier
- Edge caching and rate limiting close to users
- Useful cost and latency analytics per provider

**Weaknesses:**

- A visibility-and-caching layer more than a routing gateway — no smart multi-provider failover
- No self-hosting, no BYOK billing layer, limited provider management
- Basic feature set compared to purpose-built gateways

**Pricing:** Free core features with a Cloudflare account; paid tiers for higher limits.

**Best for:** Teams already on Cloudflare who want caching and observability, not full routing.

---

## Two Names You Can Skip

Older "LiteLLM alternatives" lists still recommend two products you should no longer adopt:

- **Helicone** was acquired by Mintlify in March 2026 and is in maintenance mode. Fine if you already run it; the wrong choice for a new deployment — see the [best Helicone alternatives](/blog/helicone-alternatives).
- **Unify** shut down its LLM router and pivoted to AI agents. It's no longer a gateway.

If a comparison article lists either as an active gateway, check its publish date.

## How to Choose

**You want LiteLLM's openness without its ops:** [LLM Gateway](https://llmgateway.io) is the only option that's open source, self-hostable, _and_ offered as a managed cloud with zero BYOK markup.

**You want zero infrastructure, maximum models:** OpenRouter, if self-hosting isn't a requirement.

**You want to keep self-hosting but need more throughput:** Bifrost is the lightest like-for-like proxy swap.

**You're buying for a compliance team:** Portkey or TrueFoundry, depending on whether you want a managed platform or your own VPC.

**You already run Kong or Cloudflare:** Their AI gateways get you caching and controls with the least new vendor surface — just know their routing is thinner.

Whatever you pick, check the fee structure before you commit — see our breakdown of [who marks up your tokens](/blog/ai-gateway-fees-compared) and the wider [best AI gateways](/blog/best-ai-gateways) comparison.

## Migrating Off LiteLLM

Every gateway on this list speaks the OpenAI API, so the mechanical migration is small — usually a base URL and API key change. The real work is recreating your routing rules, budgets, and virtual keys. LLM Gateway maps them directly: fallback chains become smart routing, spend tracking becomes per-project analytics, and virtual keys become scoped API keys. The [LiteLLM migration guide](https://docs.llmgateway.io/migrations/litellm) walks through each piece.

## Try the Top Pick

If you want LiteLLM's flexibility without running the infrastructure:

- **[Try LLM Gateway free](https://llmgateway.io/signup)** — no credit card required, point your SDK at `https://api.llmgateway.io/v1`
- **[Read the LiteLLM migration guide](https://docs.llmgateway.io/migrations/litellm)** — routing rules, keys, and budgets mapped one-to-one
- **[LLM Gateway vs LiteLLM](/blog/llm-gateway-vs-litellm)** — the detailed head-to-head if you're still deciding

<BlogCta variant="gateway" location="bottom" />
