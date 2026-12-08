import { ArrowRight, Check, MapPin, X } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";

import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { JsonLd } from "@/components/seo/json-ld";
import { AuthLink } from "@/components/shared/auth-link";
import { Badge } from "@/lib/components/badge";
import { Button } from "@/lib/components/button";
import {
	EU_ENDPOINT_BASE_URL,
	EU_ENDPOINT_CLAIM,
	EU_ENDPOINT_DOCS_URL,
	EU_ENDPOINT_HOST,
	isEuEndpointEnabled,
} from "@/lib/eu-endpoint";
import { getEuModels } from "@/lib/eu-models";
import { fetchModels } from "@/lib/fetch-models";
import { pageTitle } from "@/lib/page-title";

import type { Metadata } from "next";

export const revalidate = 60;

const TITLE = "EU LLM API: GDPR-ready AI gateway with EU data residency";
const DESCRIPTION =
	"Switch one base URL to eu.llmgateway.io: prompts and responses are processed in the EU and models run in EU regions. Billing metadata is stored in the US.";
const URL = "https://llmgateway.io/eu";

const dataFlow: Array<{ data: string; where: "EU" | "US"; note: string }> = [
	{
		data: "Request handling and TLS",
		where: "EU",
		note: `${EU_ENDPOINT_HOST} terminates TLS and handles every request in the EU.`,
	},
	{
		data: "Prompts and responses",
		where: "EU",
		note: "Processed in the EU and never written to request logs, whatever the organization's retention setting.",
	},
	{
		data: "Content filter",
		where: "EU",
		note: "Text is screened by our self-hosted classifier in the EU. Images are not screened and flagged requests are not copied.",
	},
	{
		data: "Model inference",
		where: "EU",
		note: "Only provider deployments in EU regions are eligible, with no fallback outside them.",
	},
	{
		data: "Caches, rate-limit counters and Responses API state",
		where: "EU",
		note: "Held in EU Redis.",
	},
	{
		data: "Billing metadata",
		where: "US",
		note: "Timestamps, token counts, cost, model, provider, ids, status and content filter verdicts (no prompt text) are stored with your account in the US.",
	},
	{
		data: "Account, API keys and dashboard",
		where: "US",
		note: "Managed by LLM Gateway's US-based legal entity, the same as on the global endpoint.",
	},
];

const comparison: Array<{ label: string; global: string; eu: string }> = [
	{
		label: "Base URL",
		global: "https://api.llmgateway.io/v1",
		eu: EU_ENDPOINT_BASE_URL,
	},
	{
		label: "Models",
		global: "Every model in the catalogue",
		eu: "Models with an EU deployment",
	},
	{
		label: "Where models run",
		global: "Best available provider in any region",
		eu: "EU regions only",
	},
	{
		label: "Fallback",
		global: "Across providers and regions",
		eu: "Only between EU deployments",
	},
	{
		label: "Content retention",
		global: "Your organization's setting",
		eu: "Always off",
	},
	{
		label: "Realtime, video, batches, files and gateway-run web search",
		global: "Available",
		eu: "Not available",
	},
	{
		label: "API keys, billing and dashboard",
		global: "Your account",
		eu: "The same account",
	},
];

const faqs: Array<{
	question: string;
	answer: string;
	links?: Array<{
		href: "/legal/privacy" | "/legal/sub-processors";
		label: string;
	}>;
}> = [
	{
		question: "Does the EU endpoint make my use of LLMs GDPR compliant?",
		answer: `It keeps the processing of prompts and responses, and model inference, in the EU, which is what data-residency requirements usually ask for. GDPR compliance also depends on your own processing, so the endpoint is one part of it rather than a certification. ${EU_ENDPOINT_CLAIM}`,
	},
	{
		question: "Is there a DPA, and how are transfers to the US covered?",
		answer:
			"The EU endpoint is covered by our standard Data Processing Addendum and the EU Standard Contractual Clauses, the same as the global endpoint; there is no separate EU DPA. Request the DPA from contact@llmgateway.io. Billing metadata stored in the US is transferred under the SCCs, as described in our privacy policy and sub-processors list.",
		links: [
			{ href: "/legal/privacy", label: "Privacy policy" },
			{ href: "/legal/sub-processors", label: "Sub-processors and DPA" },
		],
	},
	{
		question: "Which sub-processors are involved?",
		answer:
			"Our sub-processors list names every service we use. On the EU endpoint, inference goes only to provider deployments in EU regions; each provider's page shows its regions and data policy.",
	},
	{
		question: "Are prompts or responses logged?",
		answer:
			"No. Prompts and responses are never written to request logs on the EU endpoint, whatever your organization's retention setting, so request logs keep only billing metadata. Caches, rate-limit counters and Responses API state are held in EU Redis.",
	},
	{
		question: "Is LLM Gateway a US company?",
		answer:
			"Yes, the legal entity is based in the US. That is why billing metadata is stored in the US and why we do not claim that no data leaves the EU.",
	},
	{
		question: "What happens if a model has no EU deployment?",
		answer:
			"The request fails with HTTP 400 and the error code model_not_available_in_region. The EU endpoint never falls back to a deployment outside the EU.",
	},
];

export default async function EuPage() {
	if (!isEuEndpointEnabled()) {
		notFound();
	}
	const euModelCount = getEuModels(await fetchModels()).length;

	const faqSchema = {
		"@context": "https://schema.org",
		"@type": "FAQPage",
		mainEntity: faqs.map((faq) => ({
			"@type": "Question",
			name: faq.question,
			acceptedAnswer: { "@type": "Answer", text: faq.answer },
		})),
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
				name: "EU data residency",
				item: URL,
			},
		],
	};

	return (
		<div className="min-h-screen bg-white text-black dark:bg-black dark:text-white">
			<JsonLd data={[faqSchema, breadcrumbSchema]} />
			<Navbar />
			<main>
				<section className="mx-auto max-w-5xl px-6 pt-24 pb-12 text-center md:pt-36 md:pb-20">
					<Badge variant="outline" className="mb-4 gap-1">
						<MapPin className="h-3 w-3" />
						{EU_ENDPOINT_HOST}
					</Badge>
					<h1 className="text-4xl font-bold tracking-tight text-balance md:text-6xl">
						EU-hosted LLMs, one API
					</h1>
					<p className="mx-auto mt-6 max-w-2xl text-base text-muted-foreground md:text-lg">
						Change one base URL and every request runs on an EU-only gateway:
						prompts and responses are processed in the EU and models run in EU
						regions. Billing metadata is stored in the US.
					</p>
					<div className="mt-8 flex flex-col justify-center gap-3 sm:flex-row">
						<Button size="lg" asChild>
							<AuthLink href="/signup">Start free</AuthLink>
						</Button>
						<Button size="lg" variant="outline" asChild>
							<a href={EU_ENDPOINT_DOCS_URL}>Read the docs</a>
						</Button>
					</div>
				</section>

				<section className="bg-background py-12 md:py-20">
					<div className="container mx-auto max-w-4xl px-4 md:px-6">
						<h2 className="mb-2 text-3xl font-bold tracking-tight">
							What stays in the EU
						</h2>
						<p className="mb-6 text-muted-foreground">{EU_ENDPOINT_CLAIM}</p>
						<div className="overflow-x-auto rounded-lg border">
							<table className="w-full text-sm">
								<thead className="bg-muted/50">
									<tr>
										<th className="px-4 py-3 text-left font-semibold">Data</th>
										<th className="px-4 py-3 text-left font-semibold">Where</th>
										<th className="px-4 py-3 text-left font-semibold">
											Details
										</th>
									</tr>
								</thead>
								<tbody>
									{dataFlow.map((row) => (
										<tr key={row.data} className="border-t border-border/60">
											<td className="px-4 py-3 font-medium">{row.data}</td>
											<td className="px-4 py-3">
												<span
													className={
														row.where === "EU"
															? "rounded border border-blue-500/30 bg-blue-500/10 px-1.5 py-0.5 text-xs font-semibold text-blue-700 dark:text-blue-300"
															: "rounded border bg-muted px-1.5 py-0.5 text-xs font-semibold text-muted-foreground"
													}
												>
													{row.where}
												</span>
											</td>
											<td className="px-4 py-3 text-muted-foreground">
												{row.note}
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					</div>
				</section>

				<section className="bg-muted/30 py-12 md:py-20">
					<div className="container mx-auto max-w-4xl px-4 md:px-6">
						<h2 className="mb-2 text-3xl font-bold tracking-tight">
							How it works
						</h2>
						<p className="mb-6 text-muted-foreground">
							Keep your API key, SDK and model ids. Point the client at the EU
							endpoint:
						</p>
						<pre className="overflow-x-auto rounded-lg border bg-card p-4 text-sm">
							<code>
								<span className="block text-red-600 dark:text-red-400">
									- baseURL: &quot;https://api.llmgateway.io/v1&quot;,
								</span>
								<span className="block text-green-700 dark:text-green-400">
									+ baseURL: &quot;{EU_ENDPOINT_BASE_URL}&quot;,
								</span>
							</code>
						</pre>
						<ol className="mt-6 grid gap-4 sm:grid-cols-3">
							<li className="rounded-lg border bg-card p-4">
								<p className="font-semibold">Same account</p>
								<p className="mt-1 text-sm text-muted-foreground">
									Your existing keys, credits and dashboard work on both
									endpoints.
								</p>
							</li>
							<li className="rounded-lg border bg-card p-4">
								<p className="font-semibold">EU deployments only</p>
								<p className="mt-1 text-sm text-muted-foreground">
									Each request is routed among the model&apos;s EU deployments
									with no fallback outside them.
								</p>
							</li>
							<li className="rounded-lg border bg-card p-4">
								<p className="font-semibold">Clear failures</p>
								<p className="mt-1 text-sm text-muted-foreground">
									A model without an EU deployment returns{" "}
									<code className="text-xs">model_not_available_in_region</code>
									.
								</p>
							</li>
						</ol>
					</div>
				</section>

				<section className="bg-background py-12 md:py-20">
					<div className="container mx-auto max-w-4xl px-4 text-center md:px-6">
						<h2 className="text-3xl font-bold tracking-tight">
							{euModelCount > 0
								? `${euModelCount} models with an EU deployment`
								: "Models with an EU deployment"}
						</h2>
						<p className="mx-auto mt-2 max-w-2xl text-muted-foreground">
							Computed live from the catalogue: a model counts when at least one
							of its providers runs it in an EU region.
						</p>
						<Link
							href="/models/eu"
							className="mt-6 inline-flex items-center gap-1 font-medium text-primary hover:underline"
						>
							Browse EU-hosted models
							<ArrowRight className="h-4 w-4" />
						</Link>
					</div>
				</section>

				<section className="bg-muted/30 py-12 md:py-20">
					<div className="container mx-auto max-w-4xl px-4 md:px-6">
						<h2 className="mb-6 text-3xl font-bold tracking-tight">
							Global vs EU endpoint
						</h2>
						<div className="overflow-x-auto rounded-lg border bg-card">
							<table className="w-full text-sm">
								<thead className="bg-muted/50">
									<tr>
										<th className="px-4 py-3 text-left font-semibold">
											<span className="sr-only">Feature</span>
										</th>
										<th className="px-4 py-3 text-left font-semibold">
											api.llmgateway.io
										</th>
										<th className="px-4 py-3 text-left font-semibold">
											{EU_ENDPOINT_HOST}
										</th>
									</tr>
								</thead>
								<tbody>
									{comparison.map((row) => (
										<tr key={row.label} className="border-t border-border/60">
											<th
												scope="row"
												className="px-4 py-3 text-left font-medium"
											>
												{row.label}
											</th>
											<td className="px-4 py-3 text-muted-foreground">
												<ComparisonValue value={row.global} />
											</td>
											<td className="px-4 py-3">
												<ComparisonValue value={row.eu} />
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					</div>
				</section>

				<section className="bg-background py-12 md:py-20">
					<div className="container mx-auto max-w-3xl px-4 md:px-6">
						<h2 className="mb-6 text-3xl font-bold tracking-tight">
							EU endpoint FAQ
						</h2>
						<div className="space-y-8">
							{faqs.map((faq) => (
								<div key={faq.question}>
									<h3 className="mb-2 font-semibold">{faq.question}</h3>
									<p className="leading-relaxed text-muted-foreground">
										{faq.answer}
									</p>
									{faq.links && (
										<p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
											{faq.links.map((link) => (
												<Link
													key={link.href}
													href={link.href}
													className="font-medium text-primary hover:underline"
												>
													{link.label}
												</Link>
											))}
										</p>
									)}
								</div>
							))}
						</div>
						<p className="mt-8 text-sm text-muted-foreground">
							See the{" "}
							<Link href="/legal/privacy" className="underline">
								privacy policy
							</Link>{" "}
							and the{" "}
							<Link href="/legal/sub-processors" className="underline">
								sub-processors list
							</Link>
							.
						</p>
					</div>
				</section>

				<section className="bg-muted/30 py-12 md:py-20">
					<div className="container mx-auto max-w-3xl px-4 text-center md:px-6">
						<h2 className="text-3xl font-bold tracking-tight">
							Move your LLM traffic to the EU
						</h2>
						<p className="mx-auto mt-2 max-w-xl text-muted-foreground">
							Create a key, switch the base URL, and keep the rest of your code.
						</p>
						<div className="mt-6 flex flex-col justify-center gap-3 sm:flex-row">
							<Button size="lg" asChild>
								<AuthLink href="/signup">Start free</AuthLink>
							</Button>
							<Button size="lg" variant="outline" asChild>
								<a href={EU_ENDPOINT_DOCS_URL}>EU endpoint docs</a>
							</Button>
						</div>
					</div>
				</section>
			</main>
			<Footer />
		</div>
	);
}

function ComparisonValue({ value }: { value: string }) {
	if (value === "Available") {
		return (
			<span className="inline-flex items-center gap-1">
				<Check className="h-4 w-4 text-green-600 dark:text-green-400" />
				Available
			</span>
		);
	}
	if (value === "Not available") {
		return (
			<span className="inline-flex items-center gap-1">
				<X className="h-4 w-4 text-muted-foreground" />
				Not available
			</span>
		);
	}
	return <>{value}</>;
}

export function generateMetadata(): Metadata {
	if (!isEuEndpointEnabled()) {
		return {};
	}
	return {
		title: pageTitle(TITLE),
		description: DESCRIPTION,
		alternates: { canonical: URL },
		openGraph: {
			title: TITLE,
			description: DESCRIPTION,
			type: "website",
			url: URL,
		},
		twitter: {
			card: "summary_large_image",
			title: TITLE,
			description: DESCRIPTION,
		},
	};
}
