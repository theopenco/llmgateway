---
id: use-case-healthcare
slug: healthcare
date: 2026-11-20
title: LLM gateway for healthcare
metaTitle: "LLM Gateway for Healthcare — Control Where Patient Data Goes"
description: "An LLM gateway for healthcare teams: restrict which providers receive requests, redact sensitive data with guardrails, control payload retention, and self-host the gateway in your own infrastructure."
headline: "Decide which providers can receive a request, and what data is allowed to leave."
summary: "Provider compliance policies, guardrails, retention controls, audit logs, and a self-hostable core for teams handling sensitive health data."
benefits:
  - title: Restrict routing to approved providers
    description: "Provider compliance policies on the Enterprise plan limit routing to providers that meet the requirements you set, and fail closed when none do."
  - title: Redact before data leaves
    description: "Enterprise guardrails can detect and redact personal data in a prompt before the request reaches a model provider."
  - title: Control what the gateway stores
    description: "The gateway stores request metadata by default, not prompts or completions. Full payload retention is an Enterprise setting."
  - title: Run it in your own infrastructure
    description: "The AGPLv3 core can be self-hosted, so requests pass through infrastructure you operate."
  - title: See a provider's declared HIPAA status
    description: "When a provider has stated its HIPAA status, its page shows it next to SOC 2, ISO 27001, GDPR, training, logging and retention."
  - title: Pick the model per task
    description: "A frontier model for a long record, a small one for every message. The healthcare models page compares price and context size."
faqs:
  - question: Is LLM Gateway HIPAA compliant?
    answer: "LLM Gateway holds a SOC 2 Type II report. It does not by itself make an application HIPAA compliant: you remain responsible for your agreements with each model provider and for how protected health information is handled. Contact us to discuss enterprise terms for your use case."
  - question: How do I know whether a provider supports HIPAA workloads?
    answer: "Each provider page has a Data & Privacy panel. When a provider has declared its HIPAA status it appears there, next to SOC 2, ISO 27001 and GDPR. The entry is the provider's own statement: confirm it, and sign a business associate agreement with the provider, before you send protected health information."
  - question: Can we control which model providers receive our requests?
    answer: "Yes. Provider compliance policies, available on the Enterprise plan, restrict routing to providers that meet the requirements you choose. If no provider qualifies, the request is rejected instead of being sent elsewhere."
  - question: Can sensitive data be removed from prompts automatically?
    answer: "Guardrails on the Enterprise plan can detect personal data in a request and block or redact it before the request reaches a provider."
  - question: Does the gateway store prompts and responses?
    answer: "By default it stores request metadata such as model, tokens, cost and latency, not prompts or completions. Full payload retention is an Enterprise setting. Responses API state is kept for 30 days unless a request sends store: false. The open-source core can be self-hosted so the gateway and its logs run in your own infrastructure; each request still goes to the model provider it is routed to, unless that model also runs in your environment."
---

## Sensitive data needs a controlled path to the model

Healthcare teams want what LLMs offer: summarizing notes, drafting messages, answering questions over documents. The obstacle is control. Each provider has different retention terms, and a direct integration gives every developer the ability to send any data to any model.

An **LLM gateway for healthcare** puts one control point in front of every model. **LLM Gateway** lets you decide which providers are allowed, what is redacted, and what is stored.

## Restrict which providers can be used

[Provider compliance policies](https://docs.llmgateway.io/features/compliance) are available on the **Enterprise plan**. You set requirements, and routing is limited to providers that meet them. When none qualify, the request is rejected.

## Redact before the request leaves

[Guardrails](https://docs.llmgateway.io/features/guardrails), also on the **Enterprise plan**, inspect prompts for personal data and can block or redact matches before a provider sees them.

## Check a provider before you approve it

Every [provider page](/providers) has a Data & Privacy panel: whether the provider trains on API data, whether it logs prompts, how long it retains them, and the certifications it holds. Providers can now declare their **HIPAA** status there as well, alongside SOC 2, ISO 27001 and GDPR. It is the provider's own statement, so treat it as the start of your vendor review, not the end of it.

## Pick the model for the task

A long patient record needs a strong reasoning model with a large context window. A reply to a scheduling question does not. The [healthcare models page](/models/healthcare) lists both kinds with live prices, and switching between them is a change of model string. See [clinical documentation](/use-cases/clinical-documentation) and [life sciences research](/use-cases/life-sciences-research) for worked examples.

## Control retention and keep an audit trail

By default the gateway stores request metadata, not prompts or completions. Full payload retention is an **Enterprise** setting, and Responses API state is kept for 30 days unless a request sends `store: false`; see [data retention](https://docs.llmgateway.io/features/data-retention). Audit logs on the **Enterprise plan** record configuration and access changes for review.

## Self-host the gateway

The core gateway is open source under AGPLv3 and can run in your own infrastructure, so the gateway and its logs stay there. Each request still goes to the model provider it is routed to; data stays inside only when the model runs in your environment too.

## What the gateway does not do

LLM Gateway is infrastructure, not a compliance certification for your product. Your agreements with model providers, and how you handle protected health information, remain your responsibility. LLM Gateway itself holds a [SOC 2 Type II report](/blog/soc2-type-ii).

- **[Talk to us about Enterprise](https://llmgateway.io/enterprise)**
- **[Read the compliance checklist](/blog/llm-compliance-checklist)**
- **[Read the docs](https://docs.llmgateway.io/features/compliance)**
