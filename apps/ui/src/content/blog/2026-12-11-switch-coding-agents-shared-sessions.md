---
id: "blog-switch-coding-agents-shared-sessions"
slug: "switch-coding-agents-shared-sessions"
date: "2026-12-11"
title: "Switch Coding Agents Without Losing Context"
summary: "When a developer switches coding agents, the new agent starts with an empty context and the plan has to be explained again. Shared Sessions keep each coding session at the gateway and start the next one with it, whichever agent runs it. Here is how it works, what is stored and who can see it. Available on the Enterprise plan."
categories: ["Product", "Guides"]
faqs:
  - question: "Can different coding agents share sessions?"
    answer: "Yes, when they send their requests through the same gateway project. LLM Gateway records each coding session and adds the most recent ones to the system prompt of a new session, across the chat completions, Anthropic Messages and Responses endpoints. A session planned in one agent can continue in another without copying anything."
  - question: "What does LLM Gateway store from a coding session?"
    answer: "What the developer typed, the agent's final answer of each turn, the paths of files it changed, and the agent, model and working directory. Tool results and reasoning are not stored, and credentials in known formats are redacted first. Sessions are kept for 1 to 30 days after their last request."
  - question: "Does sharing sessions break prompt caching?"
    answer: "No. The shared context is appended after the agent's own system prompt and stays the same for up to two hours at a time, so the agent's cached prefix is untouched and later turns keep hitting the cache."
  - question: "Can developers see each other's sessions?"
    answer: "Not by default. A developer's agents share that developer's own sessions, based on who created the API key. An admin can widen sharing to the whole project. Sessions never cross projects, and nothing is stored while a zero data retention policy applies."
image:
  src: "/blog/switch-coding-agents-shared-sessions.png"
  alt: "Switching coding agents with shared sessions: a glowing relay baton passing between two terminal windows on a circuit board chip, surrounded by chat bubbles, code files, a folder and a clock"
  width: 1536
  height: 1024
---

Developers rarely use one coding agent anymore. One is better at planning, another is faster at edits, a third lives in the editor. The cost shows up when you switch coding agents in the middle of a task: the session stays behind. The new agent has never seen the plan, the decisions or the files you already changed, so you explain everything again, or it guesses.

**LLM Gateway** now closes that gap with **Shared Sessions**. Every coding agent on a project already sends its requests through the gateway, so the gateway records each session and starts the next one with it, whichever agent runs it.

## Why you lose context when you switch coding agents

A coding agent keeps its transcript on your machine, in its own format. Instruction files such as `AGENTS.md` carry standing rules across tools, but not what happened an hour ago: which approach you chose, what the agent already tried, where it stopped.

That leaves three workarounds. Paste a summary into the next agent. Ask the first agent to write its state to a file before you leave. Or stay in one agent even when another one suits the step better. All three put the handoff on the developer.

## See it: plan in Claude Code, build in Codex

<video src="/changelog/shared-sessions-demo.webm" poster="/blog/switch-coding-agents-shared-sessions.png" controls playsinline preload="metadata" style="width: 100%; border-radius: 12px; margin: 1.5rem 0;">
</video>

The recording runs the same two commands twice in the same repository, with agent wait times shortened. First a plan is agreed in Claude Code: refund retries send an `X-Retry-Budget` header, stop after 4 attempts and back off from 250 ms. Then Codex is asked to implement "the plan we agreed on".

| Shared Sessions | What Codex did                                                                  |
| --------------- | ------------------------------------------------------------------------------- |
| Off             | Invented its own policy: 3 retries, backoff from 500 ms, no `X-Retry-Budget`.   |
| On              | Implemented the agreed plan: `X-Retry-Budget`, 4 attempts, backoff from 250 ms. |

Nothing else changed between the two runs. No file was written by the first agent, no summary was pasted, and both agents used the same API key.

## How shared sessions work

1. A coding agent sends a tool-calling request with a session id. The gateway recognizes the agent and reads the session id it already sends.
2. On the session's first request, the gateway appends the most recent earlier sessions from the same working directory to the end of the system prompt. Directories match by path or by name, and sessions whose directory is unknown are included.
3. When the request completes, the gateway stores what it added to the session.

The appended block is plain text and marked as reference data:

```xml
<shared_sessions>
Earlier coding sessions on this project, shared by LLM Gateway...

<session agent="Claude Code" author="you" last_active="2026-12-11T10:30Z"
         workspace="/Users/dev/payments-api">
Task: Plan only, no code: refund retries use header X-Retry-Budget...
Last answer: Retry failed refund requests up to 4 total attempts...
</session>
</shared_sessions>
```

It works on `/v1/chat/completions`, `/v1/messages` and `/v1/responses`, so an agent that speaks the Anthropic format shares with one that speaks the OpenAI format. Developers keep their key and install nothing. A response to a request that received sessions carries an `x-llmgateway-shared-sessions` header with their count.

## What is stored, and what is not

| Stored                                        | Not stored                               |
| --------------------------------------------- | ---------------------------------------- |
| What the developer typed, per message         | Tool results and command output          |
| The agent's final answer of each turn         | Files the agent read                     |
| Paths of files changed by edit or patch calls | Reasoning                                |
| Agent, model, working directory, timestamps   | Text the agent's harness adds on its own |

Messages and answers are stored as written, so a file the developer pasted or the agent quoted is kept with them. Credentials in known formats are redacted before anything is written. Sessions are kept for 1 to 30 days after their last request, in storage separate from request logs, and you can delete any of them from the dashboard. A deleted session is removed at once, and sessions that received it drop it on their next request.

## Who shares with whom

Sharing has two scopes, set per project:

- **Each developer** (default). A developer's agents share that developer's own sessions, based on who created the API key.
- **Whole project**. Every key in the project starts with every session, labelled as a teammate's where it is one. Use it for a team that shares its work anyway: what one developer typed becomes context for another developer's agent.

Sessions never leave their project. Only recognized coding agents take part, so other traffic on the same key is never changed. Setting changes and deletions land in the [audit log](https://docs.llmgateway.io/features/audit-logs), and nothing is recorded or shared while a [zero data retention](https://docs.llmgateway.io/features/compliance) policy applies or on the [EU endpoint](/blog/llm-data-residency).

## Prompt caching keeps working

Coding agents depend on prompt caching, and a changing system prompt would break it. Two choices keep the cache intact:

- The block goes **after** the agent's own system prompt, so the agent's cached prefix is untouched.
- A session keeps its context for up to two hours before the gateway rebuilds it. The same text is sent on every turn in between, so later turns keep hitting the cache.

The block adds at most about 2,000 input tokens. Sessions recorded after a session started reach it through MCP instead.

## Read sessions on demand with MCP

The [LLM Gateway MCP server](https://docs.llmgateway.io/developers/mcp) has two read-only tools for agents that need more than the automatic context: `list-shared-sessions` returns recent sessions with their task, last answer and changed files, and `get-shared-session` returns every stored request and answer of one. Both follow the project's sharing scope and incur no model charges.

## Turn on shared sessions

1. Open the project, then **Settings → Shared Sessions**.
2. Turn on **Share sessions between coding agents**.
3. Choose who shares and how long sessions are kept, then save.

Shared Sessions are available on the **Enterprise plan**, off by default and enabled per project.

## Switch coding agents without starting over

- **[Talk to us about Enterprise](https://llmgateway.io/enterprise)**
- **[Shared sessions docs](https://docs.llmgateway.io/features/shared-sessions)**
- Related: [Enterprise CLI: SSO login and organization skills](/blog/enterprise-cli-browser-login-organization-skills)
