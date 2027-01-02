# AGENTS.md

This file provides guidance to AI agents when working with code in this repository.

## Skills

Area-specific rules live in `.agents/skills/<name>/SKILL.md`; each frontmatter `description` says when to use it. Load the matching skill before working in its area, and read the whole `SKILL.md`, never truncated with `head`, `grep`, or a partial read. Always load `changelog` for any changelog entry: its OG image prompt must match the house style, logo included.

Skills: `local-stack`, `testing`, `verify`, `database`, `migrations`, `gateway`, `internal-classifier`, `add-model`, `billing`, `frontend`, `accessibility`, `core-web-vitals`, `infrastructure`, `legal-pages`, `pull-request`, `model-benchmarks`, `changelog`, `blog`, `knowledge-base`, `skill-authoring`, `security-audit` (also runs the weekly audit routine). Marketing skills read `.agents/product-marketing.md` for positioning, ICP and voice; update it when positioning changes.

## Development Commands

Run all `pnpm` commands from the repository root, not from app directories.

- `pnpm install` - Install all dependencies with the pinned pnpm (10.28.1, `.tool-versions` and `packageManager`). Run it first in a fresh worktree.
- `pnpm setup` - Full setup. DESTROYS the compose project's volumes (`docker compose down -v`: all local Postgres and Redis data); run it only after confirming your own project name (`local-stack` skill).
- `docker compose -p "llmgateway${STACK_SUFFIX}" up -d` - Start PostgreSQL and Redis services; always pass `-p` (or export `COMPOSE_PROJECT_NAME`), see `local-stack`
- `pnpm wait-for-services` - Block until Postgres (including the `test` database) and both Redis instances accept connections. Run it before `pnpm push`/`pnpm seed` after starting the stack.
- `pnpm dev` - Start all development servers (UI :3002, Playground :3003, Code :3004, Docs :3005, Admin :3006, Airside :3007, Gateway :4001, API :4002; Postgres :5432, Redis :6379, storage Redis :6479). Worktrees use offset ports — see the `local-stack` skill.
- `pnpm build` - Build everything; run it when shared packages changed. To build what you touched, ALWAYS use a Turbo filter (`turbo run build --filter=<app>`). NEVER use `pnpm --filter <app> build`: it skips rebuilding workspace dependencies and compiles against stale `dist/` artifacts.
- `pnpm clean` - Clean build artifacts and cache directories
- `pnpm test:unit` / `pnpm test:e2e` - Unit (`*.spec.ts`) and e2e (`*.e2e.ts`) tests. Run unit tests after adding features, ALWAYS against the worktree's own isolated database (`local-stack` skill); details in the `testing` skill. Run vitest only from the repo root (`vitest.config.mts` loads the root-relative `vitest/global-setup.ts`): `pnpm test:unit`, or `pnpm exec vitest run <path>`.
- Typecheck per package (`pnpm --filter <pkg> exec tsc --noEmit`); never workspace-wide, it runs out of memory.
- `scripts/dev-reset.sh` - Clean up: stop this stack, remove clean merged worktrees, return to `main` (`local-stack` skill).
- Never pipe a command whose exit code matters into `tail` or `head`; use `set -o pipefail` or redirect to a file.
- Postgres restart loop with `No space left on device`: the Docker VM disk is full; prune Docker.
- New or edited model mappings: whenever their credentials are available, ALWAYS run e2e locally, scoped to exactly those mappings (`TEST_MODELS="<provider>/<model>" FULL_MODE=true pnpm test:e2e`), before opening the PR or enabling auto-merge. NEVER run unscoped e2e for them: it runs every model and bills real provider spend.

`apps/api` and `apps/gateway` build with plain `tsc` (`tsc && resolve-tspaths`) and run `node dist/serve.js` — there is no bundler. Only the Next.js frontends have one.

TypeScript is v7 (native), which has no JS compiler API. Tools that still need that API (typescript-eslint and other ESLint plugins, `openapi-typescript`, `resolve-tspaths`) are pinned to 5.9 in the root `package.json`: a `pnpm.overrides` entry removes their `typescript` peer and `pnpm.packageExtensions` adds the 5.9 dependency (`npm:` spec required). Import `typescript-legacy` in code that parses TypeScript.

### Code Quality

ALWAYS run `pnpm format` before committing. It auto-fixes, so prefer it over `pnpm lint`. `format` runs prettier after `eslint --fix` without re-running eslint, so run `pnpm lint` once before pushing; fix rules the two disagree on (e.g. `no-mixed-operators`) by restructuring, such as hoisting `SECONDS * 1000` into a named const.

### Writing code

This is a pure TypeScript project. Never use `any` or `as any` unless absolutely necessary.
This repository always uses tabs for indentation.

When you finish a feature or bug fix, commit it locally on a feature branch. Never push, open a PR or merge unless asked.

Keep everything you write short and concise — code comments, docs, skills, commit messages, PR descriptions. Say a thing once, at the level of detail a reader needs to act on it. Do not elaborate beyond that, do not restate a rule that already lives elsewhere, and do not add filler like "apply the usual rules" that carries no information.

Persist durable learnings about this repository in `AGENTS.md` (repo-wide rules) or the matching skill (area rules), not in local agent memory. Keep local memory for facts specific to a machine, user, or credential that do not belong in a public repository.

Keep scratch files (PR bodies, logs, reports) under the worktree's `.context/` and never stage them; `/tmp` is shared with other agents. Set work aside with a WIP commit rather than `git stash`; lint-staged adds its own stash entries.

### Documentation

- ALWAYS update affected `apps/docs` pages in the same PR as user-visible behavior changes. For routing changes, update `apps/docs/content/(gateway)/features/routing.mdx` and review session and DevPass guidance for pricing, learning thresholds, overrides, fallback, and pinning behavior. Check the prose against the final implementation before handoff.
- NEVER hardcode a list of models, providers, provider countries/headquarters, or any other catalogue-derived enumeration into documentation (`apps/docs`), changelog entries, or marketing copy. Link to the live [models page](https://llmgateway.io/models) or [providers page](https://llmgateway.io/providers) instead.
- The ONLY exception is video and image generation models: list those models and their per-model constraints (sizes, durations, resolutions) in the docs.

## Architecture Overview

**LLM Gateway** is a monorepo containing a full-stack LLM API gateway:

- **Gateway** (`apps/gateway`) - LLM request routing and provider management (Hono + Zod + OpenAPI)
- **API** (`apps/api`) - Backend API for user management, billing, analytics (Hono + Zod + OpenAPI)
- **Worker** (`apps/worker`) - Background jobs: billing, stats aggregation, retention
- **UI** (`apps/ui`) - Frontend dashboard (Next.js App Router)
- **Playground** (`apps/playground`) - Interactive LLM testing environment (Next.js App Router)
- **Code** (`apps/code`) - Dev plans + coding tools landing & dashboard (Next.js App Router)
- **Airside** (`apps/airside`) - Self-serve provider portal (Next.js App Router)
- **Docs** (`apps/docs`) - Documentation site (Next.js + Fumadocs)
- **Admin** (`ee/admin`) - Internal admin dashboard (Enterprise License)
- **Mobile** (`apps/mobile`) - React Native app; rules in `apps/mobile/AGENTS.md`
- **Enterprise packages**: `ee/audit` (audit log), `ee/guardrails` (content guardrails), `ee/shared-sessions` (sessions shared between coding agents)
- **Packages**: `packages/db` (Drizzle schema and migrations), `packages/models` (model and provider catalogue), `packages/actions` (shared request/cost logic), `packages/shared` (shared utilities and components), `packages/cache` (Redis), `packages/logger`, `packages/instrumentation` (OpenTelemetry), `packages/canvas` (canvas chart specs), `packages/benchmarks` (model benchmarks), `packages/scripts` (one-off ops scripts)

Production domain mapping (counterintuitive): `api.llmgateway.io` serves `apps/gateway`, and `internal.llmgateway.io` serves `apps/api`. Production runs entirely on GCP; see the `infrastructure` skill.

**Worker jobs** (`apps/worker/src/worker.ts`): each periodic job runs in a `while (!isStopRequested())` loop (SIGTERM graceful shutdown) and calls `acquireLock(<key>)` (TTL `LOCK_DURATION_MINUTES` = 5) first, returning when it is false so replicas never double-bill or double-email. Passes that can outlast the TTL use `acquireLease`, then `touchLease(id)` (throw when it returns false) and `releaseLease(id)`; see `processDataStreams`. Isolate per-item failures with try/catch and `logger.error`. Put heavy logic in `apps/worker/src/services/<name>.ts` with a sibling `.spec.ts`; take the lock in `worker.ts` or inject `acquireLock` as a dependency.

Stack: Hono, PostgreSQL with Drizzle ORM, Redis, Better Auth (with passkeys), Zod, Next.js 16.5 App Router with TanStack Query, Radix UI and Tailwind, Turbo with pnpm workspaces, Vitest, ESLint, Prettier.

When creating a package in `packages/`, copy `package.json`, `tsconfig.json`, `.prettierignore`, `.lintstagedrc.json`, and `eslint.config.mjs` from an existing package such as `packages/models`.

## Code Standards

- When proxying a request on a caller's behalf, including in-process `app.request()` calls, spread `forwardedIpHeaders(incomingHeaders)` from `@llmgateway/shared/client-ip` into the forwarded headers. Preserve only the configured client-IP header; never substitute another header or the proxy address. Cover the internal hop with an IP-rule regression test.
- Always use the internal api (`apps/api/`) for backend operations, never Next.js API routes or server actions that wrap it. Mutate from the browser with the typed client (`$api.useMutation`); use a server API client only for SSR reads. After changing an `apps/api` route, regenerate the gitignored `apps/ui/src/lib/api/v1.d.ts` (`turbo run build --filter=api`, then `pnpm --filter ui generate`); never commit it.
- Never suppress errors with a silent `.catch(() => [])`, `.catch(() => ({}))`, or another empty/default fallback. Handle a deliberate recovery in the owning helper with explicit logging and last-known-good data when available; otherwise let the error propagate.
- Do not use broad try/catch in API handlers unless to check for specific errors; let errors propagate to the global error handler.
- Never pass a provider's 409 or 429 to the customer as a 409/429: the customer would read it as LLM Gateway's own rate limit. Only our own limits answer 429. The gateway retries and falls back; when nothing is left it is our failure and answers as an upstream error (5xx), see the `gateway` skill's Errors section. Do not "fix" this to pass the status through.
- Always use top-level `import`, never `require`. Dynamic imports are allowed only in frontend code (`next/dynamic` code splitting, lazy-loaded heavy client libraries, `content-collections`) and in tests; backend code uses static imports.
- Apply DRY principles; when a helper exists in one app, extract it into a shared package instead of copying it.
- Do not add caching or memoization around `process.env` reads unless there is a measured hot-path need.
- Always use pnpm for package management. When bumping pnpm, update both `.tool-versions` and `packageManager` in the root `package.json`; Dependabot reads only `packageManager` and otherwise regenerates the lockfile with a newer pnpm that CI rejects.
- Security gating is enforced server-side; UI gates are UX only.
- Every admin path that blocks an organization records it with `recordOrganizationBlock` (`@llmgateway/db`), which requires an internal category and comment. Those, `organization_note` and `sign_in_record` are staff only; `organization-block-privacy.spec.ts` fails when a file outside its allowlist mentions them, and `admin-org-block-notes.spec.ts` checks the customer responses. Show a customer a block reason only through `customerBlockReason` or `accountBlockMessage`. Lift blocks only through `unblockOrganization`. A change to blocks, unblocks or the child-safety review queue adds its operation to `admin-org-block-model.spec.ts`, whose header lists the invariants every sequence must keep.
- Hash or HMAC with an existing deployment secret — `getApiKeyHashSecret()` from `@llmgateway/shared/api-key-hash`, with a domain-separation prefix. New secrets come from required env vars with no default value.
- Do all money math with `Decimal` from `decimal.js`.
- Chart tooltips list series by value, descending: use `ChartTooltipContent`, or `sortTooltipPayload`/`sortByValueDesc` from `@llmgateway/shared/chart-tooltip` in a custom tooltip.
- NEVER query the `log` table from the gateway request path, and never fetch a user-supplied URL with a bare `fetch()` — see the `gateway` skill.
- `log` can hold billions of rows of high-throughput, sensitive data (prompts and completions). Load the `database` skill before adding any `log` read.
- Models and provider mappings on `origin/main` are never removed, only deactivated — see the `add-model` skill.
- Migrations are for generic changes: schema, and data changes that apply to every install the same way. NEVER put data for a specific model or provider (picked by id, model id or name) or a one-off production fix in one. Static mappings change in `packages/models`; everything else is done in admin (catalogue or Airside settings) or by hand.

### Public repository

NEVER put internal or private information into anything published to this public repository — commit titles and bodies, branch names, PR titles and descriptions, PR/issue comments, code comments, changelog entries, or docs. Never include real user or customer names, email addresses, customer/partner/company names, organization/project/user IDs, API keys, tokens, secrets or credentials (including partial or redacted-looking values), dollar amounts (revenue, credit balances, spend, invoice totals, contract values), internal dashboards, internal ticket/Slack/Linear links, internal infrastructure hostnames, or the private infrastructure repository (its PRs, changes, alerting, or monitoring setup). Describe only what changes in this repository, even when a task spans both. Describe the situation generically ("a customer organization", "a large credit balance"). Seeded fixtures already in the repo (`admin@example.com`, `test-token`, `Test Organization`) and public provider pricing from `packages/models` are fine.

NEVER name enterprise customers or propose customer case studies, logos or quotes. NEVER publish per-model or per-provider spend, per-app model mix, signup or organization counts, or internal traffic numbers in the blog, changelog, docs, PRs, commits or public surfaces. `/rankings` may show token volume and family market share. Airside may show public open-weight model totals and each listed provider's percentage share per model to members of carrier companies with an approved provider. Neither may show cost, spend, effective prices, per-app model mix, or per-provider token or request counts. The annual State of AI usage report (`/state-of-ai/<year>` and its blog post) may publish platform-wide shares, ratios and indexed growth by month, never absolute volumes, spend, counts of customers, or anything per customer or per app.

Never ask for or echo API keys or OAuth secrets. Keys for local e2e, demos or benchmarks go only in the gitignored `.envrc`; never in tracked files, PR bodies, posts, reports, videos or `.context/` output. If a key appears in a prompt, store it in `.envrc` without repeating it and recommend rotating it.

### Git and pull requests

- Before starting any task, including read-only analysis, run `git fetch origin` and work from `origin/main` (or the PR branch): a stale checkout gives a wrong model catalogue, schema, and code. Branch new work off `origin/main`; read current state with `git show origin/main:<path>` when the checkout is shared and behind.
- Start every task in its own worktree off `origin/main` (`git worktree add --no-track .worktrees/<name> -b <branch> origin/main`); never edit in a checkout holding another task's uncommitted files. Before finishing, run `git status` and confirm every changed path belongs to the task.
- NEVER push to `main`, not even a one-line fix: every change lands through a PR. Without `--no-track`, a branch started from `origin/main` tracks it, and with `push.default=upstream` `git push -u origin <branch>` updates `main`. Push a new branch with an explicit refspec: `git push -u origin HEAD:refs/heads/<branch>`. The `.husky/pre-push` hook rejects pushes to `main`.
- Use conventional commit format for commits and PR titles; commit bodies are short one-line bullets, one change each, one topic per commit. Count the PR title before creating or editing it: at most 50 characters, `type(scope): ` included.
- Do not `--amend` commits after pushing. Force-push only feature branches, never main. Never use `--no-verify`, `reset --hard` or `git clean` on a shared checkout.
- When checking out an existing PR or remote branch, set its upstream (`gh pr checkout <n>`, or `git checkout -B <branch> FETCH_HEAD && git branch --set-upstream-to=origin/<branch>`).
- Sync a feature branch with main via a merge commit; rebase only when required or clearly better, and say why.
- Resolve `pnpm-lock.yaml` conflicts by running `pnpm install`.
- Merge or enable auto-merge only when asked. Never force-merge a PR (`gh pr merge --admin`, bypassing required checks or reviews); merge only when every required check is green, or let auto-merge land it.
- Load the `pull-request` skill before any task that ends in a PR (create, open, raise) and before every `gh pr create` or `gh pr edit`; do not write a PR from memory. Run `verify` and attach screenshots for dashboard UI changes as that skill describes. The body follows `.github/pull_request_template.md`: Summary, Verification and a filled-in Rollback, with Database migration deleted when there is none.
- After opening or pushing to a PR, wait for CodeRabbit, then fix every failed pre-merge check before handing off.
- Open review feedback (CodeRabbit or human) blocks the merge. Address every item: implement the fix and push, or dismiss it with a one-line reason, then resolve the thread. Docstring Coverage is CodeRabbit's default, not a repo rule; ignore it.
- To review, sync or resolve conflicts on an existing PR, follow the `pull-request` skill's Review loop and push to the same branch, never a new PR.
- Write pull request links in full (`https://github.com/theopenco/llmgateway/pull/<n>`) in every PR status, summary and handoff, never as a bare `#<n>`; a commit hash does not replace the PR link.
- PRs are ready for review (not drafts) unless the user asks otherwise, and their title and description always reflect the final scope. Split independently reviewable layers into native stacked PRs with `gh stack`.
- Review is layered, not a single gate: self-review before the PR (`pull-request` skill), CodeRabbit on every PR, `risk-gate` approval scaled by risk, then the merge queue. `REVIEW.md` is the brief every reviewer loads; when a finding repeats, fix it at the source (ESLint rule, skill line, `REVIEW.md`) instead of re-explaining it.

## License

Core functionality is AGPLv3 ([LICENSE](LICENSE)); commercial features in `ee/` require an Enterprise license ([ee/LICENSE](ee/LICENSE)). For enterprise licensing, contact contact@llmgateway.io.

## No documentation files

Do not write documentation `.md` files: no design notes, plans, runbooks, architecture write-ups, feature READMEs or `docs/*.md`. They go out of date and nobody maintains them. Put what a reader must know in the code as a short comment, in a test, or in the pull request description. This file, skills and the product's published docs site are not meant.
