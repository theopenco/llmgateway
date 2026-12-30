import Link from "next/link";
import { Suspense } from "react";

import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { ModelComparison } from "@/components/models/model-comparison";
import { JsonLd } from "@/components/seo/json-ld";
import {
	comparisonPath,
	earlierComparisons,
	featuredComparisons,
} from "@/lib/model-comparisons";

import type { FeaturedComparison } from "@/lib/model-comparisons";
import type { Route } from "next";

export const metadata = {
	title: "Compare AI Models Side by Side",
	description:
		"Select any two AI models to compare pricing, context window, and capabilities with our interactive model comparison tool.",
	alternates: { canonical: "https://llmgateway.io/models/compare" },
	openGraph: {
		title: "AI Model Comparison Tool",
		description:
			"Compare LLM pricing, context, and features across providers in a side-by-side view.",
		type: "website",
		url: "https://llmgateway.io/models/compare",
	},
	twitter: {
		card: "summary_large_image",
		title: "AI Model Comparison Tool",
		description:
			"Compare LLM pricing, context, and features across providers in a side-by-side view.",
	},
};

const webApplicationSchema = {
	"@context": "https://schema.org",
	"@type": "WebApplication",
	name: "AI Model Comparison Tool",
	url: "https://llmgateway.io/models/compare",
	applicationCategory: "DeveloperApplication",
	operatingSystem: "Web",
	offers: {
		"@type": "Offer",
		price: "0",
		priceCurrency: "USD",
	},
	description:
		"Interactive tool to compare any two AI models side by side — per-token pricing, context window, and capabilities across providers.",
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
			name: "Models",
			item: "https://llmgateway.io/models",
		},
		{
			"@type": "ListItem",
			position: 3,
			name: "Compare",
			item: "https://llmgateway.io/models/compare",
		},
	],
};

function ComparisonList({ pairs }: { pairs: FeaturedComparison[] }) {
	return (
		<ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
			{pairs.map((pair) => (
				<li key={pair.slug}>
					<Link
						href={comparisonPath(pair.slug) as Route}
						className="block rounded-md border px-3 py-2 text-sm transition-colors hover:bg-muted/50"
					>
						{pair.left.name} vs {pair.right.name}
					</Link>
				</li>
			))}
		</ul>
	);
}

export default function ModelsComparePage() {
	return (
		<>
			<JsonLd data={[webApplicationSchema, breadcrumbSchema]} />
			<Navbar />
			<main className="min-h-screen bg-background pt-24 md:pt-32 pb-16">
				<div className="container mx-auto px-4">
					<header className="mb-8">
						<h1 className="text-3xl md:text-4xl font-bold tracking-tight">
							Compare AI Models Side by Side
						</h1>
						<p className="mt-2 text-muted-foreground max-w-2xl">
							Select any two models to compare pricing, context window, and key
							capabilities across providers.
						</p>
					</header>
					<section aria-labelledby="comparison-tool-heading">
						<h2 id="comparison-tool-heading" className="sr-only">
							Model comparison tool
						</h2>
						<Suspense>
							<ModelComparison />
						</Suspense>
					</section>
					<section
						aria-labelledby="popular-comparisons-heading"
						className="mt-16"
					>
						<h2
							id="popular-comparisons-heading"
							className="text-xl font-semibold md:text-2xl"
						>
							Popular model comparisons
						</h2>
						<p className="mt-1 mb-4 max-w-2xl text-muted-foreground">
							Pricing, context window and capabilities for the flagship models
							of each major lab, side by side.
						</p>
						<ComparisonList pairs={featuredComparisons} />
					</section>
					{earlierComparisons.length > 0 && (
						<section
							aria-labelledby="earlier-comparisons-heading"
							className="mt-12"
						>
							<h2
								id="earlier-comparisons-heading"
								className="mb-4 text-xl font-semibold md:text-2xl"
							>
								Earlier comparisons
							</h2>
							<ComparisonList pairs={earlierComparisons} />
						</section>
					)}
				</div>
			</main>
			<Footer />
		</>
	);
}
