---
id: "133"
slug: "enterprise-feature-licensing"
date: "2026-12-05"
title: "Enterprise Plans by Feature, Dual-Signed Licenses"
summary: "Enterprise agreements and self-hosted licenses now list the features they include, such as SSO, audit logs, guardrails and data streams, and the billing page shows each organization what it can use. New self-hosted licenses are signed with both Ed25519 and the post-quantum ML-DSA-65."
tags: ["llmgateway"]
image:
  src: "/changelog/enterprise-feature-licensing.png"
  alt: "A glowing certificate with two wax seals on a circuit board chip, surrounded by toggle switches, a shield, a key and a building on small pedestals"
  width: 1536
  height: 1024
---

Enterprise used to be all or nothing: a team that only needed SSO and audit logs got guardrails, data streams and every other Enterprise feature switched on with it. **Per-feature Enterprise access** lets an agreement cover exactly what a team bought.

## Features per Agreement

Each Enterprise agreement now lists the features it includes. On the hosted product, the **Enterprise plan** section of the billing page shows the features your organization can use, the ones it does not have with a contact-sales link, and its limits. A feature outside the agreement shows a contact-sales card where it would appear.

## Self-Hosted Licenses List Features Too

Self-hosted licenses carry the same list. A feature the license does not include stays locked, and a white-label operator can restrict an organization further from the admin dashboard but cannot grant a feature the license leaves out. Licenses issued before features were listed keep every Enterprise feature that existed at the time, so nothing changes for current deployments. Settings already saved stay in effect when a feature is removed from a self-hosted license: an organization that retains full payloads keeps retaining them until you switch retention back to metadata only.

```bash
LLMGATEWAY_ENTERPRISE_LICENSE=your-signed-license
```

## Dual-Signed Licenses

Licenses are verified offline against public keys in the official images. A quantum computer could forge the Ed25519 signature they used, so licenses issued from December 2026 carry two signatures over the same content: Ed25519 and ML-DSA-65, the lattice signature NIST standardized as FIPS 204. Both must verify, and the pinned public key decides the algorithm, so a dual-signed key cannot be downgraded to its Ed25519 half.

Ed25519-only licenses keep working through their expiry, but stop on January 1, 2028 if that comes first. If yours runs past that date, ask sales for a replacement. The [post-quantum encryption post](/blog/post-quantum-encryption) covers the rest of the move, including `UPSTREAM_TLS_POST_QUANTUM_ONLY` for self-hosted gateways.

---

**[Enterprise licensing docs →](https://docs.llmgateway.io/self-host/enterprise-license)** | **[Talk to sales →](https://llmgateway.io/enterprise)**
