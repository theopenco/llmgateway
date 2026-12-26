# Contributing to LLM Gateway

Thanks for helping. This guide covers how to report issues, set up the repo, and get a pull request merged.

By taking part you agree to follow our [Code of Conduct](CODE_OF_CONDUCT.md).

## Ways to contribute

| You want to                 | Do this                                                                                                   |
| --------------------------- | --------------------------------------------------------------------------------------------------------- |
| Report a bug                | Open a [bug report](https://github.com/theopenco/llmgateway/issues/new?template=bug_report.yml)           |
| Suggest a feature           | Open a [feature request](https://github.com/theopenco/llmgateway/issues/new?template=feature_request.yml) |
| Request a model             | Open a [model request](https://github.com/theopenco/llmgateway/issues/new?template=new_model.yml)         |
| Fix the docs                | Edit `apps/docs/content` and open a pull request                                                          |
| List your inference service | Register on [Airside](https://airside.llmgateway.io); we do not accept pull requests that add providers   |
| Report a vulnerability      | Follow [SECURITY.md](SECURITY.md); never open a public issue                                              |
| Ask a question              | Join [Discord](https://llmgateway.io/discord) or read the [docs](https://docs.llmgateway.io)              |

For anything larger than a small fix, open an issue first so we can agree on the approach before you write code.

## Set up the repo

You need [Node.js and pnpm](.tool-versions) at the pinned versions (Node.js 26.15.1, pnpm 10.28.1), and Docker with Compose v2.

```bash
cp -n .env.example .env   # production template; apply the local overrides below
```

`.env.example` is written for deployments. The local compose stack runs Postgres as `postgres/pw` on `localhost:5432/db` and Redis without a password, so set these three lines in `.env` before starting the dev servers (otherwise `pnpm dev` answers `503 Starting: waiting for Postgres and Redis` and the worker logs `getaddrinfo ENOTFOUND postgres`):

```dotenv
DATABASE_URL=postgres://postgres:pw@localhost:5432/db
REDIS_PASSWORD=
STORAGE_REDIS_PASSWORD=
```

Leave `DEV_PLAN_CREDITS_MULTIPLIER` **commented out** unless you are intentionally changing plan maths: `.env.example` ships `=3`, while the code default is `2` (`packages/shared/src/dev-plans.ts`), and `apps/api/src/stripe.spec.ts` expects the code default.

```bash
pnpm install               # first install downloads the mobile app's native assets (RaTeX XCFramework, tree-sitter grammars) from GitHub
pnpm run setup             # runs docker compose down -v first! Then starts Postgres/Redis, pushes schema, seeds the DB
pnpm dev                   # starts every app and service
```

> **`pnpm run setup` deletes data.** It runs `docker compose down -v` before starting Postgres and Redis, which removes the volumes of the `llmgateway` compose project. To run an isolated stack beside other worktrees, see `.agents/skills/local-stack/SKILL.md`.

| Service   | Port | Service | Port |
| --------- | ---- | ------- | ---- |
| Dashboard | 3002 | Admin   | 3006 |
| Lounge    | 3003 | Airside | 3007 |
| DevPass   | 3004 | Gateway | 4001 |
| Docs      | 3005 | API     | 4002 |

See the [repository map](README.md#repository-map) for what lives where.

Smoke check after `pnpm dev`:

```bash
curl http://localhost:4001/                                  # {"message":"OK",...}
curl -s http://localhost:4001/v1/models | head -c 120        # model catalogue JSON
```

## Make your change

- Branch off `main`.
- Write TypeScript without `any`, and indent with tabs.
- Update the docs in `apps/docs` when you change user-visible behavior. Link to the [models page](https://llmgateway.io/models) instead of listing models or providers.
- Add or update tests for the behavior you change.

## Check it

Run these from the repository root:

```bash
pnpm format       # auto-fixes formatting and lint issues (tabs, prettier, eslint --fix)
pnpm lint         # catches what format cannot fix; warnings do not fail
pnpm build        # builds everything, including the Next.js apps and docs
pnpm test:unit    # builds core, clones the `test` database per worker, runs all *.spec.ts
```

`pnpm test:unit` runs the whole unit suite and needs the Docker services from `pnpm run setup`. To run a single file or package while iterating, use vitest from the repo root:

```bash
pnpm exec vitest run packages/models
pnpm exec vitest run apps/gateway/src/airside-models.spec.ts
```

See `.agents/skills/testing/SKILL.md` for test setup and e2e rules.

## Open a pull request

- Use a [conventional commit](https://www.conventionalcommits.org) title of at most 50 characters, for example `fix(gateway): retry on provider timeout`.
- Fill in the [pull request template](.github/pull_request_template.md): the problem and approach, how you verified it, and how to roll it back.
- Add before and after screenshots for dashboard UI changes, in light and dark mode.
- Keep each pull request to one topic. Split unrelated changes.
- Never include secrets, API keys or personal data in code, commits, screenshots or logs.

Every pull request gets an automated review and a maintainer review. Reply to or resolve each comment; we merge once checks pass.

## License

The core is licensed under [AGPLv3](LICENSE), and contributions to it are accepted under the same license. Code in `ee/` is under the [Enterprise license](ee/LICENSE).
