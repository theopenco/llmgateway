---
name: verify
description: End-to-end check of a change against a running local LLM Gateway stack: launch services, drive the API, gateway, dashboard or playground like a user, and capture seeded-data screenshots in light and dark. Use when locally reproducing a change, taking screenshots, or checking a workflow end to end. Not for unit tests alone (testing) or managing ports and containers alone (local-stack).
---

# Verify a change

Use the repository's current implementation and `AGENTS.md` as the source of
truth. Do not reuse ports, containers, credentials, or commands remembered from
another worktree.

## Launch

Follow the `local-stack` skill for the slot, `.envrc`, `docker compose -p`
startup and port checks. Never start or reset the default shared stack from a
worktree. Then build and launch only what the change needs:

```bash
pnpm build:core
pnpm exec turbo run dev --env-mode=loose
```

Confirm the startup logs show your ports, not the defaults.

## Drive and capture

- Use seeded accounts and tokens from the `testing` skill.
- Verify the changed behavior through the same surface a user exercises. Pin a
  gateway provider and set `x-no-fallback: true` when provider-specific behavior
  matters.
- Use an available browser automation tool for UI verification. A local
  Playwright script runs from an app that declares `@playwright/test`.
- UI changes: before calling it done, screenshot each changed route in light and
  dark at desktop and mobile widths, look at every screenshot, and click each
  CTA or link you added or touched. PR embedding rules live in the
  `pull-request` skill.
- Capture only seeded local data. Resolve screenshot output paths from the tool
  being used instead of assuming a tool-specific directory.

Record the exact commands, URLs, and observed result. Do not describe a check as
passing unless it ran successfully.

## Clean up

Stop what this session started with `scripts/dev-reset.sh` (see `local-stack`).
Never tear down the default shared stack or a stack that was already running.
