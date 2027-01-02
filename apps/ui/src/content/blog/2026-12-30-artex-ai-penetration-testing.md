---
id: "blog-artex-ai-penetration-testing"
slug: "artex-ai-penetration-testing"
date: "2026-12-30"
updatedAt: "2027-01-02"
title: "AI Penetration Testing With Artex at LLM Gateway"
summary: "We tried AI penetration testing with Artex and DeepSeek through LLM Gateway. Here’s what the agents checked, what they reported and why two low-severity observations are still unverified."
categories: ["Engineering"]
faqs:
  - question: "Did Artex confirm any vulnerabilities in LLM Gateway?"
    answer: "No. It rated two observations low severity. Neither has been independently verified."
  - question: "Did the review cover signed-in users?"
    answer: "No. The completed run covered the public API and website without signing in."
---

[Artex](https://github.com/BaaRai/ARTEX) is an open-source, self-hosted tool for AI penetration testing. What interested us was a question we often have about an automated security report: can we see what the software actually returned, or do we have to take the model’s word for it?

Artex can link a finding to the web request and response behind it. That gives us a way to check what the model saw. Deciding whether it matters is a separate question.

## How AI penetration testing works in Artex

Each task has a goal and a scope. The goal describes the question to answer. The scope defines which systems are part of the review.

A planner agent breaks the goal into smaller jobs. Worker agents use tools such as HTTP clients and command-line utilities to carry them out, then report what they observed. The planner uses those results to decide what still needs attention. Artex supports hosted models through OpenAI-compatible and Anthropic APIs, as well as local models through Ollama.

Artex keeps [two linked records](https://github.com/BaaRai/ARTEX/blob/main/docs/ARCHITECTURE.md). One lists the assets it knows about. The other shows what the agents actually tried and what happened. That distinction matters: a page can appear in the inventory even if no worker examined it.

## How we used Artex at LLM Gateway

On December 29, 2026, we ran Artex 0.7.2 with DeepSeek V4.1 Flash 1214 Abliterated through **LLM Gateway**. We used the gateway in two different ways: it handled the agents’ model calls, and its public API was one of the systems under review.

We paused a separate check of our documentation site before it finished. The completed run covered our public API and website without signing in. We can’t draw conclusions from it about what a signed-in user could see or do.

## What Artex reported

Artex flagged two possible instances of information disclosure. It rated both low severity. **Neither has been independently verified.**

To see why that distinction matters, consider a public product page that mentions a software version. A recording can establish that the version appeared on the page. It can’t tell you whether the publisher intended to share it or whether knowing it puts anyone at risk.

For our two observations, the open question is whether the information should have been private. Until we establish that and assess the impact, we have two items to review, not two confirmed vulnerabilities.

## How to review an automated finding

1. **Check coverage.** Separate completed work from paused tasks and systems that only appear in the inventory.
2. **Read the evidence.** Compare the report with the recorded exchange. Keep sensitive material private.
3. **Record the decision.** Ask the system owner what behavior was intended and document the impact before calling it a vulnerability. If a change is needed, track the fix and its rollout separately.

If you find a security issue in LLM Gateway, please [report it privately](https://github.com/theopenco/llmgateway/security/advisories/new).

- [Create an LLM Gateway account](https://llmgateway.io/signup)
- [Read the LLM Gateway documentation](https://docs.llmgateway.io/)
- [Learn how to rotate API keys](/blog/api-key-rotation)
