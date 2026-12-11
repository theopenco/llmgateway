---
id: "140"
slug: "shared-sessions"
date: "2026-12-11"
title: "Shared Sessions for Coding Agents"
summary: "Switch coding agents without starting over. The gateway records each coding session and starts the next one with it, whichever agent runs it, across the chat completions, Anthropic Messages and Responses endpoints. Sharing is per developer or per project, with 1 to 30 days of retention. Available on the Enterprise plan."
tags: ["llmgateway"]
image:
  src: "/changelog/shared-sessions.png"
  alt: "Two glowing terminal windows linked by a bridge of light on a circuit board chip, surrounded by chat bubbles, a code file, a folder and a shield on small pedestals"
  width: 1536
  height: 1024
---

A coding session lives in the agent that ran it. Agree on a plan in one coding agent, switch to another to build it, and the second one starts from nothing: it asks for the plan again or makes up its own. **Shared Sessions** keep that context at the gateway, so every coding agent on a project starts with what the others already did.

<video src="/changelog/shared-sessions-demo.webm" poster="/changelog/shared-sessions.png" controls playsinline preload="metadata" style="width: 100%; border-radius: 12px; margin: 1.5rem 0;">
</video>

The recording runs the same two commands twice in the same repository: a plan agreed in Claude Code, then an implementation requested from Codex. With sharing off, Codex invents a different retry policy. With sharing on, it implements the agreed header, attempt cap and backoff. Agent wait times are shortened.

## How It Works

Every coding agent on a project already sends its requests through LLM Gateway. With Shared Sessions on, the gateway:

1. Records each session: what the developer asked, the agent's final answers and the files it changed.
2. Adds the most recent sessions from the same working directory to the system prompt of a new session, marked as reference data. Directories match by path or by name, and sessions whose directory is unknown are included.
3. Sends the same text on every turn for up to two hours at a time, so provider prompt caches stay warm.

It works across `/v1/chat/completions`, `/v1/messages` and `/v1/responses`, so agents that speak different API formats share with each other. Developers keep their API key and change nothing. A response to a request that received sessions carries `x-llmgateway-shared-sessions` with their count.

## What You Control

| Setting           | Options                                                                                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who shares        | **Each developer** (default): a developer's agents share that developer's own sessions. **Whole project**: every key in the project starts with every session. |
| Retention         | 1 to 30 days after a session's last request                                                                                                                    |
| Automatic context | On, or off to keep sessions reachable through MCP only                                                                                                         |

Sessions never leave their project. Credentials in known formats are redacted before anything is stored. Tool results are not stored; a file is kept only where a developer pasted it or the agent quoted it. Owners, admins and project admins read and delete sessions under **Settings → Shared Sessions**, and setting changes and deletions land in the audit log. Nothing is recorded or shared while a zero data retention policy applies, or on the EU endpoint.

## Read Sessions From an Agent

The LLM Gateway MCP server gains two read-only tools for agents that need more than the automatic context:

| Tool                   | Returns                                                                |
| ---------------------- | ---------------------------------------------------------------------- |
| `list-shared-sessions` | Recent sessions with their task, latest request, last answer and files |
| `get-shared-session`   | Every stored request and answer of one session, in order               |

Shared Sessions are available on the **Enterprise plan**, off by default and enabled per project.

---

**[Read the docs →](https://docs.llmgateway.io/features/shared-sessions)** | **[Talk to us about Enterprise →](https://llmgateway.io/enterprise)**
