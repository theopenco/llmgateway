# Coding-agent matrix

Drives the real Codex, OpenCode and Claude Code CLIs against a gateway and
prints a pass/fail table. It bills real provider usage and needs the CLIs, so
it never runs in CI. Each CLI gets an isolated home under the system temp dir;
your own `~/.codex`, `~/.claude` and `~/.config/opencode` are never read or
written.

The CLIs run without a sandbox and with approvals off. They get only the gateway
key and their own settings (`cli-env.ts`), but they run as your user, so they can
still read your files by absolute path and the environment of your other
processes. Use a container or a separate user when that matters. The matrix
refuses to start while its own environment holds variables it does not need, hence
`env -i` below.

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
A=$(mktemp -d)
# The real node directory: version-manager shims need your own HOME.
N=$(dirname "$(node -p process.execPath)")
# The CLIs' install scripts run with whatever environment the installing shell
# has, so install them from a clean one too.
env -i PATH="$N:$PATH" HOME="$A" npm install --prefix "$A" \
  @openai/codex@0.179.0 opencode-ai@1.19.6 @anthropic-ai/claude-code@2.1.355
cd packages/scripts
env -i PATH="$PATH" HOME="$HOME" LLM_GATEWAY_API_KEY=test-token \
  pnpm coding-agents-matrix --base-url http://localhost:4001 \
  --bin-dir "$A/node_modules/.bin" --models azure/gpt-6-luna --out ../../.context/agents
```

This spends money when the local gateway has a real provider key. Any other
address, production included, also needs `--allow-remote`: ask before a paid run
and use a key made for the test. The CLIs' homes and repos are deleted at the
end, also after Ctrl-C or a closed terminal (`--keep-work` keeps them); only
`kill -9` leaves them behind. The transcripts in `--out` stay and can contain the
gateway key, so delete them when you are done.

The matrix prints an estimated cost before the first CLI starts: list price, no
caching, token counts from earlier runs. It is not a limit.

Against a local gateway add `--accounting` (and `DATABASE_URL` to the `env -i`
line) to compare the tokens each CLI reports with the gateway's log rows. Rows are matched on
the `x-llmgateway-scenario` header the harness sends.

## Faults

`fault-proxy.ts` sits in front of an Azure resource and injects 429, timeout,
content filter, missing deployment (404), no quota (400), 408, 424, 500 or a cut
stream. Run a second local gateway with `LLM_AZURE_BASE_URL=http://localhost:14199`, an empty
`LLM_AZURE_RESOURCE` and `ALLOW_INSECURE_PROVIDER_URLS=true`, then:

```bash
LLM_AZURE_RESOURCE=<resource> pnpm exec tsx src/coding-agents/fault-proxy.ts
env -i PATH="$PATH" HOME="$HOME" LLM_GATEWAY_API_KEY=test-token \
  pnpm coding-agents-matrix --base-url http://localhost:<fault-gateway-port> \
  --bin-dir "$A/node_modules/.bin" --scenarios fault \
  --fault-control http://localhost:14199 --faults 429,content_filter,404,timeout
```

The proxy listens on 127.0.0.1 only and stops after 30 minutes without a request
(`--idle-minutes`).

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
