---
id: "blog-artex-ai-penetration-testing"
slug: "artex-ai-penetration-testing"
date: "2026-12-30"
title: "Artex: AI Penetration Testing and Two Observations"
summary: "Artex is an open-source AI penetration testing tool. It reported two low-severity, unverified observations about LLM Gateway. Neither is a confirmed vulnerability."
categories: ["Engineering"]
---

[Artex](https://github.com/BaaRai/ARTEX) is an open-source, self-hosted AI penetration testing tool. You give it a goal and a scope. One AI agent plans the work, and others carry it out with real security tools. It works with different language models and can attach the recorded web traffic to what it reports.

## What Artex reported about LLM Gateway

Artex reported two observations about **LLM Gateway**:

- **A development URL in public API documentation.** Low severity, unverified.
- **Internal service names in public-facing content.** Low severity, unverified.

Neither is a confirmed vulnerability.
