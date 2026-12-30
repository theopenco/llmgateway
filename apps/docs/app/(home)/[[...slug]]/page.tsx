import { createRelativeLink } from "fumadocs-ui/mdx";
import {
	DocsPage,
	DocsBody,
	DocsDescription,
	DocsTitle,
} from "fumadocs-ui/page";
import { notFound } from "next/navigation";
import { isValidElement } from "react";

import { LLMCopyButton, ViewOptions } from "@/components/ai/page-actions";
import { EnterpriseCTA } from "@/components/enterprise-cta";
import { Feedback } from "@/components/feedback";
import { JsonLd } from "@/components/json-ld";
import { docsBaseUrl } from "@/lib/base-url";
import { marketingGuideCanonical } from "@/lib/guide-canonical";
import { source } from "@/lib/source";
import { getMDXComponents } from "@/mdx-components";

import { fitTitle } from "@llmgateway/shared/seo-title";

import type { Metadata } from "next";

export async function generateMetadata({
	params,
}: {
	params: Promise<{ slug?: string[] }>;
}): Promise<Metadata> {
	const { slug = [] } = await params;

	const page = source.getPage(slug);

	if (!page) {
		notFound();
	}

	const path = page.url === "/" ? "" : page.url;
	const canonicalUrl =
		marketingGuideCanonical(page.url) ?? `${docsBaseUrl}${path}`;
	const image = ["/docs-og", ...slug, "image.png"].join("/");

	// The root page's frontmatter title composes to a short 46-char <title> via
	// the layout template, so it gets an absolute, keyword-carrying title
	// instead. The visible page H1 (frontmatter title) is unchanged.
	const isRoot = page.url === "/";
	// API reference and dashboard knowledge-base pages reuse feature names
	// ("OCR", "Guardrails"), so their titles get a section qualifier to stay
	// unique against the matching /features page.
	const sectionQualifier =
		"_openapi" in page.data
			? page.path.startsWith("(airside)/")
				? "Airside API Reference"
				: "API Reference"
			: page.url.startsWith("/learn/")
				? "Dashboard Guide"
				: undefined;
	const metaTitle = isRoot
		? "LLM Gateway Documentation — OpenAI-Compatible AI Gateway"
		: sectionQualifier
			? `${page.data.title} — ${sectionQualifier}`
			: page.data.title;

	return {
		metadataBase: new URL(docsBaseUrl),
		title: isRoot
			? { absolute: metaTitle }
			: fitTitle(metaTitle, " | LLM Gateway Docs", ["LLM Gateway"]),
		description: page.data.description,
		alternates: {
			canonical: canonicalUrl,
		},
		openGraph: {
			title: metaTitle,
			description: page.data.description,
			url: canonicalUrl,
			images: image,
			type: "article",
			siteName: "LLM Gateway Docs",
		},
		twitter: {
			card: "summary_large_image",
			title: metaTitle,
			description: page.data.description,
			images: image,
		},
	};
}

const HOW_TO_EXCLUDED = new Set(["FAQ", "Next steps"]);

interface HowToTocItem {
	title: unknown;
	url: string;
}

/** Flattens a table-of-contents title, which may be a React node, to text. */
function nodeText(node: unknown): string {
	if (typeof node === "string" || typeof node === "number") {
		return String(node);
	}
	if (Array.isArray(node)) {
		return node.map(nodeText).join("");
	}
	if (isValidElement<{ children?: unknown }>(node)) {
		return nodeText(node.props.children);
	}
	return "";
}

export default async function Page(props: {
	params: Promise<{ slug?: string[] }>;
}) {
	const params = await props.params;
	const page = source.getPage(params.slug);
	if (!page) {
		notFound();
	}

	const lastUpdate = page.data.lastModified;

	const MDXContent = page.data.body;

	const path = page.url === "/" ? "" : page.url;
	const techArticleSchema = {
		"@context": "https://schema.org",
		"@type": "TechArticle",
		headline: page.data.title,
		description: page.data.description,
		url: marketingGuideCanonical(page.url) ?? `${docsBaseUrl}${path}`,
		...(lastUpdate ? { dateModified: lastUpdate.toISOString() } : {}),
		author: {
			"@type": "Organization",
			name: "LLM Gateway",
			url: "https://llmgateway.io",
		},
		publisher: {
			"@type": "Organization",
			name: "LLM Gateway",
			url: "https://llmgateway.io",
		},
	};

	// The quickstart is a numbered procedure ("1 · Get an API key"), so its
	// steps are also published as HowTo structured data.
	const howToSteps =
		page.url === "/quick-start"
			? (page.data.toc as HowToTocItem[]).flatMap((item) => {
					const title = nodeText(item.title);
					const step = title.match(/^\d+ · (.+)$/)?.[1];
					return step && !HOW_TO_EXCLUDED.has(step)
						? [{ name: step, url: `${docsBaseUrl}${path}${item.url}` }]
						: [];
				})
			: [];
	const howToSchema =
		howToSteps.length > 1
			? {
					"@context": "https://schema.org",
					"@type": "HowTo",
					name: page.data.title,
					description: page.data.description,
					url: `${docsBaseUrl}${path}`,
					step: howToSteps.map((step, index) => ({
						"@type": "HowToStep",
						position: index + 1,
						name: step.name,
						text: step.name,
						url: step.url,
					})),
				}
			: null;

	return (
		<DocsPage
			toc={page.data.toc}
			full={page.data.full}
			tableOfContent={{
				style: "clerk",
				footer: <EnterpriseCTA />,
			}}
			lastUpdate={lastUpdate}
		>
			<JsonLd
				data={
					howToSchema ? [techArticleSchema, howToSchema] : techArticleSchema
				}
			/>
			<nav
				aria-label="Page actions"
				className="flex flex-row gap-2 items-center border-b pt-2 pb-6"
			>
				<LLMCopyButton
					markdownUrl={
						page.url === "/" ? "/llms.mdx/index" : `/llms.mdx${page.url}`
					}
				/>
				<ViewOptions
					markdownUrl={
						page.url === "/" ? "/llms.mdx/index" : `/llms.mdx${page.url}`
					}
					githubUrl={`https://github.com/theopenco/llmgateway/blob/main/apps/docs/content/${page.path}`}
				/>
			</nav>
			<DocsTitle>{page.data.title}</DocsTitle>
			<DocsDescription>{page.data.description}</DocsDescription>
			<DocsBody>
				<MDXContent
					components={getMDXComponents({
						// this allows you to link to other pages with relative file paths
						a: createRelativeLink(source, page),
					})}
				/>
			</DocsBody>
			<Feedback
				githubUrl={`https://github.com/theopenco/llmgateway/blob/main/apps/docs/content/${page.path}`}
			/>
		</DocsPage>
	);
}

export function generateStaticParams() {
	return source.generateParams();
}
