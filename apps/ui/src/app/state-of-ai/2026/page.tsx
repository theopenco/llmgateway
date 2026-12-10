import dynamic from "next/dynamic";
import Link from "next/link";

import { CompareFaq } from "@/components/compare/compare-faq";
import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { CiteThis } from "@/components/seo/cite-this";
import { JsonLd } from "@/components/seo/json-ld";
import { STATE_OF_AI_2026 } from "@/lib/state-of-ai-2026";

import type {
	ReportSeries,
	ReportUnit,
	ReportView,
} from "@/components/state-of-ai/report-chart";
import type { Metadata } from "next";
import type { ReactNode } from "react";

// The charts pull in recharts; load them lazily so the chart library stays out
// of the route's initial bundle.
const ReportChart = dynamic(() =>
	import("@/components/state-of-ai/report-chart").then(
		(mod) => mod.ReportChart,
	),
);

const title = "The State of AI Usage in 2026";
const description =
	"AI usage in 2026 from a year of production traffic on LLM Gateway: open-weight share, lab share, hosting, coding agents and caching, in interactive charts.";
const published = "2026-12-09";
const url = "https://llmgateway.io/state-of-ai/2026";
const image = "https://llmgateway.io/blog/state-of-ai-usage-2026.png";

export const metadata: Metadata = {
	title: "State of AI Usage 2026: Interactive Charts",
	description,
	alternates: { canonical: url },
	openGraph: {
		title,
		description,
		type: "article",
		publishedTime: published,
		url,
		images: [{ url: image, width: 1536, height: 1024 }],
	},
	twitter: { card: "summary_large_image", title, description, images: [image] },
};

const SKY = { light: "#0284c7", dark: "#38bdf8" };
const VIOLET = { light: "#7c3aed", dark: "#a78bfa" };
const TEAL = { light: "#0d9488", dark: "#2dd4bf" };
const AMBER = { light: "#d97706", dark: "#fbbf24" };
const PINK = { light: "#db2777", dark: "#f472b6" };
const INDIGO = { light: "#4f46e5", dark: "#818cf8" };
const LIME = { light: "#65a30d", dark: "#a3e635" };
const SLATE = { light: "#94a3b8", dark: "#64748b" };

const first = STATE_OF_AI_2026[0];
const last = STATE_OF_AI_2026[STATE_OF_AI_2026.length - 1];
const round = (value: number) => Math.round(value);

function labSeries(suffix: "Tokens" | "Requests"): ReportSeries[] {
	return [
		{ key: `deepseek${suffix}`, label: "DeepSeek", ...SKY },
		{ key: `openai${suffix}`, label: "OpenAI", ...LIME },
		{ key: `zai${suffix}`, label: "Z.ai", ...VIOLET },
		{ key: `anthropic${suffix}`, label: "Anthropic", ...AMBER },
		{ key: `google${suffix}`, label: "Google", ...PINK },
		{ key: `xai${suffix}`, label: "xAI", ...INDIGO },
		{ key: `other${suffix}`, label: "Others", ...SLATE },
	];
}

function formatCell(value: number, unit: ReportUnit) {
	if (unit === "percent") {
		return `${value}%`;
	}
	return unit === "multiple" ? `${value}x` : `${value}:1`;
}

interface Chapter {
	id: string;
	heading: string;
	stat: string;
	statLabel: string;
	body: ReactNode;
	chart: {
		kind: "line" | "area" | "bar";
		unit: ReportUnit;
		views: ReportView[];
		ariaLabel: string;
		stacked?: boolean;
		max?: number;
	};
	note?: string;
}

const chapters: Chapter[] = [
	{
		id: "growth",
		heading: "Tokens grew faster than requests",
		stat: `${round(last.tokenIndex)}x`,
		statLabel: "monthly tokens vs December 2025",
		body: (
			<>
				<p>
					Monthly token volume in November was {round(last.tokenIndex)} times
					what it was last December. Requests grew {round(last.requestIndex)}{" "}
					times.
				</p>
				<p>
					The gap between the two lines is the story of the year: requests did
					not only become more frequent, they became much larger, because more
					of them carry a full agent context.
				</p>
			</>
		),
		chart: {
			kind: "line",
			unit: "multiple",
			ariaLabel:
				"Monthly tokens and requests indexed to December 2025, by month",
			views: [
				{
					id: "index",
					label: "Index",
					series: [
						{ key: "tokenIndex", label: "Tokens", ...SKY },
						{
							key: "requestIndex",
							label: "Requests",
							...AMBER,
							dashed: true,
						},
					],
				},
			],
		},
		note: "Indexed to December 2025 = 1.",
	},
	{
		id: "open-weight",
		heading: "Open-weight won the volume, not the requests",
		stat: `${round(last.openTokens)}%`,
		statLabel: `of tokens, up from ${round(first.openTokens)}%`,
		body: (
			<>
				<p>
					Open-weight models passed half of all tokens in June and ended
					November at {round(last.openTokens)}%. Counted by requests, the same
					models reached {round(last.openRequests)}%.
				</p>
				<p>
					They are used for long-running, context-heavy loops where the price
					per token decides whether a workload is affordable. Short, one-off
					calls still go mostly to proprietary models.
				</p>
			</>
		),
		chart: {
			kind: "line",
			unit: "percent",
			max: 100,
			ariaLabel: "Open-weight share of tokens and of requests, by month",
			views: [
				{
					id: "share",
					label: "Share",
					series: [
						{ key: "openTokens", label: "Share of tokens", ...TEAL },
						{
							key: "openRequests",
							label: "Share of requests",
							...AMBER,
							dashed: true,
						},
					],
				},
			],
		},
	},
	{
		id: "labs",
		heading: "One lab stopped being the default",
		stat: `${round(last.frontierRequests)}%`,
		statLabel: `of requests still go to Anthropic, Google and OpenAI, with ${round(last.frontierTokens)}% of tokens`,
		body: (
			<>
				<p>
					In December 2025, three US frontier labs accounted for{" "}
					{round(first.frontierTokens)}% of tokens, almost all of it Google. By
					November their combined token share was {round(last.frontierTokens)}
					%, and DeepSeek led every month from May.
				</p>
				<p>
					Switch the chart to requests and the picture changes: OpenAI is the
					largest single lab. Token share shows who carries the bulk workloads.
					Request share shows who gets called when the answer matters more than
					the cost.
				</p>
			</>
		),
		chart: {
			kind: "area",
			unit: "percent",
			stacked: true,
			max: 100,
			ariaLabel: "Share of tokens or requests by model creator, by month",
			views: [
				{ id: "tokens", label: "By tokens", series: labSeries("Tokens") },
				{
					id: "requests",
					label: "By requests",
					series: labSeries("Requests"),
				},
			],
		},
		note: "Hover or tap a lab to isolate it.",
	},
	{
		id: "hosting",
		heading: "Open-weight traffic left the labs' own APIs",
		stat: `${round(last.independentHosts)}%`,
		statLabel: `of open-weight tokens served by independent providers, up from ${round(first.independentHosts)}%`,
		body: (
			<>
				<p>
					Open weights mean anyone with GPUs can serve the model. In December
					2025 the model creator&apos;s own API served {round(first.creatorApi)}
					% of open-weight tokens. In November, independent inference providers
					served {round(last.independentHosts)}
					%.
				</p>
				<p>
					The second view covers open-weight models from Chinese labs, by where
					the serving provider is headquartered. That is not the same as where
					inference runs, and providers listed through Airside are not
					classified by country.
				</p>
			</>
		),
		chart: {
			kind: "bar",
			unit: "percent",
			stacked: true,
			max: 100,
			ariaLabel: "Who serves open-weight tokens, by month",
			views: [
				{
					id: "host",
					label: "Who serves it",
					series: [
						{
							key: "independentHosts",
							label: "Independent providers",
							...TEAL,
						},
						{ key: "creatorApi", label: "Creator's own API", ...SLATE },
					],
				},
				{
					id: "hq",
					label: "Chinese models by host HQ",
					series: [
						{ key: "hostChina", label: "China-headquartered", ...PINK },
						{ key: "hostUs", label: "US-headquartered", ...SKY },
						{
							key: "hostAirside",
							label: "Airside-listed, not classified",
							...VIOLET,
						},
						{ key: "hostElsewhere", label: "Elsewhere", ...SLATE },
					],
				},
			],
		},
	},
	{
		id: "agents",
		heading: "Coding agents send most of the tokens",
		stat: `${round(last.agentTokens)}%`,
		statLabel: `of tokens from ${round(last.agentRequests)}% of requests`,
		body: (
			<>
				<p>
					Counting only clients that identify themselves as coding agents, they
					sent {round(last.agentTokens)}% of tokens in November from{" "}
					{round(last.agentRequests)}% of requests. A year ago they were close
					to zero on both.
				</p>
				<p>
					This is a floor. Many agents run through general-purpose SDKs and send
					no source at all.
				</p>
			</>
		),
		chart: {
			kind: "line",
			unit: "percent",
			max: 100,
			ariaLabel:
				"Share of tokens and requests from identified coding agents, by month",
			views: [
				{
					id: "share",
					label: "Share",
					series: [
						{ key: "agentTokens", label: "Share of tokens", ...VIOLET },
						{
							key: "agentRequests",
							label: "Share of requests",
							...AMBER,
							dashed: true,
						},
					],
				},
			],
		},
	},
	{
		id: "caching",
		heading: "Caching is the default shape of a prompt",
		stat: `${round(last.cachedInput)}%`,
		statLabel: `of input tokens are cache reads, up from ${round(first.cachedInput)}%`,
		body: (
			<>
				<p>
					Agents re-send the same instructions, tools and context on every step,
					so most of the input repeats. Cached tokens went from{" "}
					{round(first.cachedInput)}% of input to {round(last.cachedInput)}%.
				</p>
				<p>
					Models also read far more than they write: about{" "}
					{round(last.inputPerOutput)} input tokens for every output token in
					November, up from {round(first.inputPerOutput)}. Input and
					cached-input prices now drive a production bill.
				</p>
			</>
		),
		chart: {
			kind: "bar",
			unit: "percent",
			max: 100,
			ariaLabel:
				"Cached share of input tokens and input tokens per output token, by month",
			views: [
				{
					id: "cached",
					label: "Cached input",
					series: [
						{ key: "cachedInput", label: "Cached share of input", ...SKY },
					],
				},
				{
					id: "ratio",
					label: "Input per output",
					unit: "ratio",
					series: [
						{
							key: "inputPerOutput",
							label: "Input tokens per output token",
							...TEAL,
						},
					],
				},
			],
		},
	},
	{
		id: "turnover",
		heading: "Production runs on models under 90 days old",
		stat: `${round(last.freshTokens)}%`,
		statLabel: "of November tokens on models released in the previous 90 days",
		body: (
			<>
				<p>
					Teams are not standardizing on a model and leaving it in place. When a
					lab ships a successor, traffic moves within weeks.
				</p>
				<p>
					Keep the model a configuration value, not a code dependency. The one
					you ship with this quarter is unlikely to be the one you run next
					quarter.
				</p>
			</>
		),
		chart: {
			kind: "bar",
			unit: "percent",
			max: 100,
			ariaLabel:
				"Share of tokens on models released in the previous 90 days, by month",
			views: [
				{
					id: "fresh",
					label: "Fresh",
					series: [
						{
							key: "freshTokens",
							label: "Under 90 days old",
							...VIOLET,
						},
					],
				},
			],
		},
	},
];

const faqs = [
	{
		question: "What share of AI usage is open-weight in 2026?",
		answer: `On LLM Gateway, open-weight models served ${round(last.openTokens)}% of tokens in November 2026, up from ${round(first.openTokens)}% in December 2025. By requests they handled ${round(last.openRequests)}%, because they are used for long, high-volume agent workloads while proprietary models still answer most individual calls.`,
	},
	{
		question: "Which AI labs are used most in production?",
		answer: `It depends on the measure. By tokens, DeepSeek led every month from May 2026 and reached ${round(last.deepseekTokens)}% in November. By requests, Anthropic, Google and OpenAI together handled ${round(last.frontierRequests)}% of calls in November, with OpenAI the largest single lab at ${round(last.openaiRequests)}%.`,
	},
	{
		question: "How much AI traffic comes from coding agents?",
		answer: `Clients that identify themselves as coding agents sent ${round(last.agentTokens)}% of tokens on LLM Gateway in November 2026 from ${round(last.agentRequests)}% of requests. That is a floor, since many agents run through generic SDKs and do not identify themselves.`,
	},
	{
		question: "How much of an LLM prompt is cached in production?",
		answer: `In November 2026, ${round(last.cachedInput)}% of input tokens on LLM Gateway were cache reads, up from ${round(first.cachedInput)}% in December 2025. Agents re-send the same instructions, tools and context on every step, so most of the input repeats.`,
	},
	{
		question: "Who hosts open-weight models?",
		answer: `Mostly independent inference providers. They served ${round(last.independentHosts)}% of open-weight tokens on LLM Gateway in November 2026, up from ${round(first.independentHosts)}% in December 2025, when the model creator's own API served almost all of them.`,
	},
	{
		question: "Where does this data come from?",
		answer:
			"From aggregated request metadata on LLM Gateway between December 2025 and November 2026: model, provider, token counts and the client's self-reported source. No prompt or response content is used, and all figures are shares, ratios or indexed growth, not absolute volumes.",
	},
];

const findings = [
	{
		value: `${round(first.openTokens)}% → ${round(last.openTokens)}%`,
		label: "Open-weight share of tokens",
		href: "#open-weight",
	},
	{
		value: `${round(last.frontierRequests)}%`,
		label: "Requests still answered by the three US frontier labs",
		href: "#labs",
	},
	{
		value: `${round(last.independentHosts)}%`,
		label: "Open-weight tokens served by independent providers",
		href: "#hosting",
	},
	{
		value: `${round(last.agentTokens)}%`,
		label: "Tokens sent by identified coding agents",
		href: "#agents",
	},
	{
		value: `${round(last.cachedInput)}%`,
		label: "Input tokens that are cache reads",
		href: "#caching",
	},
	{
		value: `${round(last.freshTokens)}%`,
		label: "Tokens on models under 90 days old",
		href: "#turnover",
	},
];

export default function StateOfAi2026Page() {
	const schema = [
		{
			"@context": "https://schema.org",
			"@type": "BreadcrumbList",
			itemListElement: [
				{
					"@type": "ListItem",
					position: 1,
					name: "Home",
					item: "https://llmgateway.io",
				},
				{ "@type": "ListItem", position: 2, name: title, item: url },
			],
		},
		{
			"@context": "https://schema.org",
			"@type": "Article",
			headline: title,
			description,
			image,
			datePublished: published,
			dateModified: published,
			mainEntityOfPage: url,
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
		},
		{
			"@context": "https://schema.org",
			"@type": "Dataset",
			name: title,
			description,
			url,
			license: "https://llmgateway.io/legal/terms",
			temporalCoverage: "2025-12-01/2026-11-30",
			datePublished: published,
			isAccessibleForFree: true,
			measurementTechnique:
				"Aggregated request metadata from LLM Gateway production traffic",
			variableMeasured: chapters.map((chapter) => chapter.chart.ariaLabel),
			creator: {
				"@type": "Organization",
				name: "LLM Gateway",
				url: "https://llmgateway.io",
			},
		},
	];

	return (
		<>
			<JsonLd data={schema} />
			<Navbar />
			<main className="min-h-screen bg-background pt-24 pb-20 md:pt-32">
				<header className="relative overflow-hidden border-b border-border">
					<div
						aria-hidden
						className="pointer-events-none absolute inset-0 opacity-60 [background-image:linear-gradient(to_right,var(--border)_1px,transparent_1px),linear-gradient(to_bottom,var(--border)_1px,transparent_1px)] [background-size:56px_56px] [mask-image:radial-gradient(ellipse_at_top_right,black,transparent_70%)]"
					/>
					<div className="container relative mx-auto px-4 pt-6 pb-12 md:pb-16">
						<p className="font-mono text-xs uppercase tracking-[0.2em] text-muted-foreground">
							LLM Gateway production index · Dec 2025 to Nov 2026
						</p>
						<h1 className="mt-5 max-w-4xl font-display text-4xl font-bold tracking-tight text-balance md:text-7xl">
							The State of AI Usage in{" "}
							<span className="text-sky-600 dark:text-sky-400">2026</span>
						</h1>
						<p className="mt-6 max-w-2xl text-lg text-muted-foreground md:text-xl">
							In 2026, open-weight models went from {round(first.openTokens)}%
							to {round(last.openTokens)}% of tokens routed through LLM Gateway,
							while Anthropic, Google and OpenAI still answered{" "}
							{round(last.frontierRequests)}% of requests. Coding agents now
							send most of the tokens, and {round(last.cachedInput)}% of input
							tokens are cache reads.
						</p>
						<p className="mt-4 text-sm text-muted-foreground">
							Published <time dateTime={published}>December 9, 2026</time> by
							LLM Gateway. Prefer prose?{" "}
							<Link
								href="/blog/state-of-ai-usage-2026"
								className="whitespace-nowrap font-medium text-foreground underline underline-offset-4"
							>
								Read the full report
							</Link>
						</p>
						<ol className="mt-10 grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-2 lg:grid-cols-3">
							{findings.map((finding) => (
								<li key={finding.href} className="bg-background">
									<a
										href={finding.href}
										className="group block h-full p-5 outline-none transition-colors hover:bg-muted/40 focus-visible:bg-muted/40 md:p-6"
									>
										<span className="block font-mono text-3xl font-semibold tabular-nums tracking-tight md:text-4xl">
											{finding.value}
										</span>
										<span className="mt-2 block text-sm text-muted-foreground group-hover:text-foreground">
											{finding.label}
										</span>
									</a>
								</li>
							))}
						</ol>
					</div>
				</header>

				<div className="container mx-auto px-4">
					{chapters.map((chapter, index) => (
						<section
							key={chapter.id}
							id={chapter.id}
							aria-labelledby={`${chapter.id}-heading`}
							className="grid scroll-mt-28 grid-cols-1 gap-8 border-b border-border py-12 md:py-20 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-16"
						>
							<div className="lg:sticky lg:top-28 lg:self-start">
								<p className="font-mono text-xs uppercase tracking-[0.2em] text-muted-foreground">
									{String(index + 1).padStart(2, "0")} /{" "}
									{String(chapters.length).padStart(2, "0")}
								</p>
								<h2
									id={`${chapter.id}-heading`}
									className="mt-3 font-display text-2xl font-bold tracking-tight text-balance md:text-4xl"
								>
									{chapter.heading}
								</h2>
								<p className="mt-6 font-mono text-5xl font-semibold tabular-nums tracking-tight md:text-6xl">
									{chapter.stat}
								</p>
								<p className="mt-2 max-w-sm text-sm text-muted-foreground">
									{chapter.statLabel}
								</p>
								<div className="mt-6 max-w-prose space-y-4 text-muted-foreground">
									{chapter.body}
								</div>
							</div>
							<div className="min-w-0 rounded-xl border border-border bg-card p-4 md:p-6">
								<ReportChart id={`soai-${chapter.id}`} {...chapter.chart} />
								{chapter.note && (
									<p className="mt-3 text-xs text-muted-foreground">
										{chapter.note}
									</p>
								)}
								<details className="group mt-4 border-t border-border pt-3">
									<summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
										<span
											aria-hidden
											className="font-mono text-muted-foreground transition-transform group-open:rotate-90"
										>
											›
										</span>
										View the data
									</summary>
									{chapter.chart.views.map((view) => (
										<div key={view.id} className="mt-3 overflow-x-auto">
											<table className="w-full min-w-max border-collapse text-left text-xs">
												<caption className="pb-2 text-left text-muted-foreground">
													{chapter.chart.ariaLabel}
													{chapter.chart.views.length > 1
														? ` (${view.label.toLowerCase()})`
														: ""}
												</caption>
												<thead>
													<tr className="border-b border-border">
														<th scope="col" className="py-1.5 pr-4 font-medium">
															Month
														</th>
														{view.series.map((entry) => (
															<th
																key={entry.key}
																scope="col"
																className="py-1.5 pr-4 text-right font-medium"
															>
																{entry.label}
															</th>
														))}
													</tr>
												</thead>
												<tbody>
													{STATE_OF_AI_2026.map((row) => (
														<tr
															key={row.month}
															className="border-b border-border/50"
														>
															<th
																scope="row"
																className="py-1.5 pr-4 font-normal whitespace-nowrap text-muted-foreground"
															>
																{row.month}
															</th>
															{view.series.map((entry) => (
																<td
																	key={entry.key}
																	className="py-1.5 pr-4 text-right font-mono tabular-nums"
																>
																	{formatCell(
																		row[entry.key],
																		view.unit ?? chapter.chart.unit,
																	)}
																</td>
															))}
														</tr>
													))}
												</tbody>
											</table>
										</div>
									))}
								</details>
							</div>
						</section>
					))}

					<section
						aria-labelledby="method-heading"
						className="grid grid-cols-1 gap-8 py-12 md:py-20 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-16"
					>
						<div>
							<p className="font-mono text-xs uppercase tracking-[0.2em] text-muted-foreground">
								Method
							</p>
							<h2
								id="method-heading"
								className="mt-3 font-display text-2xl font-bold tracking-tight md:text-4xl"
							>
								How to read these numbers
							</h2>
						</div>
						<div className="space-y-6">
							<dl className="space-y-5 text-sm">
								{[
									[
										"Source",
										"Aggregated request metadata on LLM Gateway from December 1, 2025 to November 30, 2026: model, provider, token counts and the client's self-reported source. No prompt or response content was read.",
									],
									[
										"What is shown",
										"Shares, ratios and indexed growth only. No absolute volumes, spend, or anything about individual customers. Early months had far less traffic than later ones, so read December through March as a starting point.",
									],
									[
										"Open-weight",
										"A model counts as open-weight when its creator publishes the weights for download, the same flag as the filter on the rankings page. Hosted speed tiers of an open model count as proprietary. Models outside the catalogue, about 3% of tokens, are excluded from lab and open-weight shares.",
									],
									[
										"Coding agents",
										"Clients whose source identifies a coding agent or agent harness. Unidentified traffic is not counted as agent traffic.",
									],
									[
										"Limits",
										"This is one gateway's traffic, not the whole market. A small number of large workloads can move a monthly share.",
									],
								].map(([term, text]) => (
									<div
										key={term}
										className="grid grid-cols-1 gap-1 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-6"
									>
										<dt className="font-mono text-xs uppercase tracking-widest text-muted-foreground sm:pt-0.5">
											{term}
										</dt>
										<dd className="text-muted-foreground">{text}</dd>
									</div>
								))}
							</dl>
							<CiteThis
								citation={`LLM Gateway, "${title}", data from December 2025 to November 2026. ${url}`}
							/>
							<p className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
								<Link
									href="/rankings"
									className="whitespace-nowrap font-medium underline underline-offset-4"
								>
									Live model rankings
								</Link>
								<Link
									href="/blog/state-of-ai-usage-2026"
									className="whitespace-nowrap font-medium underline underline-offset-4"
								>
									Full written report
								</Link>
								<Link
									href="/signup"
									className="whitespace-nowrap font-medium underline underline-offset-4"
								>
									Try LLM Gateway free
								</Link>
							</p>
						</div>
					</section>
				</div>
				<CompareFaq heading="AI usage in 2026, answered" faqs={faqs} />
			</main>
			<Footer />
		</>
	);
}
