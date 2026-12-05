---
id: "blog-hipaa-compliant-llm"
slug: "hipaa-compliant-llm"
date: "2026-12-05"
title: "HIPAA-Compliant LLM Use: How to Vet Model Providers"
summary: "No model is HIPAA compliant on its own. A HIPAA-compliant LLM setup depends on which provider serves the request, the agreement you have with it, and what reaches it. Here is a practical checklist for vetting providers, and how LLM Gateway's provider HIPAA status, compliance policies and guardrails fit in."
categories: ["Guides"]
faqs:
  - question: "Is there a HIPAA-compliant LLM?"
    answer: "HIPAA applies to how protected health information is handled, not to a model. A setup can be HIPAA compliant when the provider that processes the data supports HIPAA workloads, you have a business associate agreement (BAA) with it and the right agreements with any gateway in the path, and your own controls limit what is sent and stored. The same model can be fine on one provider and not on another."
  - question: "Is LLM Gateway HIPAA compliant?"
    answer: "LLM Gateway holds a SOC 2 Type II report. It does not by itself make an application HIPAA compliant: you remain responsible for your agreements with each model provider and for how protected health information is handled. Contact sales to discuss enterprise terms for your use case."
  - question: "How do I see whether a provider supports HIPAA workloads?"
    answer: "Each provider page on llmgateway.io has a Data & Privacy panel. When a provider has declared its HIPAA status, it appears there next to SOC 2, ISO 27001 and GDPR. It is the provider's own statement, so confirm it and sign a BAA with the provider before sending protected health information."
  - question: "Can I stop protected health information from reaching a provider?"
    answer: "Partly. On the Enterprise plan, guardrails detect personal data that follows known patterns, such as email addresses and phone numbers, and block or redact it before the request reaches a provider. They do not recognize every form of PHI, such as a patient name next to a diagnosis, so they reduce exposure rather than guarantee it. Provider compliance policies limit routing to providers that meet the requirements you set."
image:
  src: "/blog/hipaa-compliant-llm.png"
  alt: "HIPAA-compliant LLM concept: a glowing shield with a medical cross on a circuit board chip, surrounded by a stethoscope, clipboard, padlock and server icons"
  width: 1536
  height: 1024
---

Healthcare teams have more use for language models than almost anyone: drafting clinical notes, summarizing a year of records before a visit, suggesting billing codes, answering patient messages. And they get the same question from compliance every time: is this model HIPAA compliant?

The honest answer is that the question is slightly wrong. A **HIPAA-compliant LLM** setup is not a property of the model. It depends on which provider serves the request, what agreement you have with that provider, and what data actually reaches it. This post is a practical checklist for vetting providers, and an explanation of where **LLM Gateway** helps. It is not legal advice; your privacy officer and counsel make the final call.

## Why the model is the wrong unit

The same open-weight model can run on a dozen inference providers. One may sign a business associate agreement (BAA), keep nothing and run in audited infrastructure. Another may log prompts for 30 days and have no BAA program at all. Under HIPAA, what matters is the second half of that sentence: who receives protected health information (PHI), under what contract, and how they handle it.

That is also why a model gateway matters. In a direct integration, every developer decides where data goes by picking an SDK. Behind a gateway, routing is a policy you can set, review and prove.

## A checklist for vetting an LLM provider

Before any PHI reaches a provider, you want a clear answer to each of these:

| Question                                         | Why it matters                                          |
| ------------------------------------------------ | ------------------------------------------------------- |
| Will the provider sign a BAA?                    | Required before a business associate receives PHI       |
| Do you have agreements with every hop?           | A gateway in the path needs the right terms too         |
| Does it state its HIPAA status?                  | A starting point for review, not a substitute for a BAA |
| Does it train on API data?                       | PHI must not end up in someone else's training set      |
| Does it log prompts, and for how long?           | Retained data is data that can leak or be subpoenaed    |
| Which certifications does it hold?               | SOC 2 Type II or ISO 27001 show audited controls        |
| Where is it headquartered and where does it run? | Affects which laws apply to the data                    |

## See a provider's HIPAA status

Every [provider page](https://llmgateway.io/providers) on LLM Gateway has a **Data & Privacy** panel: training on API data, prompt logging, retention, and certifications. Providers can now declare their **HIPAA status** there as well, next to SOC 2, ISO 27001 and GDPR. Providers that list themselves through [Airside](https://airside.llmgateway.io) set it on their profile, and it is an attestable claim in Airworthy certification.

Treat the status as the start of your review. It is the provider's own statement. Confirm it with the provider and sign a BAA before sending PHI.

## Control routing, redaction and retention

Vetting providers is half the job. The other half is making sure requests only go where you approved, with only the data you intended.

- **Restrict routing.** [Provider compliance policies](https://docs.llmgateway.io/features/compliance) limit routing to providers that meet the requirements you set: zero data retention, no training on prompts, SOC 2 Type II, ISO 27001, headquarters country, or an explicit provider list. Every requirement is fail-closed. If no approved provider can serve a request, it is rejected instead of sent somewhere else.
- **Redact before data leaves.** [Guardrails](https://docs.llmgateway.io/features/guardrails) detect personal data that follows known patterns and block or redact it before a provider sees it. Pattern matching does not catch every form of PHI, so treat it as a safety net, not the control that makes sending PHI safe.
- **Store less.** By default the gateway stores request metadata such as model, tokens, cost and latency, not prompts or completions. Full payload retention is an Enterprise setting you turn on deliberately.
- **Run it yourself.** The AGPLv3 core can be self-hosted, so the gateway and its logs run in your infrastructure. Each request still goes to the provider that serves the model.
- **Keep a record.** Audit logs record administrative actions such as API key changes and organization setting updates. Check that the actions your review depends on are covered.

Compliance policies, guardrails and audit logs are part of the **Enterprise plan**. Before sending PHI through LLM Gateway, [talk to us](https://llmgateway.io/enterprise) about the agreements your use case needs.

## Pick the model per task

Once the provider question is settled, model choice becomes a cost and quality question. A frontier model with a long context window is worth it for summarizing a full record or reviewing literature. Drafting patient messages or structuring notes at volume is better served by a small, fast model. The [healthcare models page](https://llmgateway.io/models/healthcare) compares both by price and context size, with links to each provider's data policy, and the [clinical documentation](https://llmgateway.io/use-cases/clinical-documentation) page shows how the pieces fit for note drafting and coding.

Whatever the model, keep a clinician in the loop. A language model is not a medical device, and its output is not medical advice.

## Build healthcare AI with control

- **[Talk to us about Enterprise](https://llmgateway.io/enterprise)**
- **[LLM Gateway for healthcare](https://llmgateway.io/use-cases/healthcare)**
- **[LLM compliance checklist](/blog/llm-compliance-checklist)**
