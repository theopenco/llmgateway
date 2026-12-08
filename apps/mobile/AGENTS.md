# Lounge for iOS (`apps/mobile`)

Bare React Native app, iOS only. Payments stay on the web. `README.md` holds the full run, e2e and release notes; `package.json` scripts are the source of truth for commands.

## Stack

- Tests use Jest (`jest.config.js`, `jest --runInBand`) with `@testing-library/react-native`, not vitest. Tests live in `src/__tests__/*.test.ts(x)`; shared native-module mocks go in `jest.setup.ts`.
- API types are generated, not hand-written: `src/lib/api/v1.d.ts` and `src/lib/api/gateway.d.ts` (gitignored).
- Canvas rendering uses a bundle from the playground: `canvas:bundle` runs `pnpm --filter playground build:native-canvas`, which writes `src/generated/`.

## After changing apps/api or apps/gateway routes

1. Refresh the specs: `pnpm --filter api generate` and `pnpm --filter gateway generate` (writes each app's `openapi.json`).
2. Regenerate the types: `pnpm --filter mobile generate`.
3. Run the build in step 3 of the verify order to catch call sites the change broke.

`pnpm exec turbo run build --filter=mobile` builds `api` through its devDependency but not `gateway`, so refresh the gateway spec yourself.

## Verify order

1. `pnpm --filter mobile lint`
2. `pnpm --filter mobile test`
3. `pnpm exec turbo run build --filter=mobile` (generate, canvas bundle, `tsc`, e2e `tsc`)
4. Maestro on a simulator: `maestro test apps/mobile/e2e/<flow>.yaml`

## Maestro e2e

- Run against an isolated stack from the root `AGENTS.md`. Set `LOUNGE_API_URL`, `LOUNGE_GATEWAY_URL` (including `/v1`), `LOUNGE_WEB_URL` and `LOUNGE_ACCOUNT_URL` when building the app; without them the build hits production.
- Restart Metro with `--reset-cache` after changing those values.
- Run flows one at a time on a dedicated test simulator: they clear its Keychain.
- Mock upstreams and launchers (`test:upstream`, `test:gateway`, `test:api`, `test:account-api`, `test:video-worker`) and per-flow fixtures and order are in `README.md`.

## Local run

`pnpm --filter mobile pods`, then `pnpm --filter mobile start` and `pnpm --filter mobile ios`.
