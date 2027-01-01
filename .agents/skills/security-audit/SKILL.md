---
name: security-audit
description: Security best practices, vulnerability review, and full security audits for LLM Gateway. Use when writing security-sensitive code (auth, sessions, API keys, provider keys, billing, webhooks, user-supplied URLs, admin routes, CORS, rendering user content), when asked for a security review, security report, vulnerability research, pen test, or security audit, and for the weekly audit routine.
---

# Security audit

Merged from OpenAI's `security-best-practices` (secure defaults per framework)
and Cloudflare's `security-audit` (evidence-first audit workflow). Licenses:
`LICENSE-openai` (Apache-2.0, files under `references/`) and
`LICENSE-cloudflare` (MIT, the upper-case companion files, validators, and
`report-schema.json`).

## Pick the mode

| Request                                        | Mode              | Load                                                   |
| ---------------------------------------------- | ----------------- | ------------------------------------------------------ |
| Writing or changing code                       | Secure by default | Matching `references/` file                            |
| Working nearby and something looks wrong       | Passive           | Flag critical issues only; ask before fixing           |
| Security question, focused review, triage      | Guidance          | Relevant companions from the table below               |
| "Audit", "pen test", full/comprehensive review | Full audit        | [AUDIT-WORKFLOW.md](AUDIT-WORKFLOW.md), all six phases |
| Weekly routine                                 | Routine           | [Routine](#routine)                                    |

If a request could mean guidance or full audit, ask one question first.

## Framework references

This repo is TypeScript: Hono APIs (`apps/api`, `apps/gateway`), Next.js App
Router frontends, React. Read every matching file before writing or reviewing
code in that stack:

- `references/javascript-typescript-nextjs-web-server-security.md`
- `references/javascript-typescript-react-web-frontend-security.md`
- `references/javascript-general-web-frontend-security.md`
- `references/javascript-express-web-server-security.md` — no Hono guide
  exists; apply its middleware, input, header, and error-handling rules to Hono.

Project rules override generic advice. Do not report missing TLS, `Secure`
cookies on local dev, or missing HSTS as findings. A best practice without a
reachable boundary violation is not a finding (see Anti-patterns in
`AUDIT-WORKFLOW.md`).

## Audit companions

| Companion                                                                          | Covers                                              |
| ---------------------------------------------------------------------------------- | --------------------------------------------------- |
| [RECONNAISSANCE.md](RECONNAISSANCE.md)                                             | Phase 1: boundaries, ledger                         |
| [HUNTING.md](HUNTING.md), [ATTACK-CLASSES.md](ATTACK-CLASSES.md)                   | Phase 2: hunter waves                               |
| [VALIDATION-AND-REPORTING.md](VALIDATION-AND-REPORTING.md)                         | Phases 3-6: verify, `findings.json`, report         |
| [WEB-PROTOCOL-AND-AUTH.md](WEB-PROTOCOL-AND-AUTH.md)                               | Sessions, auth, CSRF, CORS, redirects               |
| [DATA-ISOLATION-AND-LIFECYCLE.md](DATA-ISOLATION-AND-LIFECYCLE.md)                 | Org/project tenancy, deletion, exports              |
| [AI-AND-LLM.md](AI-AND-LLM.md)                                                     | Prompt injection, tool calls, model output handling |
| [RESOURCE-EXHAUSTION-AND-AVAILABILITY.md](RESOURCE-EXHAUSTION-AND-AVAILABILITY.md) | Rate limits, unbounded work, cost abuse             |
| [CLIENT-SIDE.md](CLIENT-SIDE.md)                                                   | XSS, postMessage, client storage                    |
| [CLOUD-AND-DEPLOYMENT.md](CLOUD-AND-DEPLOYMENT.md)                                 | `infra/`, containers, secrets                       |
| [SUPPLY-CHAIN-AND-RELEASE.md](SUPPLY-CHAIN-AND-RELEASE.md)                         | `.github/workflows`, dependencies, publishing       |
| [PROTOCOLS-RPC-AND-MESSAGING.md](PROTOCOLS-RPC-AND-MESSAGING.md)                   | Webhooks, MCP, queues                               |
| [DESKTOP-MOBILE-AND-LOCAL-IPC.md](DESKTOP-MOBILE-AND-LOCAL-IPC.md)                 | `apps/mobile`                                       |
| [MEMORY-SAFETY-AND-BINARY.md](MEMORY-SAFETY-AND-BINARY.md)                         | Native code, parsers (rarely relevant here)         |

## High-value surfaces in this repo

Seed reconnaissance from these; they are not the whole attack surface.

- Auth and sessions: `apps/api/src/auth/` (better-auth), `apps/api/src/middleware/admin.ts`.
- Tenancy: every `apps/api/src/routes/` handler taking an org, project, or key id
  must check the caller's membership. Cross-tenant read or write is high.
- Gateway keys and limits: `apps/gateway/src/key/`, `packages/shared/src/api-key-hash.ts`,
  `apps/gateway/src/middleware/org-rate-limit.ts`, `apps/gateway/src/middleware/cors.ts`.
- Provider credentials: `packages/actions/src/provider-key/` (`crypto.ts`, `redact.ts`),
  `apps/api/src/routes/keys-provider.ts`. Keys must never reach logs or responses.
- User-supplied URLs (SSRF): `packages/actions/src/process-image-url.ts`,
  `packages/shared/src/url-safety-node.ts`, `apps/api/src/routes/platform-webhooks.ts`.
  Rules live in the `gateway` skill.
- Fetches a library makes for us (SSRF without a `fetch(` in our code): AI SDK
  `streamText`/`generateText` download URL file parts from client messages
  unless `experimental_download` is set (ESLint enforces it). The SDK's own
  guard is skipped under Next.js's patched `fetch`. Check that a library's
  guard runs in the deployed runtime before relying on it.
- Every Next.js `app/api/**/route.ts`, including `apps/docs` and
  `apps/playground`: these are public or user-facing servers inside the
  cluster, not content-only apps.
- Billing: `apps/api/src/stripe.ts` webhook signature handling, credit math (`billing` skill).
- Client IP trust: `packages/shared/src/client-ip.ts` (`infrastructure` skill).
- Public Airside API: `apps/api/src/routes/v1-airside.ts`, keys in
  `apps/api/src/lib/airside-api-keys.ts`. `v1-airside.spec.ts` aims every
  operation at another company and fails until a new one is classified.
- MCP: `apps/gateway/src/mcp/`.
- Admin: `ee/admin`, `apps/api/src/routes/admin*.ts`.
- Rendered user or model content: grep `dangerouslySetInnerHTML` in `apps/` and `ee/`.

## All gateway paths

Gateway IAM, authentication, authorization, compliance, retention, and other security changes must cover **every supported path**, not just chat completions or Responses.

- Derive the inventory from `apps/gateway/src/app.ts`, `apps/gateway/src/serve.ts`, and mounted routers, including feature-flag/license variants and RPC tools. Include protocol aliases/adapters, native inference/media endpoints, model/key/credit reads, MCP/OAuth, realtime upgrades and later messages, async polling/downloads, and rejection logging.
- Trace credentials, the original browser Origin and wallet/session scope, trusted client IP, tenant ownership, and organization/member/team/key restrictions through internal hops, final provider selection, fallback, streaming, caching, and follow-up reads.
- For realtime, authorize new content, audio, and configuration before provider egress, including protocol aliases; post-billing checks are not authorization. Preserve control-only cancel/drain paths and reject unsupported data or mutating events.
- Record enforcement or an explicit public/metadata/legacy exception for every entry. Preserve existing organization-policy behavior; an exception for a read must never bypass generation checks.
- Add negative request-path tests across the inventory, including aliases and multipart/WebSocket transports. Keep route and RPC-tool inventory regression tests that fail when a new entry has not been classified. Helper-call counts, typechecks, and chat-only tests are not proof of all-path coverage.

## Running a full audit

Follow `AUDIT-WORKFLOW.md`. Write the run directory outside the repo
(default `~/security-audit-skill/llmgateway/run-<N>`) or under the worktree's
`.context/`, which `.gitignore` excludes. Validate before reporting:

```bash
node .agents/skills/security-audit/validate-findings.cjs <run-dir>/findings.json
node .agents/skills/security-audit/validate-coverage-ledger.cjs <run-dir>/coverage-ledger.json
```

Never commit `findings.json` or reports: they describe unfixed vulnerabilities.
Share them only in private channels. `SECURITY.md` governs external disclosure.

## Routine

A weekly scheduled Claude Code routine runs this mode. Its prompt only points
here, so change the procedure in this file, not in the routine.

1. Run a full audit per `AUDIT-WORKFLOW.md` with the `quick` profile over the
   whole repo. Put units touched since the last run first (date from the last
   audit report; fall back to `git log --since="8 days ago"` if none exists),
   without dropping the rest.
2. Every hunter assignment carries the `ATTACK-CLASSES.md` blocks and
   `AI-AND-LLM.md` (core discipline and every class), seeded from
   [High-value surfaces](#high-value-surfaces-in-this-repo): library-made fetches
   and every Next.js `app/api/**/route.ts` included.
3. Keep the run directory under `.context/` and pass both validators.
4. Report only: no commits, branches, or PRs, because findings are unfixed
   vulnerabilities in a public repo. Send the owner one notification: confirmed
   critical and high findings (class, `file:line`, who can exploit it, impact,
   fix), then `needs_validation` records, then lower severities in one line,
   then what was checked clean. Fixes happen later in an attended session via
   [Fix](#fix).

## Fix

Fix only `confirmed` findings, one finding per commit, smallest change at the
last trusted decision point, with a regression `*.spec.ts` next to the code.
Check callers so the fix does not break legitimate flows. Run the `testing`
skill's isolated tests and `pnpm build`, then open a PR with the `pull-request`
skill. The PR body names each fixed finding by title and severity only, never
a working exploit. Leave `needs_validation` records out of the PR; list them for
a human.
