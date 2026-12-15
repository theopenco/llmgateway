---
id: "136"
slug: "sso-domain-verification"
date: "2026-12-08"
title: "DNS Verification for SSO Domains"
summary: "New SSO connections on the hosted service must prove they own each email domain with a DNS TXT record before single sign-on, Require SSO and account linking turn on. Existing connections keep working, and an identity provider is now trusted only for emails on its verified domains. SSO is part of the Enterprise plan."
tags: ["llmgateway"]
image:
  src: "/changelog/sso-domain-verification.png"
  alt: "A glowing shield with a check mark on a circuit board chip, surrounded by a globe, a key, an identity badge and a padlock on small pedestals"
  width: 1536
  height: 1024
---

An SSO connection's email domains decide whose accounts an identity provider may sign in to. Typing a domain into a form is not proof that you own it. On the hosted service, every new SAML connection now has to **verify its domains over DNS** before it is trusted.

## Verify a Domain

After you create a connection, or add a domain to an existing one, its card on the organization's **SSO** page lists one TXT record per domain:

| Field | Value                                 |
| ----- | ------------------------------------- |
| Type  | `TXT`                                 |
| Name  | `_llmgateway-sso.<your-domain>`       |
| Value | `llmgateway-sso-verification=<token>` |

Add the records at your DNS provider, wait for them to propagate, then click **Verify domains**. Until every domain passes, the connection card shows **Verify your email domains to enable SSO**, or **Verify new email domains** for domains added to a verified connection. You can remove the records afterwards.

## What Changes

- **New connections start unverified.** SSO sign-in, **Require SSO** and account linking stay off until the domains are verified.
- **Existing connections keep working.** Connections created before this change stay verified, so nobody is locked out.
- **Added domains are pending.** A domain you add to a verified connection grants nothing until it is verified. Sign-in continues for the domains you already proved.
- **An unverified SSO connection does not reserve a domain.** Only verified connections stop another organization from registering the same domain for SSO. A domain another organization uses for Google Workspace auto-join still counts as taken.
- **Asserted emails must match.** On the hosted service, an SSO sign-in or a SCIM push marks an email as verified only when it is on one of the connection's verified domains. Pending invites are accepted for those emails and for emails that were already verified another way.
- **Deleting a connection removes its sign-in links.** The stored SAML account links for that connection are deleted with it, and the audit log records how many were removed.

## Self-Hosted

Self-hosted installs trust their own organization admins and verify at registration, as before. Set `SSO_REQUIRE_DOMAIN_VERIFICATION=true` to require DNS verification there too.

SSO and SCIM are available on the **Enterprise plan**. Owners and admins manage SSO connections. Generating a SCIM token needs an owner.

---

**[SSO docs →](https://docs.llmgateway.io/features/sso#verify-your-email-domains)** | **[Talk to us about Enterprise →](https://llmgateway.io/enterprise#contact)**
