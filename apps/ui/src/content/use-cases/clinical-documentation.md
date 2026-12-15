---
id: use-case-clinical-documentation
slug: clinical-documentation
date: 2026-12-03
title: AI clinical documentation
metaTitle: "AI Clinical Documentation — Notes, Summaries and Coding on One API"
description: "Build AI clinical documentation on one API: visit-note drafts, record summaries, coding suggestions and patient messages, each routed to the model that fits, with provider restrictions, redaction and retention controls."
headline: "Draft the note, summarize the record and suggest the codes on one API, with a say in which providers ever see the text."
summary: "Route note drafting, record summaries, coding suggestions and patient messages to the right model, and control which providers receive them."
benefits:
  - title: One model per job
    description: "A frontier model for a 200-page record, a small fast one for every visit note. Changing models is a change of model string."
  - title: Structured output for coding
    description: "Ask for JSON that matches your schema, so suggested codes and extracted fields land in your system without parsing prose."
  - title: Limit which providers are used
    description: "Provider compliance policies on the Enterprise plan restrict routing to providers that meet your requirements, and fail closed."
  - title: Cost per workflow
    description: "Give the scribe, the summarizer and the coding assistant separate API keys and see tokens, latency and cost for each."
faqs:
  - question: What is AI clinical documentation?
    answer: "It is the use of language models to draft or structure the written record of care: turning a visit transcript into a note, summarizing a long chart before an appointment, suggesting billing codes from a note, or drafting a reply to a patient message. A clinician reviews and signs the result."
  - question: Which model should I use for clinical notes?
    answer: "Use a small, fast model for routine note drafts and patient messages, where volume is high and latency matters, and a frontier reasoning model with a large context window for summarizing long records. The healthcare models page lists both with live prices and context sizes."
  - question: Can I send protected health information through LLM Gateway?
    answer: "Not without talking to us first. LLM Gateway holds a SOC 2 Type II report and does not by itself make an application HIPAA compliant. You need the right agreements with us and with every model provider that receives the data. Provider pages show each provider's declared HIPAA status, and the open-source core can be self-hosted, together with a model you run yourself, when data must stay in your environment."
  - question: Can the output be trusted without review?
    answer: "No. Models omit details and state things that were never said. Treat every draft as a draft: show the source next to it, keep a clinician sign-off step, and log what was generated."
---

## Documentation is the work nobody trained for

Clinicians spend a large part of the day writing: visit notes, referral letters, discharge summaries, replies to patient messages, and the codes that turn a visit into a claim. **AI clinical documentation** moves the first draft to a model and leaves the judgment with the clinician.

The hard part is not the prompt. It is that each of those jobs wants a different model, and that every one of them touches data you cannot send just anywhere. **LLM Gateway** gives you one endpoint for the models and one place to decide which providers are allowed.

## Match the model to the job

| Job                               | What it needs                            | Kind of model            |
| --------------------------------- | ---------------------------------------- | ------------------------ |
| Visit note from a transcript      | Low latency, low cost, consistent format | Small, fast model        |
| Summary of a long chart           | Large context window, careful reasoning  | Frontier reasoning model |
| Coding suggestions from a note    | Structured output, a low error rate      | Mid-size model with JSON |
| Reply to a patient message        | Plain language, low cost                 | Small, fast model        |
| Inference inside your environment | Open weights you can host                | Open-weight model        |

The [healthcare models page](/models/healthcare) lists models for each row with live prices and context sizes.

## Ask for structure, not prose

For coding suggestions and field extraction, request JSON that matches a schema so the result goes straight into your system. The example uses a synthetic note.

```bash
curl https://api.llmgateway.io/v1/chat/completions \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-5.4-mini",
    "messages": [
      {"role": "system", "content": "Extract the fields from the visit note. Use null when the note does not state a value. Do not infer."},
      {"role": "user", "content": "Synthetic note: 54-year-old with two weeks of exertional chest tightness, relieved by rest. BP 148/92. Plan: ECG today, start low-dose aspirin, cardiology referral."}
    ],
    "response_format": {
      "type": "json_schema",
      "json_schema": {
        "name": "visit_fields",
        "schema": {
          "type": "object",
          "properties": {
            "chief_complaint": {"type": ["string", "null"]},
            "blood_pressure": {"type": ["string", "null"]},
            "orders": {"type": "array", "items": {"type": "string"}},
            "referrals": {"type": "array", "items": {"type": "string"}}
          },
          "required": ["chief_complaint", "blood_pressure", "orders", "referrals"]
        }
      }
    }
  }'
```

## Decide where the text may go

- **Check the provider.** Each [provider page](/providers) shows whether the provider trains on API data, logs prompts, how long it retains them, and the certifications it holds or declares, including HIPAA where the provider states it.
- **Enforce the decision.** [Provider compliance policies](https://docs.llmgateway.io/features/compliance), on the **Enterprise plan**, restrict routing by certification, data policy, headquarters country, and provider allow and deny lists. When no provider qualifies, the request is rejected. HIPAA status is shown for your review and is not a routing requirement, so use the provider allow list to limit routing to the providers you have approved.
- **Redact first.** [Guardrails](https://docs.llmgateway.io/features/guardrails), on the **Enterprise plan**, can detect and redact personal data before a request leaves.
- **Know what is stored.** By default the gateway stores request metadata, not prompts or completions; full payload retention is an **Enterprise** setting. Responses API state is kept for 30 days unless you send `store: false`. See [data retention](https://docs.llmgateway.io/features/data-retention).
- **Self-host.** The AGPLv3 core runs in your own infrastructure, so the gateway and its logs stay there. A request still goes to the provider that serves the model, so pair it with a model you host when data must not leave.

## Keep the clinician in the loop

A draft is a draft. Show the source next to the generated text, require a sign-off, and measure how often drafts are edited. LLM Gateway is infrastructure, not a medical device and not a compliance certification for your product. See the [healthcare use case](/use-cases/healthcare) for what the gateway does and does not cover.

- **[Compare healthcare models](/models/healthcare)**
- **[Talk to us about Enterprise](https://llmgateway.io/enterprise)**
- **[Read the compliance docs](https://docs.llmgateway.io/features/compliance)**
