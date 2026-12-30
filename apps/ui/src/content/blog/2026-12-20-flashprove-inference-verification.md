---
id: "blog-flashprove-inference-verification"
slug: "flashprove-inference-verification"
date: "2026-12-20"
title: "What FlashProve Inference Verification Can Tell You"
summary: "A model ID tells you what you requested. FlashProve inference verification checks whether a group of replies is consistent with a reference checkpoint. Here’s how the Airside research preview works and where the evidence stops."
categories: ["Engineering", "Product"]
faqs:
  - question: "Can FlashProve identify the exact model behind an API?"
    answer: "No. It proves a bound on how far replies diverge from a committed reference. Similar models, including different quantizations, can pass the same check."
  - question: "Does Airside use customer prompts for inference proofs?"
    answer: "No. The preview sends separate, marked synthetic probes. It does not sample customer conversations or wait for proofs on customer requests."
  - question: "What happens if a provider misses a proof?"
    answer: "Fleet distinguishes an unavailable or late proof from a high divergence score. Neither result automatically changes routing."
image:
  src: "/blog/flashprove-inference-verification.png"
  alt: "A mint glass lens compares a glowing fingerprint with the pattern on a processor"
  width: 1536
  height: 1024
---

Suppose you update an inference server. It still returns the right model ID, streams tokens and calls tools. But your coding benchmark drops. Did you load a different checkpoint, or did the new engine change how the same weights behave?

**LLM Gateway** is testing FlashProve inference verification in Airside to give providers a second place to look. It asks a narrower question than “Which model ran?”: would a particular reference model plausibly have produced these replies?

## How FlashProve inference verification works

First, agree on a reference. A checkpoint is a particular set of model weights. A commitment fixes those weights ahead of the check. The gateway operator needs an independent reason to trust the link between the two. If the server can choose both the reference and the answer, a passing result tells you little.

Airside then sends a group of synthetic prompts to the enrolled endpoint. The gateway chooses a fresh seed for every probe and records the input and output token IDs for the check. It uses greedy decoding so the model picks its highest-scoring next token.

After answering, the provider processes the prompts and replies together in a forward pass. Now that all the tokens are known, the provider can check the choices in parallel. [FlashProve](https://www.anthropic.com/research/progress-on-flashprove) produces a cryptographic proof about how far the replies diverge from the reference.

Our worker checks that proof against **the tokens we sent and received**, using a verifier key and commitments fixed independently of the response. A provider returning a model name or a field that says “passed” gets no credit for either.

## Read the result before drawing conclusions

In **Airside → Fleet**, expand **Inference proof** on an enrolled listing. Compare the latest result with the number of groups that passed against the same reference over the past 24 hours.

| What you see                      | What to check first                                                                          |
| --------------------------------- | -------------------------------------------------------------------------------------------- |
| Consistent                        | Confirm the checkpoint revision is the one you intended to deploy.                           |
| Outside limits or high divergence | Compare the serving configuration, tokenizer, stop tokens and checkpoint with the reference. |
| Proof rejected                    | Check that the proof and receipts cover the right requests in the right order.               |
| Timed out or unavailable          | Check delivery and verifier availability before investigating the model.                     |

A proof can be mathematically valid even when the replies score poorly. Conversely, [the researchers found](https://github.com/anthropics/FlashProve/blob/c0b901329435f3060a9b98720529ef1d5575ae69/guide/scores.md) that a lower-precision model could often pass on English text. A pass cannot settle a dispute about quantization.

There’s another limit: providers can recognize these probes. A check on marked requests tells you nothing definitive about a particular customer conversation. That’s why the research preview runs separately from preflight and does not award a certification or change routing.

## Explore the preview

- **[Read the Fleet guide](https://docs.llmgateway.io/learn/airside-fleet#inference-proofs)** for the status definitions.
- **[Open Airside](https://airside.llmgateway.io/dashboard/fleet)** to inspect an enrolled listing.
- **[See the release notes](/changelog/airside-inference-proofs)** for availability.
