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

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-theopenco-llmgateway-b0f8b4b0/badge.svg)](https://www.tensorblock.co/mcp/servers/github-theopenco-llmgateway-b0f8b4b0)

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

You need Node.js, pnpm and Docker.

```bash
cp .env.example .env       # local configuration
pnpm i && pnpm run setup   # install, start Postgres and Redis, create and seed the database
pnpm dev                   # start every app and service
```

On WSL2, enable Docker Desktop's WSL integration first.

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
