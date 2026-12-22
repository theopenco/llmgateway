# Coding-agent matrix

Drives the real Codex, OpenCode and Claude Code CLIs against a gateway and
prints a pass/fail table. It bills real provider usage and needs the CLIs, so
it never runs in CI. Each CLI gets an isolated home under the system temp dir;
your own `~/.codex`, `~/.claude` and `~/.config/opencode` are never read or
written. The CLIs run with approvals off, so they get only the gateway key and
their own settings, not your shell's environment (`cli-env.ts`).

| CLI id               | Wire format                                                |
| -------------------- | ---------------------------------------------------------- |
| `codex`              | `/v1/responses` (streaming, Codex's own tools)             |
| `opencode-chat`      | `/v1/chat/completions` (`@ai-sdk/openai-compatible`)       |
| `opencode-responses` | `/v1/responses` (`@ai-sdk/openai`)                         |
| `claude`             | `/v1/messages` (`ANTHROPIC_BASE_URL` pointed at a gateway) |

Scenarios: `session` (fix a bug, run tests, resume with a dependent second
turn), `image`, `large-context` (~150k tokens), `reasoning` (high effort, two
turns), `cancel` (interrupt mid-stream, then continue the session), `fault` and
`fallback` (need the fault proxy below).

```bash
npm install --prefix /tmp/agents @openai/codex opencode-ai @anthropic-ai/claude-code
cd packages/scripts
LLM_GATEWAY_API_KEY=... pnpm coding-agents-matrix \
  --base-url https://api.llmgateway.io --bin-dir /tmp/agents/node_modules/.bin \
  --models azure/gpt-6-luna --out ../../.context/agents
```

Against a local gateway add `--accounting` (with `DATABASE_URL` set) to compare
the tokens each CLI reports with the gateway's log rows. Rows are matched on
the `x-llmgateway-scenario` header the harness sends.

## Faults

`fault-proxy.ts` sits in front of an Azure resource and injects 429, timeout,
content filter, missing deployment (404), no quota (400), 408, 424, 500 or a cut
stream. Run a second local gateway with `LLM_AZURE_BASE_URL=http://localhost:14199`, an empty
`LLM_AZURE_RESOURCE` and `ALLOW_INSECURE_PROVIDER_URLS=true`, then:

```bash
LLM_AZURE_RESOURCE=<resource> pnpm exec tsx src/coding-agents/fault-proxy.ts
pnpm coding-agents-matrix --base-url http://localhost:<fault-gateway-port> \
  --scenarios fault --fault-control http://localhost:14199 --faults 429,content_filter,404,timeout
```

`fault` takes a pinned model (`azure/gpt-6-luna`) and checks that the CLI stops
with an error and that a provider's 4xx reaches the caller as a 5xx.

`fallback` takes the bare id (`gpt-6-luna`) and checks that another provider
answers. The gateway needs a key for a second provider, and Azure must rank
first: insert a local `discount` row with `provider = 'azure'` and
`discount_percent = 0.5`. After a failure the gateway routes around Azure for a
few minutes, so restart it and flush Redis between runs, with one CLI and one
fault each; the check fails when Azure was never tried.

CLIs retry most errors themselves, so a `timeout` run takes minutes; lower the
fault gateway's `AI_TIMEOUT_MS` and `AI_STREAMING_TIMEOUT_MS` to keep it short.
