---
id: github-copilot
slug: github-copilot
title: Migrate from GitHub Copilot
description: Move your chat and agentic coding workloads off Copilot's usage-based AI Credits. Compatible coding agents, a choice of models, zero token markup, hard budget caps.
date: 2026-07-12
updatedAt: 2026-09-20
fromProvider: GitHub Copilot
---

On June 1, 2026, GitHub Copilot replaced premium-request billing (a monthly allowance of Premium Request Units per seat) with usage-based AI Credits: seat prices didn't change — individual plans run $10 (Pro), $39 (Pro+), and $100 (Max), while organizations pay $19 (Business) or $39 (Enterprise) per user per month — but Copilot Chat, agent mode, code review, and CLI now bill by tokens consumed. On Business and Enterprise, paid additional usage is enabled by default and stays uncapped unless an administrator disables the AI credit paid-usage policy or a budget has "Stop usage when budget limit is reached" turned on (off by default); user-level budgets always hard-stop. On Pro, Pro+, and Max, usage stops at the included credits until the user sets a budget. On September 1, 2026 the promotional AI Credit allowances that existing Business ($30 of credits per user) and Enterprise ($70 of credits per user) customers had received since June reverted to the standard 1,900 ($19) and 3,900 ($39) AI Credits per user per month, pooled across the organization or enterprise at the billing entity rather than held per user.

LLM Gateway gives you the same workflows — chat, agents, code review — through any coding tool you choose, with provider token rates passed through at zero markup, prompt caching, and spend budgets per API key, team, and member.

## What Changed in Copilot Billing

|                                    | Before June 2026                          | After June 2026                                                                                                                              |
| ---------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Base seat                          | $10–$100 (individual), $19–$39/user (org) | Unchanged                                                                                                                                    |
| Inline completions                 | Flat-fee                                  | Still flat-fee                                                                                                                               |
| Chat, agent mode, code review, CLI | Premium Request Units within plan         | Metered AI Credits (1 credit = $0.01)                                                                                                        |
| Spending ceiling                   | The subscription price                    | Orgs: uncapped unless paid usage is disabled or a budget has "Stop usage when budget limit is reached" enabled; individuals: opt-in budget   |
| Included credits                   | —                                         | 1,500 ($15) Pro, 7,000 ($70) Pro+, 20,000 ($200) Max; 1,900 ($19) Business and 3,900 ($39) Enterprise per user, pooled at the billing entity |

A single chat session on a premium model costs roughly $0.21; at 20 sessions a day across 20 working days, that's about $84 of AI Credits consumed per month per developer — an estimate that varies with the model and token volume. Only consumption beyond your plan's included credits (or your organization's pooled credits) is billed as additional usage, and only where the paid-usage policy and budgets allow it.

Estimate your own team's exposure with the [Copilot cost calculator](/copilot-cost-calculator).

## Map Your Copilot Workflow

Copilot is an IDE product, not an API, so migration means pointing each workflow at a gateway-backed tool:

| Copilot feature            | Gateway-backed replacement                                                                            |
| -------------------------- | ----------------------------------------------------------------------------------------------------- |
| Copilot Chat               | Any chat-capable agent (DevPass Code, Claude Code, Cline, Continue) with a supported model            |
| Agent mode                 | DevPass Code, Claude Code, Cline, or Aider routed through LLM Gateway                                 |
| Inline completions         | Continue or Cline autocomplete — or keep a Copilot seat just for completions (they're still flat-fee) |
| PR summaries & code review | Your CI calling the gateway's OpenAI-compatible API with any model                                    |
| Copilot CLI                | Codex CLI, DevPass Code, or Claude Code in the terminal                                               |

## Migration Steps

### 1. Get Your LLM Gateway API Key

Sign up at [llmgateway.io/signup](/signup) and create an API key from your dashboard. Pay-as-you-go usage has no token markup — just a flat 5% platform fee on credits, or 0% when you bring your own provider keys. For predictable per-developer pricing, [DevPass](https://devpass.llmgateway.io) plans start at $29/month.

### 2. Pick Your Coding Agent

Each of these takes minutes to set up and works with every model on the gateway:

- **[DevPass Code](/guides/devpass-code)** — open-source terminal agent built for LLM Gateway. One browser login, no API keys to juggle.
- **[Claude Code](/guides/claude-code)** — three environment variables point it at the gateway, and it can run GPT, Gemini, or any other model:

```bash
export ANTHROPIC_BASE_URL=https://api.llmgateway.io
export ANTHROPIC_AUTH_TOKEN=llmgtwy_your_api_key_here
export ANTHROPIC_MODEL=gpt-6-astra  # optional: any model from the catalog

claude
```

- **[Cline](/guides/cline)** — VS Code agent with autocomplete, configured with an OpenAI-compatible endpoint.
- **[Continue](/guides/continue)** — open-source assistant with IDE extensions and a CLI.
- **[Codex CLI](/guides/codex-cli)** — OpenAI's terminal agent, pointed at the gateway.

### 3. Replace CI Code Review

Copilot code review now consumes AI Credits, and it can also consume GitHub Actions minutes when reviews run for unlicensed users. The gateway's API is OpenAI-compatible, so your CI can review diffs with any model:

```bash
curl https://api.llmgateway.io/v1/chat/completions \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-5",
    "messages": [{"role": "user", "content": "Review this diff for bugs:\n..."}]
  }'
```

### 4. Set Budgets Before You Roll Out

This is where the gateway goes further than Copilot, where Business and Enterprise enable paid additional usage by default and an organization budget only alerts unless its hard stop is switched on. In the dashboard, set spend limits per API key, per team, and per member. Requests are rejected once a budget is used up, not just flagged; usage is tallied with a short delay, so a small overspend is possible. Give each team its own budget so a runaway agent burns through one budget, not the company's.

### 5. Watch Caching Cut Your Bill

Prompt caching is automatic. Agentic coding tools resend large context (system prompts, file trees, repo maps) on nearly every request — exactly the traffic caching absorbs. Cost, latency, and cache-hit analytics are broken down per request in the dashboard.

## The Hybrid Setup

Many teams don't drop Copilot entirely — completions are still the best part of the product and still flat-fee:

1. Keep Copilot Free (2,000 completions/month) or a $10 Pro seat for inline completions.
2. Route all chat and agentic work through LLM Gateway with the agent of your choice.
3. Limit spend with team or API key budgets, or put developers on a flat DevPass plan.

You keep the autocomplete experience and swap the unbounded metered part for pass-through token prices with a ceiling you set.

## Full Comparison

See the detailed breakdown on the [LLM Gateway vs GitHub Copilot comparison page](/compare/github-copilot), or the [best GitHub Copilot alternatives in 2026](/blog/github-copilot-alternatives) if you're still weighing options.

## Need Help?

- Estimate your exposure: [Copilot cost calculator](/copilot-cost-calculator)
- Browse available models at [llmgateway.io/models](/models)
- Read the [API documentation](https://docs.llmgateway.io)
- Contact support at contact@llmgateway.io
