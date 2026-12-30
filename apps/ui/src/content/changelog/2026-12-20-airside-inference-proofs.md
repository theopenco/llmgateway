---
id: "142"
slug: "airside-inference-proofs"
date: "2026-12-20"
title: "Inference Proofs in Airside"
summary: "Providers in the FlashProve research preview can compare synthetic replies with a reference checkpoint and see the last 24 hours of checks in Fleet."
tags: ["airside"]
image:
  src: "/changelog/airside-inference-proofs.png"
  alt: "A glass airplane passes through two glowing inspection gates on a circuit board"
  width: 1536
  height: 1024
---

An endpoint can pass every API check and still behave differently from the model on its listing. **Inference proofs** give participating providers a separate check in Airside, using synthetic requests rather than customer prompts.

## Read a result in Fleet

Expand **Inference proof** on an enrolled listing to see the reference checkpoint, its commitment, the latest group of probes, time to proof and how many groups passed in the past 24 hours.

**Consistent** means the group's replies fit the reference within FlashProve's limits. A late proof, a rejected proof and a high divergence score show up separately. None of these results changes routing or certifies the exact model behind a customer request.

---

**[Read the Fleet docs →](https://docs.llmgateway.io/learn/airside-fleet#inference-proofs)** | **[How we check inference →](https://llmgateway.io/blog/flashprove-inference-verification)**
