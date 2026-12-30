---
id: "blog-llm-model-fallback"
slug: "llm-model-fallback"
date: "2026-12-28"
title: "LLM Model Fallback Without Surprise Retries"
summary: "Set up LLM model fallback for chat completions. Choose the backup order, cap token rates and see why a timeout, a 429 and a broken stream need different handling."
categories: ["Engineering", "Guides"]
faqs:
  - question: "Does a 429 trigger model fallback?"
    answer: "No. A rate limit stops the chain. Back off rather than sending the same work to a second model."
  - question: "Can a fallback model finish a partial stream?"
    answer: "No. Once output or reasoning begins, the gateway won’t start a second model. Keep the partial answer and let the caller decide whether to try again."
  - question: "Can I use the models field on the Responses API?"
    answer: "No. Ordered model fallback is available on direct chat completions requests with messages."
image:
  src: "/blog/llm-model-fallback.png"
  alt: "A glowing aqueduct with a second channel and a small pressure gauge"
  width: 1536
  height: 1024
  useAsSocialCard: true
---

A support ticket arrives. Your app needs a title, and the first model times out. Trying a second model makes sense. Now imagine the first model has already streamed half a title. Starting over could leave the user looking at two answers spliced together.

That boundary matters when you set up LLM model fallback. **LLM Gateway** can try a different provider for the same model, then move to a model you chose. You decide what counts as an acceptable substitute before the outage.

## Put LLM model fallback in the request

Start with an easy task to evaluate. For a ticket title, you might require one line, at most eight words and no invented diagnosis. Run the same examples against each candidate on its own. A model that answers reliably but adds a diagnosis is a poor backup.

Once both pass, send the order to the chat completions endpoint:

```bash
curl -fsS https://api.llmgateway.io/v1/chat/completions \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-v4-flash",
    "models": ["glm-4.7"],
    "messages": [{
      "role": "user",
      "content": "Write a ticket title in eight words or fewer. State only the symptom: search times out after I filter by date."
    }]
  }' | jq '{title: .choices[0].message.content, model: .metadata.used_model, provider: .metadata.used_provider}'
```

The singular `model` goes first. You can also put the whole order in `models`. Either way the limit is three distinct IDs, including any provider prefixes. Use `messages`; prompt references and web search can’t be combined with a chain.

## Walk through the failure before you ship

Suppose the primary model has two eligible providers. The first times out. The second gets the same request. What happens next depends on the second attempt:

| Last attempt on the primary                   | What happens next                                                       |
| --------------------------------------------- | ----------------------------------------------------------------------- |
| Connection fails before the response starts   | The backup model can run.                                               |
| Stream closes after only keepalives           | The backup model can run.                                               |
| Rate limit, exhausted budget or content block | The chain stops. Handle the cause.                                      |
| Stream closes after a reasoning or text delta | The chain stops. Keep the partial output separate from any new attempt. |

Each model has to pass the project’s access, residency and spending checks. A chain shares a deadline and a ceiling of 24 upstream attempts across credentials, providers and models. A long client retry loop around it can multiply the work. Check the [routing rules](https://docs.llmgateway.io/features/routing#ordered-model-fallback) before adding one.

## Use a price ceiling for cost and a preference for speed

Suppose your team would accept a slower answer, but not a higher token rate. Add these fields to the same JSON body:

```json
{
  "max_price": { "input": 0.000001, "output": 0.000005 },
  "preferred_max_latency": 2,
  "preferred_min_throughput": 40
}
```

`max_price` is in USD **per token**. Divide the per-million price you’re willing to pay by one million. The gateway checks fixed catalogue rates before discounts, including applicable cache and modality rates. It excludes unknown and tiered rates. This filters catalogue rates. It doesn’t cap the number of tokens, separate fees or what a provider bills directly on your own key.

Test each model with the ceiling on its own. If the primary has no eligible route within the ceiling, the gateway returns `400`. Putting a cheaper backup second won’t help.

The other two fields favor routes whose recent averages meet both targets: two seconds to the first token and 40 output tokens per second. Missing a target doesn’t start a retry. If none qualify, normal ranking applies. Leave both fields out on coding plans.

## Check who answered

Log the serving model and provider from the response, not just the ID you sent. For a stream, read the final usage chunk. The serving model’s rate applies. In Activity, failed attempts link to the serving request, so you can tell a provider switch from a model switch.

One detail for benchmarks: chains skip the gateway’s response cache. Compare like with like before attributing a latency difference to the backup model.

---

- **[Try LLM Gateway free](/signup)**
- **[Read the routing reference](https://docs.llmgateway.io/features/routing)**
- **[Set a project budget](/blog/llm-budget-limits)**
