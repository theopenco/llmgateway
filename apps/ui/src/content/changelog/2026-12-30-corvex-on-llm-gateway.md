---
id: "155"
slug: "corvex-on-llm-gateway"
date: "2026-12-30"
title: "Corvex Joins LLM Gateway"
summary: "Corvex serves open-weight models from its own US GPUs, with SOC 2 Type II, HIPAA and zero data retention. Pin it with the corvex-ai/ prefix and keep your API key."
tags: ["llmgateway", "airside"]
image:
  src: "/changelog/corvex-on-llm-gateway.jpg"
  alt: "The LLM Gateway and Corvex logos side by side above the headline Corvex is live on LLM Gateway, with labels for SOC 2 Type II, HIPAA, zero data retention and US GPUs"
  width: 2400
  height: 1260
  useAsSocialCard: true
---

An open-weight model is easy to pick and hard to get through a security review. The reviewer wants to know who runs the GPUs, what gets stored and which audits back that up. **Corvex** is now a provider on LLM Gateway, and it has those answers ready.

## Bring these to your security review

| Question                  | Corvex                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------- |
| Which audit?              | **SOC 2 Type II**                                                                     |
| Can it support HIPAA?     | **Yes.** Business Associate Agreements (BAAs) are available from Corvex               |
| What does it keep?        | **Zero data retention.** By default, prompts and completions are not logged or stored |
| Does it train on my data? | **No**                                                                                |
| Where does it run?        | On GPUs that Corvex owns and manages in the United States                             |

Corvex states these on its Airside profile, and its controls and audits are in its [Trust Center](https://trust.corvex.ai). A BAA with Corvex covers Corvex, so [talk to us](https://llmgateway.io/enterprise#contact) before you send protected health information through LLM Gateway.

## Send a request to Corvex

Your endpoint and API key stay the same. Copy a model ID from the [Corvex provider page](https://llmgateway.io/providers/corvex-ai) and put `corvex-ai/` in front of it:

```bash
curl https://api.llmgateway.io/v1/chat/completions \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -H "X-No-Fallback: true" \
  -d '{
    "model": "corvex-ai/<model-id>",
    "messages": [{ "role": "user", "content": "Summarize this contract." }]
  }'
```

- **Keep `X-No-Fallback: true`** when compliance is the reason you picked Corvex. The request goes to Corvex or fails. Without the header, another provider can serve it when Corvex can't.
- **Use the bare model ID** to let Corvex compete with the model's other providers on price, uptime, throughput and latency. DevPass plans always work this way: pinning a provider needs a pay-as-you-go key.
- **Set it once for everyone.** On the **Enterprise plan**, a [compliance policy](https://docs.llmgateway.io/features/compliance) can require SOC 2 Type 2 or no training on prompts. The gateway blocks any request it can't place with a provider that meets it.

## Listed through Airside

Corvex registered its models and filed its own prices in [Airside](https://airside.llmgateway.io), the console where inference providers list themselves. If you run inference, you can do the same.

---

**[Provider-specific routing →](https://docs.llmgateway.io/features/routing#provider-specific-routing)** | **[Meet Corvex →](https://llmgateway.io/partners/corvex)**
