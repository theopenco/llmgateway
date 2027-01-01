import dynamic from "next/dynamic";

import { CompareFaq } from "@/components/compare/compare-faq";
import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { CiteThis } from "@/components/seo/cite-this";
import { JsonLd } from "@/components/seo/json-ld";
import { fetchPublicApps } from "@/lib/fetch-models";
import { pageTitle } from "@/lib/page-title";
import { fetchServerData } from "@/lib/server-api";

import {
	modelFamilies,
	models as modelDefinitions,
	providers as providerDefinitions,
	type ModelDefinition,
} from "@llmgateway/models";

import type {
	RankingsModelMeta,
	RankingsStats,
} from "@/components/rankings/rankings-content";
import type { Metadata } from "next";

// The rankings list pulls in recharts; load it lazily so the chart library
// stays out of the route's initial bundle.
const RankingsContent = dynamic(() =>
	import("@/components/rankings/rankings-content").then(
		(mod) => mod.RankingsContent,
	),
);

export const revalidate = 300;

const description =
	"Live LLM rankings from real traffic routed through LLM Gateway: top models and apps by token volume, usage trends, and family market share.";

export function generateMetadata(): Metadata {
	const month = new Date().toLocaleDateString("en-US", {
		year: "numeric",
		month: "long",
		timeZone: "UTC",
	});
	const title = `LLM Rankings: Top Models by Usage, ${month}`;
	return {
		title: pageTitle(title),
		description,
		alternates: { canonical: "https://llmgateway.io/rankings" },
		openGraph: {
			title,
			description,
			type: "website",
			url: "https://llmgateway.io/rankings",
		},
		twitter: {
			card: "summary_large_image",
			title,
			description,
		},
	};
}

export default async function RankingsPage() {
	const knownProviderIds = new Set<string>(
		providerDefinitions.map((p) => p.id),
	);
	const familyMeta = Object.fromEntries(
		modelFamilies.map(({ id, label }) => [
			id,
			{ name: label, hasProviderPage: knownProviderIds.has(id) },
		]),
	);

	// The client component receives a lean lookup instead of importing the full
	// catalogue into the browser bundle.
	const modelMeta: Record<string, RankingsModelMeta> = {};
	for (const model of modelDefinitions as readonly ModelDefinition[]) {
		const firstProviderId = model.providers[0]?.providerId ?? "";
		modelMeta[model.id] = {
			name: model.name ?? model.id,
			family: model.family,
			openWeights: model.openWeights === true,
			// Icon identity: the model's creator when we have a logo for it,
			// otherwise the first provider serving it.
			providerId: knownProviderIds.has(model.family)
				? model.family
				: firstProviderId,
		};
	}

	// The 7d snapshot feeds structured data and seeds the client's default
	// window, so the chart and leaderboard render without a loading swap.
	const [stats, apps] = await Promise.all([
		fetchServerData<RankingsStats>("GET", "/public/models/stats", {
			params: { query: { window: "7d" } },
		}),
		fetchPublicApps(5),
	]);
	const statsFetchedAt = Date.now();
	const topModels = (stats?.models ?? []).slice(0, 10);
	const topApps = apps?.apps ?? [];
	const asOf = new Date(statsFetchedAt).toLocaleDateString("en-US", {
		year: "numeric",
		month: "long",
		day: "numeric",
		timeZone: "UTC",
	});
	const leaders = topModels
		.slice(0, 3)
		.map((model) => modelMeta[model.modelId]?.name ?? model.modelId);
	const faqs = [
		{
			question: "How are the LLM rankings calculated?",
			answer:
				"Models are ranked by the total tokens routed through LLM Gateway in the selected window. Every request counts, whichever provider served it, so the ranking reflects what developers run in production rather than benchmark scores.",
		},
		{
			question: "Which time windows can I compare?",
			answer:
				"Choose 24 hours, 7, 30, 60 or 90 days, this year, or last year. Calendar years use UTC. Change is shown only when there is comparable history.",
		},
		{
			question: "Can I rank only open-weight or proprietary models?",
			answer:
				"Yes. The leaderboard filter switches between all models, open-weight models whose creator publishes the weights for download, and proprietary models available only through an API. Each view is re-ranked from first place.",
		},
		{
			question: "Are these rankings the same as benchmark leaderboards?",
			answer:
				"No. Benchmarks measure quality on fixed tests; these rankings measure adoption. Use both: model pages show benchmark results, where available, next to pricing and providers.",
		},
		{
			question: "Can I use the top-ranked models through one API?",
			answer:
				"Yes. Every ranked model is available through LLM Gateway's OpenAI-compatible API at https://api.llmgateway.io/v1 with a single API key.",
		},
	];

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
				name: "Rankings",
				item: "https://llmgateway.io/rankings",
			},
		],
	};

	const itemListSchema =
		topModels.length > 0
			? {
					"@context": "https://schema.org",
					"@type": "ItemList",
					name: "Top LLMs by usage on LLM Gateway",
					description,
					itemListOrder: "https://schema.org/ItemListOrderDescending",
					numberOfItems: topModels.length,
					itemListElement: topModels.map((model, index) => ({
						"@type": "ListItem",
						position: index + 1,
						name: modelMeta[model.modelId]?.name ?? model.modelId,
						url: `https://llmgateway.io/models/${encodeURIComponent(model.modelId)}`,
					})),
				}
			: null;

	return (
		<>
			<JsonLd
				data={
					itemListSchema
						? [breadcrumbSchema, itemListSchema]
						: [breadcrumbSchema]
				}
			/>
			<Navbar />
			<div className="min-h-screen bg-background pt-24 md:pt-32 pb-16">
				<div className="container mx-auto px-4 py-8">
					<div className="mb-10 max-w-2xl">
						<p className="mb-3 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
							Live from the gateway
						</p>
						<h1 className="text-3xl font-bold tracking-tight md:text-5xl">
							LLM Rankings
						</h1>
						<p className="mt-4 text-muted-foreground md:text-lg">
							Which models and apps developers actually use in production.
							Ranked by real token volume routed through LLM Gateway — not
							benchmarks, not vibes.
						</p>
					</div>
					<RankingsContent
						initialStats={stats}
						initialStatsFetchedAt={statsFetchedAt}
						modelMeta={modelMeta}
						familyMeta={familyMeta}
						topApps={topApps}
					/>
					<section
						aria-labelledby="rankings-method-heading"
						className="mt-16 max-w-3xl"
					>
						<h2
							id="rankings-method-heading"
							className="text-2xl font-bold tracking-tight md:text-3xl"
						>
							How the LLM rankings work
						</h2>
						<p className="mt-4 text-muted-foreground">
							Each model is ranked by the tokens it processed through LLM
							Gateway in the selected window, across every provider that serves
							it. Token volume shows where real workloads run: a model can top a
							benchmark and still see little production use.
						</p>
						<h3 className="mt-8 text-lg font-semibold">What is counted</h3>
						<p className="mt-2 text-muted-foreground">
							Tokens from requests routed through the gateway, grouped by model.
							The apps list ranks the tools that identify themselves by the
							tokens they send.
						</p>
						<h3 className="mt-6 text-lg font-semibold">
							How to read the change column
						</h3>
						<p className="mt-2 text-muted-foreground">
							Rolling periods compare with the preceding period of the same
							length. This year compares with the same dates last year; last
							year compares with the year before. If history is incomplete, the
							change is left blank.
						</p>
						{leaders.length === 3 && (
							<p className="mt-6 text-muted-foreground">
								As of {asOf}, the three most-used models over the previous 7
								days were {leaders[0]}, {leaders[1]} and {leaders[2]}, by tokens
								routed through LLM Gateway.
							</p>
						)}
						<div className="mt-6">
							<CiteThis
								citation={`LLM Gateway, "LLM Rankings: Top Models by Real Usage", data as of ${asOf}. https://llmgateway.io/rankings`}
							/>
						</div>
					</section>
				</div>
				<CompareFaq heading="LLM rankings, answered" faqs={faqs} />
			</div>
			<Footer />
		</>
	);
}
