# Coding agent token benchmark

Measures how many tokens Empryo, Claude Code and OpenCode spend to fix the same
real bugs with the same models, all billed through LLM Gateway.

## What it runs

- **Tasks**: three merged bug fixes from [honojs/hono](https://github.com/honojs/hono),
  listed in `tasks.json`. Each run starts from the parent of the fix commit, with no
  git history, and gets an issue-style prompt that does not name the files to change.
- **Grading**: after the agent exits, the fix commit's own test file is copied over the
  agent's copy and run with vitest. A run counts as solved only if those upstream tests pass.
- **Models**: `models.json`, each pinned to one provider across agents.
- **Agents**: installed CLIs run headless with explicit settings.
  - Claude Code: `claude -p --dangerously-skip-permissions --output-format json`, with
    `ANTHROPIC_BASE_URL=https://api.llmgateway.io` and every model slot (Opus, Sonnet,
    Haiku, subagents) set to the model under test. Updates and nonessential traffic are off.
  - OpenCode: `opencode run --auto --format json` with the built-in `llmgateway`
    provider. `small_model` is set to the model under test. Updates and sharing are off.
  - Empryo: `empryo --headless --json --mode auto` with the built-in `llmgateway` provider,
    version 3.11.0-beta or later (`empryo update`); each run's `result.json` records the exact
    `agentVersion` and the `agentConfig` it ran with. Its fresh config sets the Anthropic
    prompt cache to five minutes (`cache.ttl: "5m"`), the same lifetime Claude Code and
    OpenCode use. Older builds asked for a one-hour cache, which costs 1.6x more per write
    and never pays off on runs that finish in a minute or two.
    The same config disables experimental features (finish check, not-done nudge,
    cold prune, request map, fix history, edit echoes, code mode, learned tool loading,
    heavy-work slots, compact on resume), keeping only the default "instruction edits as
    messages". Skills (auto-manage, autoload, the `skills` tool, live refresh) and
    instruction files (`EMPRYO.md`, `CLAUDE.md`, `AGENTS.md` and the rest) are off, so a
    runner's own Empryo setup cannot add requests or prompt tokens.

Each run gets a fresh `HOME` and a copy of the same task base. A fresh `EMPRYO_HOME`
links to the existing runtime. The project index is prepared before timing.

## How tokens are counted

Every agent talks to `https://api.llmgateway.io` through `HTTPS_PROXY`, pointed at
`proxy.mjs`. The proxy terminates TLS with a local CA (trusted through
`NODE_EXTRA_CA_CERTS`), forwards each request body and records the usage block the
gateway returned (OpenAI chat, Responses or Anthropic Messages format) into
`results/<suite>/<run>/requests.jsonl`. All three agents are measured by the same code,
from the same responses the gateway billed, rather than by their own counters.
Each line also counts the request's messages by role (`roles`: system, user, assistant, tool
results) and the characters of non-tool user content (`userChars`), so text an agent injects
between steps shows up without logging prompt bodies. Compressed request bodies (gzip, deflate,
brotli, zstd) are decoded first. The `2026-11-04` suite ran before that decoding existed: Empryo
3.12 compressed requests, leaving tool counts unknown. That report used completion order,
selecting the first measured call with tools or, failing that, the first measured call with
unknown tools. It rendered unknown counts as zero. New reports use the earliest arriving
measured call with tools, breaking timestamp ties by arrival sequence. No match means `null`.

- **Input tokens** include cached reads and cache writes.
- **Cost** is estimated per request. `models.2026-11-04.json` preserves the November rates.
  New suites copy the dated `models.json` into `suite.json`. Check rates before running.
  Sol and Luna switch tiers above 272,000 input tokens, including cached tokens. The local
  `key-usage.jsonl` ledger records key usage before and after each invocation.
- **Coverage**: `summary.json` retains every result, including unmeasured runs (no usable
  calls) and partial runs (some usage missing). Cancellations and incomplete streams are
  counted separately. Aggregates require one fully measured run per selected agent for
  each task, model and repetition. Missing, duplicate or unexpected agents exclude that
  comparison. Reporting without raw results refuses to overwrite saved summaries.

## Reproduce

Use macOS or Linux with Node 24.2+, pnpm, Bun, git, tar and OpenSSL 3 on `PATH`.
Install workspace dependencies with `pnpm install --frozen-lockfile`. Put `claude` and
`opencode` on `PATH` if selected. Empryo defaults to `~/.empryo/bin/empryo`, not a
`PATH` lookup. Set `EMPRYO_BIN` to the executable inside its runtime's `bin` directory
before both setup and execution to override it.

Use an isolated machine and a dedicated, limited key with organization admin balance
access. Agents run unattended with shell permissions. Runs incur real charges.

```bash
export LLM_GATEWAY_API_KEY=your_key
node scripts/agent-benchmark/setup.mjs
node scripts/agent-benchmark/run.mjs --suite my-run --reps 1 --concurrency 6
node scripts/agent-benchmark/report.mjs my-run
```

`setup.mjs` clones hono, installs each task's base commit, saves the hidden tests and
generates the local CA under `~/agent-benchmark-work` (override with `BENCH_HOME`).
Rerun setup after changing tasks or installing Empryo. It repairs incomplete bases and
renews missing, invalid or nearly expired certificates. If installed, Empryo builds its
code index once per task base, outside the timed run, the way a
project you already work in is indexed. Building the index needs no model: Empryo indexes
before its first request, and setup runs it with a placeholder key so that request is
refused and nothing is billed. Each run copies the base with its index, and `.empryo/` is
excluded from git so the index never shows up in the patch or the grade.

`run.mjs` takes `--agents`, `--models`, `--tasks`, `--reps` and `--concurrency`.
`--timeout-min` bounds the agent (25 minutes by default); `--grade-timeout-min` bounds
Vitest separately (5 minutes). Resume with the same suite name. Changes to agents,
versions, task definitions, rates, deadlines or harness settings require a new suite.

Before queueing and before each job, the runner checks organization credits and the key's
remaining limit against `--min-credits` (default 2). It stops if required data is unavailable
or reported usage since this invocation began reaches `--max-spend`. Both options take
finite nonnegative USD amounts. This is not a hard cap: billing can lag and running jobs
continue. `report.mjs` writes `summary.json` and `summary.md`.

Each completed directory keeps `result.json`, `requests.jsonl` if traffic was observed,
`patch.diff` (staged, unstaged and untracked changes before grading), the grading log and
the tail of the agent's output. Local paths in the patch, grade and tail are replaced
with `$BENCH_HOME` and `~`; `node scripts/agent-benchmark/redact.mjs <suite>`
applies the same redaction to an existing suite.

Only each suite's `summary.json` (every run's tokens, cost, result and version) and
`summary.md` are committed; run directories and `key-usage.jsonl` stay local (`.gitignore`).
