---
name: changelog
description: Required for any changelog entry or announcement. Write a new LLM Gateway changelog entry. Use when the user says "changelog", "changelog entry", "write a changelog", "add a changelog", "announce this feature", or asks to document a shipped feature for the public changelog. Produces the dated markdown file under apps/ui/src/content/changelog with a Nano Banana 3 OpenGraph image via LLM Gateway.
---

# Changelog

Write a public changelog entry for LLM Gateway, in the house style, and generate its OpenGraph image with Nano Banana 3.

## What you need first

Before writing, make sure you understand the feature concretely. If the user only gave a feature name, find the facts — don't guess:

- Read the relevant docs page under `apps/docs/content/` (e.g. `(gateway)/features/<feature>.mdx`).
- Inspect the shipping commit/PR if one is referenced: `git show <sha> --stat`, then read the changed UI/API/gateway files for the exact user-facing behavior.
- Confirm plan gating (free vs Pro vs Enterprise), exact field names, error codes, and any limits. The changelog must be accurate — never invent prices, limits, or capabilities.

## Where entries live

- Entries: `apps/ui/src/content/changelog/<YYYY-MM-DD>-<kebab-slug>.md`
- Images: `apps/ui/public/changelog/<kebab-slug>.png`
- Schema is enforced by `apps/ui/content-collections.ts` — all frontmatter fields below are required (except `draft`).

## Step 1 — Pick the date, id, and slug

- **Date**: today, `YYYY-MM-DD`. Entries sort by date descending, so this puts the entry at the top.
- **id**: the next integer after the current highest, as a plain integer string
  (never a suffixed value like `38b`). Find it with:

  ```bash
  rg --no-filename '^id:' apps/ui/src/content/changelog/*.md | sed 's/[^0-9]//g' | sort -n | tail -1
  ```

  Use that number + 1. `apps/ui/src/content/content-ids.spec.ts` fails on
  duplicate ids, so run it after adding the entry:

  ```bash
  npx vitest run apps/ui/src/content/content-ids.spec.ts
  ```

  If it reports a pre-existing duplicate, report it and still choose an unused id
  above the current maximum; do not silently renumber published entries.

- **slug**: short kebab-case, feature-focused (e.g. `custom-model-catalog`). The slug must match the filename suffix and the `image.src` filename, and becomes the URL `/changelog/<slug>`.

## Step 2 — Write the markdown file

Frontmatter (YAML), then the body. Entries are plain Markdown — **no MDX/JSX components** (no `<Callout>`); use bold inline notes instead.

```markdown
---
id: "<next-id>"
slug: "<slug>"
date: "<YYYY-MM-DD>"
title: "<Title Case, ~3–7 words>"
summary: "<1–3 sentences: what shipped, the concrete benefit, and the plan if gated. This is the OG description and the listing blurb.>"
tags: ["llmgateway"]
image:
  src: "/changelog/<slug>.png"
  alt: "<Descriptive alt text: the feature and what the image shows>"
  width: 1536
  height: 1024
  useAsSocialCard: true
---

<Opening paragraph: the problem this solves, then the one-line statement of what shipped. Bold the feature name once.>

## <Section header — verb-led or outcome-led>

<Body. Prefer a table for field/option references and a fenced code block for an API example.>

---

**[<Docs link> →](https://docs.llmgateway.io/...)** | **[<Secondary CTA> →](https://llmgateway.io/...)**
```

Set `tags` to every product substantively covered: `llmgateway`, `devpass`,
`lounge`, or `airside`. Use multiple tags for roundups. Former Chat/Playground
features belong to `lounge`; a generic "try it" link alone does not earn a tag.

### House style (match existing entries)

Read the two or three most recent files in `apps/ui/src/content/changelog/` before writing, and mirror their tone:

- **Lead with the problem, then the fix.** First paragraph names the pain; the next sentence states what shipped.
- **Benefits over features, specific over vague.** "about 50% cheaper", "rejected with `400` before any data leaves the gateway" — not "improved efficiency".
- **Confident and plain.** Active voice. No exclamation points. No "very/really/simply". No buzzwords ("streamline", "seamless", "revolutionary").
- **Show the API.** Include a realistic `curl` or JSON example when there's a request-level change. Use `https://api.llmgateway.io/v1/...` and `$LLM_GATEWAY_API_KEY`.
- **Use a table** for fields, options, strategies, or tiers.
- **State plan gating explicitly** (e.g. "Available on the **Enterprise plan**").
- **Close with a footer link line**: a verified docs link and one verified
  secondary CTA, separated by `|` and bolded.
- Keep section headers in `##`. Keep it scannable — short paragraphs, bullets for lists of behaviors.
- Never name customers or cite revenue, spend, signup or traffic figures (AGENTS.md "Public repository"), and never hardcode model or provider lists (AGENTS.md "Documentation").

## Step 3 — Generate the OpenGraph image

Follow [the blog image workflow](../blog/SKILL.md#step-3--generate-the-opengraph-image-with-nano-banana-3)
using **Nano Banana 3** (`gemini-nano-banana-3`) through LLM Gateway. Illustrate the
feature on a glossy navy circuit board. Leave the top-left empty. Use 3:2 at
2K, resize to 1536×1024, then composite the official lockup onto the clean
background, changing the destination to the changelog directory:

```bash
.agents/skills/blog/scripts/composite-logo.sh \
  ".context/$slug-bg.png" "apps/ui/public/changelog/$slug.png"
```

Inspect the finished logo, dimensions and social preview. If generation is
blocked, provide the prompt, missing prerequisite and output path.

## Step 4 — Validate

```bash
pnpm format
pnpm exec turbo run build --filter=ui
```

`pnpm format` normalizes the markdown; the `ui` build fails if the frontmatter doesn't match the content-collections schema. Commit only when asked (conventional commit, ≤50-char title), e.g. `docs(changelog): add custom model catalog entry`.
