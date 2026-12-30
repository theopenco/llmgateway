import { ArrowLeftIcon } from "lucide-react";
import Markdown from "markdown-to-jsx";
import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";

import { ChangelogTags } from "@/components/changelog-tags";
import { CopyMarkdownButton } from "@/components/copy-markdown-button";
import Footer from "@/components/landing/footer";
import { HeroRSC } from "@/components/landing/hero-rsc";
import { JsonLd } from "@/components/seo/json-ld";
import { changelogProducts } from "@/lib/changelog";
import { getChangelogNeighbors } from "@/lib/changelog-server";
import { contentSocialCard } from "@/lib/og";
import { pageTitle } from "@/lib/page-title";
import { getMarkdownOptions } from "@/lib/utils/markdown";

import { allChangelogs } from "content-collections";

import type { Changelog } from "content-collections";
import type { Metadata } from "next";

interface ChangelogEntryPageProps {
	params: Promise<{ slug: string }>;
}

function ChangelogNeighbor({
	label,
	entry,
}: {
	label: string;
	entry: Changelog;
}) {
	return (
		<Link
			href={`/changelog/${entry.slug}`}
			prefetch={false}
			className="block rounded-lg border border-border p-4 transition-colors hover:bg-muted/50"
		>
			<span className="text-sm text-muted-foreground">{label}</span>
			<span className="mt-1 block font-medium text-foreground">
				{entry.title}
			</span>
		</Link>
	);
}

export default async function ChangelogEntryPage({
	params,
}: ChangelogEntryPageProps) {
	const { slug } = await params;

	const entry = allChangelogs.find(
		(entry: Changelog) => entry.slug === slug && !entry.draft,
	);

	if (!entry) {
		notFound();
	}

	const { newer, older } = getChangelogNeighbors(entry.slug);

	const articleSchema = {
		"@context": "https://schema.org",
		"@type": "Article",
		headline: entry.title,
		description: entry.summary ?? "LLM Gateway changelog entry",
		datePublished: entry.date,
		articleSection: entry.tags.map((tag) => changelogProducts[tag].name),
		dateModified: entry.date,
		author: {
			"@type": "Organization",
			name: "LLM Gateway",
			url: "https://llmgateway.io",
		},
		publisher: {
			"@type": "Organization",
			name: "LLM Gateway",
			url: "https://llmgateway.io",
			logo: {
				"@type": "ImageObject",
				url: "https://llmgateway.io/favicon/android-chrome-512x512.png",
			},
		},
		mainEntityOfPage: {
			"@type": "WebPage",
			"@id": `https://llmgateway.io/changelog/${slug}`,
		},
		...(entry.image && {
			image: {
				"@type": "ImageObject",
				url: entry.image.src.startsWith("http")
					? entry.image.src
					: `https://llmgateway.io${entry.image.src}`,
				width: entry.image.width,
				height: entry.image.height,
			},
		}),
	};

	const breadcrumbSchema = {
		"@context": "https://schema.org",
		"@type": "BreadcrumbList",
		itemListElement: [
			{
				"@type": "ListItem",
				position: 1,
				name: "Home",
				item: "https://llmgateway.io",
			},
			{
				"@type": "ListItem",
				position: 2,
				name: "Changelog",
				item: "https://llmgateway.io/changelog",
			},
			{
				"@type": "ListItem",
				position: 3,
				name: entry.title,
				item: `https://llmgateway.io/changelog/${slug}`,
			},
		],
	};

	return (
		<>
			<JsonLd data={articleSchema} />
			<JsonLd data={breadcrumbSchema} />
			<HeroRSC />

			<div className="min-h-screen bg-white text-black dark:bg-black dark:text-white pt-30">
				<main className="container mx-auto px-4 py-8">
					<div className="max-w-4xl mx-auto">
						<div className="mb-8 flex items-center justify-between">
							<Link
								href="/changelog"
								className="inline-flex items-center text-sm text-muted-foreground hover:text-foreground"
							>
								<ArrowLeftIcon className="mr-2 h-4 w-4" />
								Back to changelog
							</Link>
							<CopyMarkdownButton content={entry.content} />
						</div>

						<article className="prose prose-lg dark:prose-invert max-w-none">
							<header className="mb-8">
								<ChangelogTags tags={entry.tags} />
								<h1 className="text-4xl font-bold mt-4 mb-4">{entry.title}</h1>
								<div className="text-muted-foreground">
									{entry.summary && (
										<p className="text-lg mb-2">{entry.summary}</p>
									)}
									<time dateTime={entry.date} className="text-sm italic">
										{new Date(entry.date).toLocaleDateString("en-US", {
											year: "numeric",
											month: "long",
											day: "numeric",
											timeZone: "UTC",
										})}
									</time>
								</div>
							</header>

							{entry.image && (
								<div className="mb-8">
									<Image
										loading="eager"
										sizes="(min-width: 1024px) 896px, calc(100vw - 32px)"
										src={entry.image.src}
										alt={entry.image.alt ?? entry.title}
										width={entry.image.width}
										height={entry.image.height}
										className="w-full rounded-lg object-cover"
									/>
								</div>
							)}

							<div className="prose prose-lg dark:prose-invert max-w-none">
								<Markdown options={getMarkdownOptions()}>
									{entry.content}
								</Markdown>
							</div>
						</article>

						<nav
							aria-label="More updates"
							className="mt-16 grid gap-4 border-t border-border pt-8 sm:grid-cols-2"
						>
							{newer && <ChangelogNeighbor label="Newer" entry={newer} />}
							{older && <ChangelogNeighbor label="Older" entry={older} />}
						</nav>
					</div>
				</main>
				<Footer />
			</div>
		</>
	);
}

export async function generateStaticParams() {
	return allChangelogs
		.filter((entry) => !entry.draft)
		.map((entry) => ({
			slug: entry.slug,
		}));
}

export async function generateMetadata({
	params,
}: ChangelogEntryPageProps): Promise<Metadata> {
	const { slug } = await params;

	const entry = allChangelogs.find(
		(entry: Changelog) => entry.slug === slug && !entry.draft,
	);

	if (!entry) {
		notFound();
	}

	const socialCard = contentSocialCard(entry);
	return {
		title: pageTitle(`${entry.title} - Changelog`),
		description: entry.summary ?? "LLM Gateway changelog entry",
		alternates: { canonical: `/changelog/${entry.slug}` },
		openGraph: {
			...socialCard,
			title: `${entry.title} - Changelog | LLM Gateway`,
			description: entry.summary ?? "LLM Gateway changelog entry",
			type: "article",
			url: `https://llmgateway.io/changelog/${entry.slug}`,
		},
		twitter: {
			...socialCard,
			card: "summary_large_image",
			title: `${entry.title} - Changelog | LLM Gateway`,
			description: entry.summary ?? "LLM Gateway changelog entry",
		},
	};
}
