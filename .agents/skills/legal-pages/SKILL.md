---
name: legal-pages
description: Edit LLM Gateway legal documents — Terms of Use, Privacy Policy, sub-processors, and product-specific supplemental terms for DevPass and Airside. Use when changing any legal page, company details, contact address, data retention wording, or plan rules stated in legal text.
---

# Legal pages

The base Terms of Use and Privacy Policy live in `apps/ui/src/content/legal/`.
Each product layers its own terms on top: DevPass at
`apps/code/src/app/legal/{terms,privacy}/page.tsx` and Airside at
`apps/airside/src/app/legal/{terms,privacy}/page.tsx` (agreement UI in
`apps/airside/src/components/TermsAgreement.tsx`).

Apply every change consistently across the base and supplemental documents: a
fact stated only in the base terms (company details, contact address, retention
behavior, plan rules) leaves the supplemental version contradictory. Sweep with
`rg -il "terms|privacy" apps/*/src --glob "**/legal/**" --glob "**/TermsAgreement*" --glob "**/content/legal/**"`,
then `rg` the changed fact across `apps/*/src` and `packages/` before calling
the edit complete.

- Update the `LegalSummary` blocks too
  (`apps/ui/src/components/legal/legal-summary.tsx`,
  `apps/code/src/components/LegalSummary.tsx`).
- Keep `apps/ui/src/content/legal/sub-processors.md` consistent with
  `apps/ui/src/app/legal/providers/page.tsx`; Airside privacy links to the main
  sub-processors page.
- DevPass plan limits and refund windows come from `@llmgateway/shared`
  constants (`DEV_PLAN_*`, `SELF_REFUND_*` in `packages/shared/src/dev-plans.ts`
  and `refunds.ts`): change the constants, not the prose.
- Some terms are literals that no constant updates: the grandfather clause
  ("20%", "14-day", "October 15, 2026") and "two Reset Passes" in
  `apps/code/src/app/legal/terms/page.tsx`, and the 20 and cutoff date in
  `getSelfRefundUsagePercent` (`packages/shared/src/refunds.ts`). Change them
  together in the same PR.
