---
id: "2"
slug: "privacy"
date: "2026-12-23"
title: "Privacy Policy"
description: "How LLM Gateway collects, uses, shares, and protects your data: controller and processor roles, AI provider routing, GDPR and CCPA rights, and retention."
---

# Privacy Policy

**Effective Date:** October 21, 2025  
**Last Updated:** December 23, 2026

LLM Gateway (“we”, “our”, or “us”) provides a unified AI gateway platform that enables users to connect, manage, and analyze AI models across multiple providers. This Privacy Policy explains how we collect, use, share, and protect personal information when you use our website, APIs, SDKs, dashboards, and related services (collectively, the “Service”).

This Policy is incorporated into and subject to our [Terms of Use](https://llmgateway.io/terms). Capitalized terms not defined here have the meaning given in the Terms.

---

## 1. Our Role: Controller and Processor

Our role depends on the data involved:

- **As a controller.** For account, billing, website, and usage-analytics data, we determine the purposes and means of processing and act as the **data controller**.
- **As a processor / service provider.** For the prompts, inputs, and content you submit to be routed to AI providers (“Customer Data”), we act as a **processor** (under GDPR) and a **service provider** (under the CCPA) on your behalf. You are responsible, as controller, for the Customer Data you submit and for having a lawful basis to submit it. Enterprise customers may enter into a separate **Data Processing Addendum (DPA)** that governs this processing; where a signed DPA exists, it controls over this Policy with respect to Customer Data.
- **Trust and safety.** When we screen requests for abuse, preserve and review flagged content, and report unlawful content (see [Section 2c](#c-ai-request-data-customer-data)), we act as a **controller**, because we decide why and how that processing happens: to prevent abuse of the Service, protect children and other people, and meet our legal obligations.

We **do not use Customer Data (your prompts, inputs, or the responses returned to you) to train any models.** Customer Data is processed solely to provide and secure the Service, according to your retention settings and the trust and safety processing described in this Policy.

---

## 2. Information We Collect

### a. Account Information

When you register, we collect your **name**, **email address**, and **organization details**. For paid and enterprise users, we may also collect billing details such as company name, address, and payment information (processed securely via **Stripe**).

### b. Usage Data

We automatically collect technical and usage information when you use the Service, including:

- IP address, browser type, and device information
- Log data, API requests, and timestamps
- Model usage statistics (e.g., provider name, tokens used, latency, and cost)

### c. AI Request Data (Customer Data)

Depending on your organization's **data retention setting**, we may store:

- **Metadata Only** (default for all organizations): Usage, pricing, and provider statistics (excluding request content)
- **Retain All Data** (Enterprise plans only): Request payloads and responses with metadata

Enterprise organizations can configure this under **Settings → Policies** in their organization dashboard. Organizations that are not on an Enterprise plan and that enabled Retain All Data before October 9, 2026 keep that setting until **November 8, 2026**, after which the hosted service switches them to Metadata Only. Regardless of setting, request content is transmitted to the AI provider you select in order to fulfill the request (see [Data Sharing](#5-data-sharing)).

Independently of the retention setting:

- **Content screening.** Requests may be screened by automated content classifiers — our own self-hosted models, or a third-party moderation service (see [Data Sharing](#5-data-sharing)) — to detect content that violates our [Terms of Use](https://llmgateway.io/terms), such as child sexual exploitation, sexual content, cyber abuse, violence, self-harm, hate and harassment, and fraud. Classifier verdicts (policy categories and scores, not request content) are stored with request metadata.
- **Flagged content.** When the classifier that decides a request's outcome flags it for abuse, such as child sexual exploitation, sexual content, or cyber abuse, we may store an encrypted copy of the request, whether or not it was blocked. We decide at our discretion which categories of flagged content we keep. This does not apply to organizations on the Enterprise plan unless their agreement provides for it. We keep its text and tool calls, and image URLs without their query string; for images, audio, and files we keep a cryptographic hash, type, size, and file name, and for images also a perceptual hash (a compact fingerprint used to recognize known abusive images). When a request that contains images shows signs of sexual content involving a minor to any of our classifiers, or our screening flags an image or video (for example, because it matches a list of known child sexual abuse material), we keep an encrypted copy of it even if the classifier that decides its outcome did not flag it, together with the images or flagged videos themselves, including linked ones, up to a size limit, so that we can review it and report it where the law requires. While a zero-data-retention policy is active, only requests flagged for child sexual exploitation are kept. Only a limited set of authorized staff with full administrative access can review these copies, and every access is logged.
- **Image and video hashes.** We may record, for images and videos a request sends or generates, cryptographic hashes (SHA-256 and MD5, and SHA-1 for videos), for images also a perceptual hash, and their type and size, with the request's identifiers, so that we can later check them against lists of known child sexual abuse material. We never keep the image, the video, or its link for this (for a linked file, only a hash of the link), and the records are not checked when written. A linked video is downloaded once to compute its hashes. This does not apply to the EU endpoint, to organizations on the Enterprise plan, or while a zero-data-retention policy is active.
- **Response caching.** If you enable gateway response caching for a project, responses are cached for the duration you configure (up to one year) so identical requests can be answered from the cache.

### d. Payment Information

We use **Stripe** to process payments. Your payment data is handled by Stripe under their [Privacy Policy](https://stripe.com/privacy). **We do not store your full credit card information.**

### e. Cookies and Analytics

We use cookies and similar technologies to operate the site, analyze usage, and improve the Service. You can control cookies through your browser settings; some features may not function without them.

---

## 3. Legal Bases for Processing (EU/UK)

Where the GDPR or UK GDPR applies, we rely on the following legal bases:

- **Performance of a contract** — to provide the Service, manage your account, and process payments.
- **Legitimate interests** — to secure, maintain, analyze, and improve the Service and prevent abuse, including screening requests and preserving and reviewing flagged content to protect children and other people, the Service, and our AI providers, balanced against your rights.
- **Legal obligation** — to retain billing and tax records, report apparent child sexual abuse material and preserve reported content as required by law (such as 18 U.S.C. § 2258A), and respond to lawful requests.
- **Consent** — for optional marketing communications and non-essential cookies, which you may withdraw at any time.

---

## 4. How We Use Your Information

We use your data to:

- Provide, maintain, secure, and improve the Service
- Authenticate and manage your account
- Monitor API usage and enforce our acceptable use and fair use policies, including screening requests with automated classifiers and reviewing flagged content
- Report apparent child sexual abuse material and other unlawful content as required or permitted by law
- Process billing and send transactional emails
- Produce usage, performance, and product analytics
- Communicate updates, security alerts, and (where permitted) promotions

Optional email — marketing, credit balance reminders, and the usage and compliance alerts you opt into — carries an unsubscribe link and a one-click unsubscribe header, and can also be switched off per category from Notifications in the dashboard. Account email — invoices, payment failures, subscription changes, password resets and invitations — is necessary to operate your account and is sent for as long as the account exists; closing your account is how you stop it. See [Email Preferences](https://docs.llmgateway.io/resources/email-preferences) for the full breakdown.

We do **not** sell your personal information, and we do **not** use Customer Data to train AI models.

---

## 5. Data Sharing

We do **not sell** your personal information. We share limited data only as needed with:

- **Service Providers / Sub-processors:** for hosting, analytics, payments, and email (see below).
- **AI Providers:** when routing your API requests to the model you select (e.g., OpenAI, Anthropic, Google, Mistral, and others). Once your request reaches a provider, that provider processes it under **its own terms, privacy policy, and data-training practices**, which vary by provider and which we do not control. You can review each provider's terms, privacy policy, headquarters, certifications, and AI-training and data-retention practices on our [Provider Information page](https://llmgateway.io/legal/providers) before selecting a model. To investigate abuse, we may also share the request identifiers and account information related to a request with the provider that served it.
- **Web Search Providers:** when a request asks for web search and the model serving it has none, a search query built from your latest message goes to the search engine your organization selects (Perplexity by default, or Exa), under that engine's own terms. See our [Sub-processor page](https://llmgateway.io/legal/sub-processors).
- **Content moderation services:** the content of requests our content filter screens (text and images; every eligible request or a sample, depending on configuration) may be sent to a third-party moderation service listed on our [Sub-processor page](https://llmgateway.io/legal/sub-processors) to screen it for abuse. This is skipped when your organization's compliance policy excludes that provider. Our self-hosted classifier runs in our own infrastructure; we share its pseudonymized results (verdicts, scores, and one-way fingerprints of request text, never the text itself or your account identifiers) with its vendor to evaluate its accuracy.
- **NCMEC and law enforcement:** we report apparent child sexual abuse material, together with the related content and account information, to the National Center for Missing & Exploited Children (NCMEC) as required by U.S. law; NCMEC may make reports available to law enforcement agencies in the United States and other countries. We may report other unlawful content to law enforcement where the law requires or permits.
- **Legal Authorities:** only where required by law or to protect our rights, users, or the public.
- **Business transfers:** in connection with a merger, acquisition, financing, or sale of assets, subject to this Policy.

### Sub-processors

We rely on a small set of vetted sub-processors for hosting, payments, email, analytics, and AI request processing. The complete, versioned list — including each sub-processor's purpose, the data it processes, its primary processing locations, and how we notify you before the list changes — is maintained on our [Sub-processor page](https://llmgateway.io/legal/sub-processors). That page is the authoritative disclosure; we do not duplicate the list here because it is updated independently of this Policy.

---

## 6. Team and Organization Management

If you belong to an organization:

- Owners and Admins can view and manage member data and roles.
- Access is limited by assigned roles (Owner, Admin, Developer, Restricted Access).

You can manage permissions from the **Team** page. Your organization is responsible for the personal data it processes through the Service and for the lawfulness of the Customer Data it submits.

---

## 7. Data Retention

We keep personal data only as long as necessary for the purposes it was collected, or as required by law:

- **Account and profile data** (name, email, login credentials, API keys): retained while your account is active; deleted promptly when you delete your account.
- **AI request content and metadata:** request and response content is stored only for Enterprise organizations that enable Retain All Data (and, until November 8, 2026, for other organizations that enabled it before October 9, 2026), and is cleared **30 days** after the request; request metadata, including content filter verdicts, and aggregated usage and cost metadata are retained for analytics and billing accuracy. Independently of the retention setting, Responses API input and output items are stored for up to 30 days to support response retrieval and `previous_response_id` chaining (send `store: false` to opt out), Batch API files are kept for 30 days or until you delete them, and cached responses are kept for the cache duration you configure.
- **Flagged content** (see [Section 2c](#c-ai-request-data-customer-data)): kept encrypted and generally deleted automatically **90 days** after it was flagged. When we report it to NCMEC, we keep it for **one year after the report**, as 18 U.S.C. § 2258A requires. We may keep a copy longer where the law requires it, or where reasonably necessary to investigate abuse, to protect the Service, our AI providers, or others from harm, or to establish, exercise, or defend legal claims. This applies even if you delete your account.
- **Image and video hashes** (see [Section 2c](#c-ai-request-data-customer-data)): deleted automatically **30 days** after they are recorded, unless the law requires us to keep them longer.
- **Sign-in records** (the IP addresses and browser details used to sign in to your account): kept for up to **24 months** after they were last used or, if your account is deactivated, after the deactivation, whichever is later, to protect your account and the Service against fraud and abuse, unless the law requires us to keep them longer. We also keep them longer under a legal hold, or while your organization is suspended for a review under our Terms of Use. We delete them when your account is deleted; an account under a legal hold can only be deleted once the hold ends.
- **Billing and accounting records** (purchases of credits, payments, invoices, and the transaction history of credits bought and spent): retained for **10 years** to comply with applicable tax and accounting law, even after account deletion, after which they are deleted or anonymized.

Where we retain billing records after account deletion, we restrict processing of that data to what the law requires and anonymize personal identifiers not needed for the accounting record.

---

## 8. Security

We implement industry-standard technical and organizational measures to protect personal data, including:

- HTTPS and encryption in transit
- Application-level encryption for preserved flagged content, readable only by
  authorized staff with full administrative access, with every access logged
- Encryption at rest for stored provider credentials, and keyed one-way hashes
  for new and rotated gateway API key secrets; authentication compares hashes
  instead of recovering those secrets
- Access controls and authentication for sensitive data
- Regular security reviews and monitoring

No system is completely secure, and we cannot guarantee absolute security. You are responsible for safeguarding your account credentials and API keys. If we become aware of a personal-data breach affecting you, we will notify you and any relevant authorities as required by applicable law.

---

## 9. Your Privacy Rights

Depending on your location, you may have the right to:

- Access, correct, or delete your personal data
- Export your data in a machine-readable format (portability)
- Withdraw consent for specific processing activities
- Object to or restrict certain processing activities
- Opt out of marketing and other optional email

You can exercise these rights by emailing **[contact@llmgateway.io](mailto:contact@llmgateway.io)**. We will respond within the timeframe required by applicable law and may need to verify your identity first. You will not be discriminated against for exercising your rights.

### EU/UK (GDPR)

If you are in the EU/EEA or UK, you may exercise the rights above and **lodge a complaint with your local data protection supervisory authority**. International transfers of your data are safeguarded as described in [Section 11](#11-international-transfers).

### California (CCPA/CPRA)

If you are a California resident, you have the right to know, access, delete, and correct your personal information, and to opt out of its sale or sharing. **We do not sell or share personal information** as those terms are defined under the CCPA/CPRA, and we do not use it for cross-context behavioral advertising. We act as a **service provider** with respect to Customer Data processed on our customers' behalf. To exercise your rights, contact us at the email above; you may use an authorized agent.

### Limits on the right to erasure

We will honor erasure requests except where we are legally obliged to retain data. In particular, **records of credits you purchased and spent** are kept to comply with tax and accounting law (see [Data Retention](#7-data-retention)) and cannot be deleted on request during the statutory retention period. During that period we limit our processing of those records to what the law requires. Once the period ends, the data is deleted or anonymized. Likewise, **flagged content** we must preserve for one year after a report to NCMEC cannot be deleted on request during that year.

---

## 10. AI Providers and Your Data

When you route a request, the **content of that request is sent to the AI provider you select** so it can generate a response. Each provider handles data under its own policies, which differ in retention, sub-processing, geographic location, certifications (e.g., SOC 2, ISO 27001), and whether they use inputs for model training. We do not control those practices.

Before selecting a model, we encourage you to review the provider's policies on our [Provider Information page](https://llmgateway.io/legal/providers), which links to each provider's terms, privacy policy, and data-training and compliance information. You are responsible for ensuring your selected provider is appropriate for the sensitivity of the data you submit.

Enterprise organizations can restrict routing using the complete provider compliance policy. DevPass organizations can instead enable **No AI training**, which excludes providers unless their published policy explicitly states that API inputs are not used for training. Requests are rejected when no eligible provider remains.

### Abuse-attribution identifiers

When a request is served with LLM Gateway's own provider credentials, providers that support abuse attribution may receive an opaque, random identifier that we generate once per organization. It is not your organization ID and contains no personal data or API key secret; it lets a provider's abuse report be traced back to your organization so we can investigate. It is not sent when you use your own provider key. An identifier you send in `safety_identifier` or a similar request field is stored with request metadata but is not forwarded as the provider's safety identifier.

### Stealth and Undisclosed Providers

To improve availability, performance, and pricing, we may route some requests through **stealth providers** whose identity is not publicly disclosed (for example, providers offering preview or unreleased models under confidentiality). For these providers we **endeavor to obtain the same terms, privacy, and data-handling guarantees** described in this Policy, but because their identity and underlying practices are not disclosed to us or to you, **we cannot guarantee that they meet those standards**.

If you do not want your requests routed through stealth or undisclosed providers, you can **pin your requests to specific providers** that publicly declare their terms, privacy policy, and compliance posture on our [Provider Information page](https://llmgateway.io/legal/providers), or, on an Enterprise plan, exclude them with the **No stealth providers** compliance requirement. You are responsible for selecting providers appropriate for the sensitivity of the data you submit.

---

## 11. International Transfers

Data may be processed and stored on servers located in the **European Union or the United States**, and may be transferred to AI providers and sub-processors in other countries. Where we transfer personal data internationally, we use appropriate safeguards required by applicable law, such as the **Standard Contractual Clauses (SCCs)** or equivalent mechanisms, to protect your data.

### EU endpoint

On our EU endpoint (`eu.llmgateway.io`), prompts and responses are processed in the EU and models run in EU regions; billing metadata (timestamps, token counts, cost, model, provider, identifiers and status) is stored in the United States. Request and response content sent to the EU endpoint is not logged, regardless of your organization's data retention setting. Content screening of EU endpoint requests uses only our self-hosted classifier running in the EU, which screens text: no third-party moderation service receives EU endpoint requests, images are not screened, and no copies of flagged requests are kept. Account and billing data are processed in the United States under the safeguards described above. LLM Gateway is operated by a company based in the United States; using the EU endpoint changes where data is processed, not the entity that provides the Service. See our [Sub-processor page](https://llmgateway.io/legal/sub-processors) and the [EU endpoint documentation](https://docs.llmgateway.io/features/eu-endpoint) for details.

---

## 12. Children’s Privacy

The Service is **not intended for or directed to individuals under 18 years of age**, consistent with our [Terms of Use](https://llmgateway.io/terms). We do not knowingly collect personal information from anyone under 18. If you believe a minor has provided us personal information, contact us and we will delete it.

---

## 13. Changes to This Policy

We may update this Privacy Policy periodically. The latest version will always be available on our [Privacy Policy page](https://llmgateway.io/privacy), with an updated “Last Updated” date. For **material changes**, we will provide reasonable notice (for example, by email or in-product notice). Your continued use of the Service after the changes take effect constitutes acceptance of the updated Policy.

---

## 14. Contact Us

To report abuse of the Service, use our [Report Abuse page](https://llmgateway.io/report-abuse). We store what you submit, any email address you choose to give, and your IP address and browser user agent, to investigate the report and prevent spam.

If you have any questions about this Privacy Policy or your data, or wish to exercise your rights, contact us at:  
📧 **[contact@llmgateway.io](mailto:contact@llmgateway.io)**  
🌐 **[llmgateway.io](https://llmgateway.io)**
