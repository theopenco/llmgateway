<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/ui/public/brand/logo-with-name-white.svg">
    <img alt="LLM Gateway" src="apps/ui/public/brand/logo-with-name-black.svg" width="320">
  </picture>
</p>

<p align="center">
  <b>One API for every LLM.</b><br>
  Open-source gateway to route, fall back, and track the cost of every model request.
</p>

<p align="center">
  <a href="https://llmgateway.io">Website</a> ·
  <a href="https://docs.llmgateway.io">Docs</a> ·
  <a href="https://llmgateway.io/models">Models</a> ·
  <a href="https://llmgateway.io/discord">Discord</a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-0d9488"></a>
  <a href="https://llmgateway.io/discord"><img alt="Discord" src="https://img.shields.io/badge/chat-Discord-7c3aed"></a>
  <a href="CONTRIBUTING.md"><img alt="PRs welcome" src="https://img.shields.io/badge/PRs-welcome-4d7c0f"></a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/hero-dark.svg">
  <img alt="Your app sends OpenAI or Anthropic style requests to LLM Gateway, which routes them to chat, image, video, audio and embedding models" src=".github/assets/readme/hero-light.svg">
</picture>

## Quick start

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/quickstart-dark.svg">
  <img alt="Get an API key, point your SDK at the gateway, pick any model" src=".github/assets/readme/quickstart-light.svg">
</picture>

Use the [hosted version](https://llmgateway.io) or [self-host](#self-host) it. Then send a request:

```bash
curl https://api.llmgateway.io/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \
  -d '{
    "model": "gpt-4o",
    "messages": [{ "role": "user", "content": "Hello!" }]
  }'
```

Already using the OpenAI SDK? Change the base URL:

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://api.llmgateway.io/v1",
  apiKey: process.env.LLM_GATEWAY_API_KEY,
});
```

Self-hosting? Use `http://localhost:4001/v1` instead. Anthropic clients work too through [`/v1/messages`](https://docs.llmgateway.io/features/anthropic-endpoint). More languages are in the [quickstart](https://docs.llmgateway.io/quick-start).

## Features

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/features-dark.svg">
  <img alt="Drop-in compatible API, automatic fallback, cost on every response, usage analytics, budgets and limits, self-hostable" src=".github/assets/readme/features-light.svg">
</picture>

See every feature in the [docs](https://docs.llmgateway.io).

## Self-host

Run the whole stack (UI, API, gateway, PostgreSQL and Redis) in one container:

```bash
export LLM_GATEWAY_SECRET="$(openssl rand -base64 32 | tr -d '\n')"
export GATEWAY_API_KEY_HASH_SECRET="$(openssl rand -base64 32 | tr -d '\n')"
./scripts/run-unified-container.sh
```

<details>
<summary>Prefer a plain <code>docker run</code>?</summary>

Use Docker named volumes. Do not bind-mount a host directory to `/var/lib/postgresql/data`: PostgreSQL needs to set permissions on it, which fails on some host filesystems.

```bash
docker volume create llmgateway_postgres
docker volume create llmgateway_redis

docker run -d \
  --name llmgateway \
  --restart unless-stopped \
  -p 3002:3002 \
  -p 3003:3003 \
  -p 3005:3005 \
  -p 3006:3006 \
  -p 3007:3007 \
  -p 4001:4001 \
  -p 4002:4002 \
  -v llmgateway_postgres:/var/lib/postgresql/data \
  -v llmgateway_redis:/var/lib/redis \
  -e AUTH_SECRET="$LLM_GATEWAY_SECRET" \
  -e GATEWAY_API_KEY_HASH_SECRET="$GATEWAY_API_KEY_HASH_SECRET" \
  ghcr.io/theopenco/llmgateway-unified:latest
```

</details>

For production, use [Docker Compose or Kubernetes](https://docs.llmgateway.io/self-host).

## Develop locally

Install Docker with Compose and the Node.js and pnpm versions in [`.tool-versions`](.tool-versions). On WSL2, enable Docker Desktop’s WSL integration. With Colima, make sure the checkout is mounted so PostgreSQL can read [the initialization script](packages/db/init/init.sql).

> **Use a fresh local stack.** `pnpm run setup` runs `docker compose down -v`, which deletes the Compose project’s PostgreSQL and Redis data. If you already have local data, use the [isolated stack instructions](.agents/skills/local-stack/SKILL.md) instead.

From the repository root, in a shell without database or Redis overrides:

```bash
pnpm install
cp -n .env.example .env
```

In your local `.env`, replace the database URL and clear both Redis passwords to match [Compose](docker-compose.yml). Comment out the two settings shown below so the seed script and gateway use the same development key configuration and tests use the default multiplier of 2. Leave the [self-hosting template](.env.example) unchanged.

```dotenv
DATABASE_URL=postgres://postgres:pw@localhost:5432/db
REDIS_PASSWORD=
STORAGE_REDIS_PASSWORD=
# GATEWAY_API_KEY_HASH_SECRET=...
# DEV_PLAN_CREDITS_MULTIPLIER=3
```

Use these defaults only for local development. Self-hosted deployments must set their own secret.

```bash
unset GATEWAY_API_KEY_HASH_SECRET DEV_PLAN_CREDITS_MULTIPLIER
pnpm run setup  # first run only: build, reset services, apply schemas and seed the dev database
pnpm dev
```

Once the gateway is ready, check it from another terminal. All three requests should return HTTP 200. The last checks the disposable seed key without calling a model.

```bash
curl -fsS http://localhost:4001/
curl -fsS -o /dev/null -w '%{http_code}\n' http://localhost:4001/v1/models
curl --noproxy '*' -fsS -o /dev/null -w '%{http_code}\n' -H 'Authorization: Bearer test-token' http://127.0.0.1:4001/v1/key
```

For later sessions, run `docker compose up -d`, `pnpm wait-for-services` and `pnpm dev` instead of resetting the data.

### Local services

Compose starts the three required data services. `pnpm dev` starts the web apps, gateway, API, worker and package watchers. The optional apps have separate start instructions.

| Service                                                         | Purpose                                          | Local address or port                  |
| --------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------- |
| Dashboard                                                       | Manage projects, keys and usage                  | http://localhost:3002                  |
| Lounge                                                          | Chat and create media                            | http://localhost:3003                  |
| DevPass                                                         | Manage coding subscriptions                      | http://localhost:3004                  |
| Docs                                                            | Browse guides and API reference                  | http://localhost:3005                  |
| Admin (enterprise)                                              | Manage accounts and operations                   | http://localhost:3006                  |
| Airside                                                         | Manage provider listings and pricing             | http://localhost:3007                  |
| Gateway                                                         | Route model requests                             | http://localhost:4001                  |
| Realtime                                                        | WebSocket sessions on the gateway                | `ws://localhost:4001/v1/realtime`      |
| API                                                             | Handle sign-in and dashboard requests            | http://localhost:4002                  |
| Gateway metrics                                                 | Expose Prometheus metrics                        | http://localhost:9090/metrics          |
| Worker                                                          | Process logs, billing and background jobs        | No HTTP listener by default            |
| PostgreSQL (required)                                           | Store app data (`db`) and test data (`test`)     | `localhost:5432` (PostgreSQL)          |
| Redis (required)                                                | Cache data and queue work                        | `localhost:6379` (Redis)               |
| Storage Redis (required)                                        | Persist Responses API state and cached responses | `localhost:6479` (Redis)               |
| [Lounge for iOS](apps/mobile/README.md) (optional)              | Bundle the native client with Metro              | `localhost:8081` (Metro, not a web UI) |
| [Blood gateway](apps/gateway-blood/README.md#run-it) (optional) | Run the experimental gateway separately          | `localhost:4011` (example HTTP port)   |

See [Contributing](CONTRIBUTING.md) for tests and the pull request workflow.

## Repository map

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/readme/architecture-dark.svg">
  <img alt="Repository map: Next.js apps call the API, client apps call the Gateway, the Worker runs background jobs, all backed by PostgreSQL and Redis" src=".github/assets/readme/architecture-light.svg">
</picture>

<details>
<summary>Folder list</summary>

| Path              | What it is                                 |
| ----------------- | ------------------------------------------ |
| `apps/gateway`    | API gateway that routes LLM requests       |
| `apps/api`        | Hono backend for the dashboards            |
| `apps/worker`     | Background jobs: billing, stats, retention |
| `apps/ui`         | Dashboard                                  |
| `apps/playground` | Lounge, the AI chat app                    |
| `apps/code`       | DevPass: coding plans and dashboard        |
| `apps/airside`    | Airside, the self-serve provider portal    |
| `apps/docs`       | Documentation site                         |
| `ee/admin`        | Internal admin dashboard                   |
| `packages/db`     | Drizzle ORM schema and migrations          |
| `packages/models` | Model and provider definitions             |
| `packages/shared` | Shared UI, types and utilities             |

</details>

## Contributing

Contributions are welcome. Read the [contributing guide](CONTRIBUTING.md) and our [code of conduct](CODE_OF_CONDUCT.md) first. Report security issues privately as described in [SECURITY.md](SECURITY.md).

We do not accept pull requests that add new providers. Inference providers onboard through [Airside](https://airside.llmgateway.io), our self-serve provider portal.

## License

- **Open source**: core functionality is licensed under [AGPLv3](LICENSE).
- **Enterprise**: features in `ee/` require an Enterprise license; multi-organization administration requires a white-label license. See [ee/LICENSE](ee/LICENSE).

<details>
<summary>Enterprise features</summary>

- Advanced billing and subscription management
- Full request and response payload retention (Retain All Data); other plans are metadata only
- Custom provider key configurations
- Shared sessions between coding agents
- Team and organization management
- Priority support

</details>

For enterprise licensing, contact contact@llmgateway.io.
