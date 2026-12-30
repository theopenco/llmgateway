---
id: "149"
slug: "guardrail-testing"
date: "2026-12-28"
title: "Test Guardrails in the Dashboard"
summary: "Enterprise teams can check saved rules against sample text and see which rules match before sending a live request."
tags: ["llmgateway"]
image:
  src: "/changelog/guardrail-testing.png"
  alt: "A glass shield inspected under a magnifying lens"
  width: 1536
  height: 1024
  useAsSocialCard: true
---

A project can inherit a rule that nobody on the project added. **Test Guardrails** shows how the saved rules apply to a sample, including inherited settings, on the Enterprise plan.

## Check the effective rules

Save your changes, then open the test card at the bottom of the organization or project guardrails page. Paste synthetic text and run the check. The result names the matching rules and shows whether the gateway would block, redact or warn.

For example, try the same sample at both levels. A rule that matches only in the project result is a reason to inspect the project settings before changing a policy for everyone.

The test sends nothing to a model and creates no security event. Classifier rules show as **skipped** because they run only on gateway requests. A skipped check isn’t a pass.

---

**[Testing rules →](https://docs.llmgateway.io/features/guardrails#testing-rules)** | **[Explore Enterprise →](https://llmgateway.io/enterprise)**
