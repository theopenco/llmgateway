---
id: "132"
slug: "airside-hipaa-healthcare"
date: "2026-12-05"
title: "HIPAA Status, Healthcare Pages and Post-Quantum Checks"
summary: "Airside carriers can declare their HIPAA status, and it shows on their public provider page and in Airworthy certification. New healthcare model and use-case pages help teams compare models and provider data policies, and every carrier verification run now checks for post-quantum TLS."
tags: ["airside", "llmgateway"]
image:
  src: "/changelog/airside-hipaa-healthcare.png"
  alt: "A glowing shield with a medical cross on a circuit board chip, surrounded by a stethoscope, a clipboard, a lattice lock and a server on small pedestals"
  width: 1536
  height: 1024
---

Healthcare teams evaluating a model provider ask the same first question: does it support HIPAA workloads? Provider pages answered with GDPR, SOC 2 and ISO 27001, and left that one out. **HIPAA status** is now part of a provider's data policy, and Airside carriers can declare it.

## HIPAA Status on Provider Profiles

On **Brand & profile** in [Airside](https://airside.llmgateway.io), carriers set **HIPAA compliant** to Yes, No or Not stated, next to GDPR, SOC 2 and ISO 27001.

- The public provider page shows the status in its **Data & Privacy** panel when a provider has stated it. Providers that never declared it show no row instead of "Unknown".
- The legal providers table, provider preview images and partner trust chips show it too.
- HIPAA is an attestable claim in **Airworthy** certification. Existing certificates stay valid until the carrier declares a status, then drift like any other changed claim.

The status is the provider's own statement and is display only: it does not change routing. Confirm it, and sign a business associate agreement with the provider, before sending protected health information.

## Healthcare Pages

| Page                                                                             | What it covers                                                     |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [Best models for healthcare](https://llmgateway.io/models/healthcare)            | Frontier, small and open-weight models by price and context window |
| [Healthcare](https://llmgateway.io/use-cases/healthcare)                         | Compliance policies, guardrails, retention and self-hosting        |
| [Clinical documentation](https://llmgateway.io/use-cases/clinical-documentation) | Note drafting, record summaries, coding suggestions                |
| [Life sciences research](https://llmgateway.io/use-cases/life-sciences-research) | Literature, data extraction and analysis code                      |

## Post-Quantum TLS Check for Carriers

Every carrier verification run now ends with a **post-quantum TLS** check. It handshakes the endpoint the gateway will call, offering only the hybrid `X25519MLKEM768` key exchange on TLS 1.3. OpenSSL 3.5 or later and many CDNs and cloud load balancers already accept it.

For now an endpoint without it gets a warning and can still list. The check will later become a requirement for new listings, widened claims and relists, so carriers have time to upgrade. The [post-quantum encryption post](/blog/post-quantum-encryption) explains why.

---

**[Airside docs →](https://docs.llmgateway.io/features/airside)** | **[Healthcare models →](https://llmgateway.io/models/healthcare)**
