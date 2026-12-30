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

Follow [Develop locally](README.md#develop-locally) for the [Node.js and pnpm versions](.tool-versions), local database settings, setup and smoke checks. **Setup deletes existing Compose data.** See [Local services](README.md#local-services) for ports and the [repository map](README.md#repository-map) for source directories.

Keep `DEV_PLAN_CREDITS_MULTIPLIER=3` active in `.env.example` for self-hosters. Comment it out only in your local `.env` and unset any shell override: [the Stripe tests](apps/api/src/stripe.spec.ts) expect [the code default](packages/shared/src/dev-plans.ts) of 2.

## Make your change

- Branch off `main`.
- Write TypeScript without `any`, and indent with tabs.
- Update the docs in `apps/docs` when you change user-visible behavior. Link to the [models page](https://llmgateway.io/models) instead of listing models or providers.
- Add or update tests for the behavior you change.

## Check it

Run these from the repository root:

```bash
pnpm format       # fix formatting and lint issues
pnpm lint         # catch what format cannot fix
pnpm build        # build the workspace
pnpm test:unit    # build core packages and run Vitest with the local services running
```

For a focused check after setup, run `pnpm exec vitest run apps/api/src/stripe.spec.ts`. Use an [isolated stack](.agents/skills/local-stack/SKILL.md) and follow the [testing guide](.agents/skills/testing/SKILL.md) for database-backed tests.

## Open a pull request

- Use a [conventional commit](https://www.conventionalcommits.org) title of at most 50 characters, for example `fix(gateway): retry on provider timeout`.
- Fill in the [pull request template](.github/pull_request_template.md): the problem and approach, how you verified it, and how to roll it back.
- Add before and after screenshots for dashboard UI changes, in light and dark mode.
- Keep each pull request to one topic. Split unrelated changes.
- Never include secrets, API keys or personal data in code, commits, screenshots or logs.

Every pull request gets an automated review and a maintainer review. Reply to or resolve each comment; we merge once checks pass.

## License

The core is licensed under [AGPLv3](LICENSE), and contributions to it are accepted under the same license. Code in `ee/` is under the [Enterprise license](ee/LICENSE).
