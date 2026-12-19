# LLM Gateway — Pricing

Last updated: 2026-12-15

> One OpenAI-compatible API for the models and providers in the live catalogue. Per-token prices match each provider's published rates; LLM Gateway charges a flat 5% platform fee when you buy credits. Bringing your own provider keys is free, and self-hosting is free under AGPLv3.

## Managed cloud — pay-as-you-go credits

- Price: $0 subscription. Prepaid credits, $10 minimum / $5,000 maximum per top-up.
- Platform fee: 5% on credit purchases. Direct top-ups with non-US cards add 1.5%. Hosted Stripe Checkout does not add that card fee.
- Token pricing: provider list rates per token — no markup on tokens. Live per-model prices: https://llmgateway.io/models
- Image pricing: provider rates, per image or per image token depending on the model. Lowest live price of one image per model: https://llmgateway.io/products/image-generation
- Includes: access to the live model catalogue, automatic failover, response caching, usage analytics, and cost tracking.

## Bring Your Own Keys (BYOK)

- Price: free. Your provider bills you directly at its own rates.
- Platform fee: none — the 5% fee applies only to credit purchases.

## Self-hosted

- Price: free and open source (AGPLv3): https://github.com/theopenco/llmgateway

## Enterprise

- Price: custom. Enterprise Cloud includes volume discounts, custom routing and a 99.9% uptime SLA. Optional full request and response storage costs $0.01 per million tokens.
- Details: https://llmgateway.io/enterprise — contact contact@llmgateway.io
- Committed use: for an organization that buys credits every month, the same usage on an Enterprise Cloud contract with volume discounts on the platform fee, invoicing options and a contractual SLA. It starts with the 30-Day Production Pilot: https://llmgateway.io/enterprise#committed-use

## Refunds

- Organization owners can refund their latest eligible purchase in Billing within 14 days if less than 10% of the credits or allowance have been used. A full plan refund requests cancellation. Check the subscription status after the refund.
- Applies to credit top-ups, DevPass plan payments, and Lounge memberships. DevPass Reset Passes: within 7 days, while the pass is unused.

## Related products

- DevPass — flat-price dev plans for AI coding tools: Lite $29/month ($58 model usage included), Pro $79/month ($158 included), Max $179/month ($358 included). Full plan details: https://devpass.llmgateway.io/pricing.md
- Lounge — consumer AI chat memberships, billed monthly: Starter $9, Plus $19, Pro $49. https://lounge.llmgateway.io

## Notes

- The API is OpenAI-compatible: point your existing SDK at the gateway base URL.
- Creating an account is free. Check the [model directory](https://llmgateway.io/models) for available models and current rates.
- Human-readable pricing page: https://llmgateway.io/pricing
