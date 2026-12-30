import {
	ArrowRight,
	ArrowUpRight,
	Handshake,
	Leaf,
	MapPin,
	Zap,
} from "lucide-react";
import Link from "next/link";

import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { BecomePartner } from "@/components/partners/become-partner";
import { CorvexLogo, CorvexMark } from "@/components/partners/corvex-logo";
import { JsonLd } from "@/components/seo/json-ld";
import { Badge } from "@/lib/components/badge";
import { fetchModels, fetchProviders } from "@/lib/fetch-models";
import {
	getPartnerModels,
	getPolicyChips,
	rankPartnerModels,
} from "@/lib/partners";
import { fetchServerData } from "@/lib/server-api";

import { MARKETING_STATS } from "@llmgateway/shared";
import { CarrierMark } from "@llmgateway/shared/carrier-mark";
import { getModelFamilyIcon } from "@llmgateway/shared/components";
import { formatCompactNumber } from "@llmgateway/shared/number-format";

import type { paths } from "@/lib/api/v1";
import type { ApiModel, ApiProvider } from "@/lib/fetch-models";
import type { Metadata } from "next";

export const revalidate = 300;

const BASE_URL = "https://llmgateway.io";

const title = "Partners — Infrastructure Behind LLM Gateway";
const description =
	"Meet the inference partners powering LLM Gateway: launch partner SCX.ai in Sydney, Morph for coding agents, and Corvex for open models on US GPUs.";

export const metadata: Metadata = {
	title,
	description,
	alternates: { canonical: "/partners" },
	openGraph: {
		title,
		description,
		type: "website",
		url: `${BASE_URL}/partners`,
	},
	twitter: {
		card: "summary_large_image",
		title,
		description,
	},
};

const SCX_TURBO_ID = "scx-ai";
const SCX_GP_ID = "scx-ai-gp";
const SCX_PROVIDER_IDS: readonly string[] = [SCX_GP_ID, SCX_TURBO_ID];

function getScxCatalog(apiModels: ApiModel[], apiProviders: ApiProvider[]) {
	const scxTurbo = apiProviders.find((p) => p.id === SCX_TURBO_ID);
	const scxGp = apiProviders.find((p) => p.id === SCX_GP_ID);
	const scxModels = getPartnerModels(apiModels, SCX_PROVIDER_IDS);
	const turboCount = scxModels.filter(
		(m) => m.providerId === SCX_TURBO_ID,
	).length;

	const scxEndpoints = [
		{
			provider: scxGp,
			title: "General purpose",
			blurb:
				"Standard OpenAI-compatible inference for open models — the default SCX deployment.",
			modelCount: scxModels.length - turboCount,
		},
		{
			provider: scxTurbo,
			title: "Turbo",
			blurb:
				"SCX's accelerated deployment tier for latency-sensitive workloads, served from the same Sydney infrastructure.",
			modelCount: turboCount,
		},
	];

	return { scxModels, scxEndpoints, scxTurbo, scxGp };
}

function getTrustChips(provider: ApiProvider | undefined) {
	return [
		{ icon: Leaf, label: "Renewable-powered infrastructure" },
		...getPolicyChips(provider),
	];
}

// Positions echo the Crux constellation on the Australian flag.
const crossStars = [
	{ x: 96, y: 12, r: 7 },
	{ x: 40, y: 74, r: 6 },
	{ x: 88, y: 150, r: 8 },
	{ x: 148, y: 66, r: 6 },
	{ x: 118, y: 96, r: 3.5 },
];

function starPath(x: number, y: number, r: number): string {
	const inner = r / 4;
	return [
		`M${x} ${y - r}`,
		`L${x + inner} ${y - inner}`,
		`L${x + r} ${y}`,
		`L${x + inner} ${y + inner}`,
		`L${x} ${y + r}`,
		`L${x - inner} ${y + inner}`,
		`L${x - r} ${y}`,
		`L${x - inner} ${y - inner}`,
		"Z",
	].join(" ");
}

type PublicModelStats =
	paths["/public/models/stats"]["get"]["responses"][200]["content"]["application/json"];

export default async function PartnersPage() {
	// Server-side stats snapshot used to order the partner's models by real
	// traffic; the page degrades to release order when stats are unavailable.
	// Independent of the model catalogue, so both are fetched in parallel.
	const [apiModels, apiProviders, stats] = await Promise.all([
		fetchModels(),
		fetchProviders(),
		fetchServerData<PublicModelStats>("GET", "/public/models/stats", {
			params: { query: { window: "30d" } },
		}),
	]);
	const { scxModels, scxEndpoints, scxTurbo, scxGp } = getScxCatalog(
		apiModels,
		apiProviders,
	);
	// The card speaks for both deployments, whose claims hold separate
	// profiles: only show what both declare.
	const turboChipLabels = new Set(
		getTrustChips(scxTurbo).map((chip) => chip.label),
	);
	const trustChips = getTrustChips(scxGp).filter((chip) =>
		turboChipLabels.has(chip.label),
	);
	const morph = apiProviders.find((p) => p.id === "morph");
	const corvexChips = getPolicyChips(
		apiProviders.find((p) => p.id === "corvex-ai"),
	);
	const scxWebsite = scxGp?.airsideProfile?.website ?? scxGp?.website ?? null;
	const scxLogo = scxGp?.airsideLogoUrl ?? scxTurbo?.airsideLogoUrl ?? null;
	const tokensByModelId = new Map<string, number>(
		(stats?.models ?? []).map((m) => [m.modelId, m.totalTokens]),
	);
	const hasUsage = scxModels.some((m) => (tokensByModelId.get(m.id) ?? 0) > 0);
	const rankedModels = rankPartnerModels(scxModels, tokensByModelId);
	const topModels = rankedModels.slice(0, 6);

	const collectionSchema = {
		"@context": "https://schema.org",
		"@type": "CollectionPage",
		name: "LLM Gateway Partners",
		description,
		url: `${BASE_URL}/partners`,
		mainEntity: {
			"@type": "ItemList",
			numberOfItems: 3,
			itemListElement: [
				{
					"@type": "ListItem",
					position: 1,
					name: "SCX.ai",
					url: `${BASE_URL}/providers/${SCX_GP_ID}`,
				},
				{
					"@type": "ListItem",
					position: 2,
					name: "Morph",
					url: `${BASE_URL}/partners/morph`,
				},
				{
					"@type": "ListItem",
					position: 3,
					name: "Corvex",
					url: `${BASE_URL}/partners/corvex`,
				},
			],
		},
	};

	const organizationSchema = {
		"@context": "https://schema.org",
		"@type": "Organization",
		name: "SCX.ai",
		url: scxWebsite ?? `${BASE_URL}/providers/${SCX_GP_ID}`,
		description: scxGp?.description,
		location: {
			"@type": "Place",
			address: {
				"@type": "PostalAddress",
				addressLocality: "Sydney",
				addressCountry: "AU",
			},
		},
	};

	const breadcrumbSchema = {
		"@context": "https://schema.org",
		"@type": "BreadcrumbList",
		itemListElement: [
			{ "@type": "ListItem", position: 1, name: "Home", item: BASE_URL },
			{
				"@type": "ListItem",
				position: 2,
				name: "Partners",
				item: `${BASE_URL}/partners`,
			},
		],
	};

	return (
		<>
			<JsonLd data={[collectionSchema, organizationSchema, breadcrumbSchema]} />

			<Navbar />

			<main className="relative min-h-screen overflow-hidden bg-background pt-20 md:pt-24">
				<div
					aria-hidden
					className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-[480px] bg-[radial-gradient(60%_60%_at_50%_0%,rgba(16,185,129,0.10)_0%,transparent_70%)]"
				/>

				{/* Hero */}
				<section className="border-b border-border/60">
					<div className="container mx-auto px-4 py-12 md:py-16">
						<div className="mx-auto max-w-3xl space-y-5 text-center">
							<Badge
								variant="outline"
								className="gap-1.5 rounded-full px-3 py-1 text-xs"
							>
								<Handshake className="h-3.5 w-3.5 text-emerald-500" />
								Partners
							</Badge>
							<h1 className="font-display text-3xl font-bold tracking-tight text-balance md:text-5xl">
								The infrastructure behind the gateway
							</h1>
							<p className="mx-auto max-w-2xl text-balance text-sm text-muted-foreground md:text-base">
								LLM Gateway routes one OpenAI-compatible API across{" "}
								{MARKETING_STATS.providers} providers and{" "}
								{MARKETING_STATS.models} models. Partners are the inference
								platforms running that capacity — integrated, measured on real
								traffic, and billed through a single endpoint.
							</p>

							<ul className="flex flex-wrap items-center justify-center gap-x-6 gap-y-3 pt-2 text-sm">
								<li className="flex items-baseline gap-1.5">
									<span className="font-display text-xl font-bold tabular-nums text-foreground">
										{MARKETING_STATS.providers}
									</span>
									<span className="text-muted-foreground">providers</span>
								</li>
								<li className="flex items-baseline gap-1.5 before:mr-6 before:text-border before:content-['•']">
									<span className="font-display text-xl font-bold tabular-nums text-foreground">
										{MARKETING_STATS.models}
									</span>
									<span className="text-muted-foreground">models</span>
								</li>
								<li className="flex items-baseline gap-1.5 before:mr-6 before:text-border before:content-['•']">
									<span className="font-display text-xl font-bold tabular-nums text-foreground">
										{MARKETING_STATS.tokensRouted}
									</span>
									<span className="text-muted-foreground">tokens routed</span>
								</li>
								<li className="flex items-baseline gap-1.5 before:mr-6 before:text-border before:content-['•']">
									<span className="font-display text-xl font-bold tabular-nums text-foreground">
										{MARKETING_STATS.uptimeSla}
									</span>
									<span className="text-muted-foreground">uptime SLA</span>
								</li>
							</ul>
						</div>
					</div>
				</section>

				{/* Featured partner */}
				<section className="border-b border-border/60">
					<div className="container mx-auto px-4 py-14 md:py-20">
						<div className="mx-auto mb-8 max-w-3xl space-y-3 text-center">
							<h2 className="font-display text-2xl font-bold tracking-tight md:text-3xl">
								Launch partner
							</h2>
							<p className="text-sm text-muted-foreground md:text-base">
								The first partner in the program, serving open models to the
								gateway from Australia.
							</p>
						</div>

						<div className="relative overflow-hidden rounded-3xl border border-white/10 bg-[#1a1a2e] text-white">
							<div
								aria-hidden
								className="pointer-events-none absolute inset-0 bg-[radial-gradient(70%_60%_at_85%_0%,rgba(45,212,191,0.14)_0%,transparent_60%),radial-gradient(60%_50%_at_0%_100%,rgba(251,191,36,0.08)_0%,transparent_55%)]"
							/>
							{/* Southern Cross, as on the Australian flag */}
							<svg
								aria-hidden
								viewBox="0 0 200 200"
								className="pointer-events-none absolute right-6 top-6 h-40 w-40 text-white/25 md:right-12 md:top-10"
							>
								{crossStars.map((star) => (
									<path
										key={`${star.x}-${star.y}`}
										fill="currentColor"
										d={starPath(star.x, star.y, star.r)}
									/>
								))}
							</svg>

							<div className="relative grid gap-10 p-8 md:p-12 lg:grid-cols-[1.15fr_1fr] lg:gap-14">
								<div className="space-y-6">
									<div className="flex items-center gap-2 text-xs font-medium uppercase tracking-widest text-teal-300/90">
										<MapPin className="h-3.5 w-3.5" />
										Sydney, Australia
									</div>

									{/* The card is dark, so the uploaded mark is painted white. */}
									{scxLogo ? (
										<CarrierMark
											src={scxLogo}
											alt="SCX.ai"
											className="h-10 w-28 object-contain object-left text-white brightness-0 invert md:h-12 md:w-36"
										/>
									) : (
										<span className="font-display text-3xl font-bold">
											SCX.ai
										</span>
									)}

									<p className="max-w-xl text-sm leading-relaxed text-white/70 md:text-base">
										SCX.ai is an Australian sovereign AI platform serving open
										models from renewable-powered infrastructure. It routes
										through LLM Gateway as two OpenAI-compatible deployments — a
										general-purpose endpoint and a Turbo endpoint{" "}
										{scxTurbo?.modelCardBadge
											? `rated "${scxTurbo.modelCardBadge.toLowerCase()}"`
											: "built for latency-sensitive workloads"}{" "}
										— giving teams in the region local inference without leaving
										the gateway API.
									</p>

									<ul className="flex flex-wrap gap-2">
										{trustChips.map((chip) => (
											<li
												key={chip.label}
												className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/5 px-3 py-1 text-xs text-white/80"
											>
												<chip.icon className="h-3 w-3 text-teal-300" />
												{chip.label}
											</li>
										))}
									</ul>

									{scxWebsite ? (
										<a
											href={scxWebsite}
											target="_blank"
											rel="noopener noreferrer"
											className="inline-flex items-center gap-1.5 text-sm font-medium text-teal-300 transition-colors hover:text-teal-200"
										>
											scx.ai
											<ArrowUpRight className="h-3.5 w-3.5" />
										</a>
									) : null}
								</div>

								<div className="flex flex-col justify-center gap-4">
									{scxEndpoints.map((endpoint) =>
										endpoint.provider ? (
											<Link
												key={endpoint.provider.id}
												href={`/providers/${endpoint.provider.id}`}
												className="group rounded-2xl border border-white/10 bg-white/[0.04] p-5 transition-colors hover:border-white/25 hover:bg-white/[0.08]"
											>
												<div className="flex items-center justify-between gap-3">
													<span className="font-display text-base font-semibold">
														{endpoint.provider.name}
													</span>
													{endpoint.title === "Turbo" &&
													scxTurbo?.modelCardBadge ? (
														<span className="inline-flex items-center gap-1 rounded-full bg-amber-400/15 px-2.5 py-0.5 text-xs font-medium text-amber-300">
															<Zap className="h-3 w-3" />
															{scxTurbo.modelCardBadge}
														</span>
													) : null}
												</div>
												<p className="mt-2 text-sm text-white/60">
													{endpoint.blurb}
												</p>
												<div className="mt-4 flex items-center justify-between text-sm">
													<span className="tabular-nums text-white/70">
														{endpoint.modelCount}{" "}
														{endpoint.modelCount === 1 ? "model" : "models"}
													</span>
													<span className="inline-flex items-center gap-1 font-medium text-teal-300 transition-transform group-hover:translate-x-0.5">
														View endpoint
														<ArrowRight className="h-3.5 w-3.5" />
													</span>
												</div>
											</Link>
										) : null,
									)}
								</div>
							</div>
						</div>
					</div>
				</section>

				{/* Models served by the partner */}
				<section className="border-b border-border/60">
					<div className="container mx-auto px-4 py-14 md:py-20">
						<div className="mx-auto mb-8 max-w-3xl space-y-3 text-center">
							<h2 className="font-display text-2xl font-bold tracking-tight md:text-3xl">
								Most-used models on SCX
							</h2>
							<p className="text-sm text-muted-foreground md:text-base">
								{hasUsage
									? "Ordered by token volume routed through the gateway over the last 30 days."
									: "The open models currently served through SCX's endpoints, newest first."}
							</p>
						</div>

						<div className="mx-auto grid max-w-5xl gap-4 sm:grid-cols-2 lg:grid-cols-3">
							{topModels.map((model, index) => {
								const FamilyIcon = getModelFamilyIcon(model.family);
								const tokens = tokensByModelId.get(model.id) ?? 0;
								return (
									<Link
										key={model.id}
										href={`/models/${encodeURIComponent(model.id)}`}
										className="group flex flex-col rounded-2xl border border-border/60 bg-card p-5 transition-colors hover:border-foreground/20"
									>
										<div className="flex items-center gap-3">
											<span className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border/60 bg-muted/40">
												<FamilyIcon className="max-h-5 max-w-5 object-contain" />
											</span>
											<span className="font-display text-sm font-semibold leading-tight">
												{model.name}
											</span>
											<span className="ml-auto font-display text-xs font-bold tabular-nums text-muted-foreground/60">
												#{index + 1}
											</span>
										</div>

										<div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
											{model.providerId === SCX_TURBO_ID ? (
												<span className="inline-flex items-center gap-1 font-medium text-amber-600 dark:text-amber-400">
													<Zap className="h-3 w-3" />
													Turbo
												</span>
											) : (
												<span>General purpose</span>
											)}
											{model.contextSize ? (
												<span className="tabular-nums">
													{formatCompactNumber(model.contextSize)} context
												</span>
											) : null}
										</div>

										<div className="mt-3 flex items-center justify-between border-t border-border/60 pt-3 text-xs">
											<span className="tabular-nums text-muted-foreground">
												{model.inputPerM && model.outputPerM
													? `${model.inputPerM} in · ${model.outputPerM} out /M`
													: "See pricing"}
											</span>
											{hasUsage && tokens > 0 ? (
												<span className="tabular-nums text-muted-foreground/70">
													{formatCompactNumber(tokens)} tokens
												</span>
											) : null}
										</div>
									</Link>
								);
							})}
						</div>

						<div className="mt-8 text-center">
							<Link
								href={`/providers/${SCX_GP_ID}`}
								className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
							>
								All {scxModels.length} SCX models
								<ArrowRight className="h-3.5 w-3.5" />
							</Link>
						</div>
					</div>
				</section>

				{/* More partners */}
				<section className="border-b border-border/60">
					<div className="container mx-auto px-4 py-14 md:py-20">
						<div className="mx-auto mb-8 max-w-3xl space-y-3 text-center">
							<h2 className="font-display text-2xl font-bold tracking-tight md:text-3xl">
								Also in the program
							</h2>
							<p className="text-sm text-muted-foreground md:text-base">
								Partners that joined through Airside, the self-serve provider
								console.
							</p>
						</div>

						<Link
							href="/partners/morph"
							className="group relative mx-auto flex max-w-5xl flex-col gap-6 overflow-hidden rounded-3xl border border-white/10 bg-[#070a08] p-8 text-white transition-colors hover:border-[#00eb81]/40 md:flex-row md:items-center md:justify-between md:p-10"
						>
							<div
								aria-hidden
								className="pointer-events-none absolute inset-0 bg-[radial-gradient(50%_90%_at_100%_50%,rgba(0,235,129,0.16)_0%,transparent_70%)]"
							/>
							<div className="relative space-y-3">
								<div className="flex items-center gap-3">
									{morph?.airsideIconUrl ? (
										<CarrierMark
											src={morph.airsideIconUrl}
											className="size-9 object-contain"
										/>
									) : null}
									<span className="font-display text-2xl font-bold tracking-tight">
										Morph
									</span>
								</div>
								<p className="max-w-xl text-sm leading-relaxed text-white/70 md:text-base">
									Inference built for coding agents: frontier open-weight models
									on a stack tuned for long agent runs, routed through the
									gateway as one OpenAI-compatible provider.
								</p>
							</div>
							<span className="relative inline-flex shrink-0 items-center gap-1.5 text-sm font-medium text-[#00eb81] transition-transform group-hover:translate-x-0.5">
								Meet Morph
								<ArrowRight className="h-3.5 w-3.5" />
							</span>
						</Link>

						<Link
							href="/partners/corvex"
							className="group relative mx-auto mt-4 flex max-w-5xl flex-col gap-6 overflow-hidden rounded-3xl border border-white/10 bg-[#020f17] p-8 text-white transition-colors hover:border-[#5ecae4]/40 md:flex-row md:items-center md:justify-between md:p-10"
						>
							<div
								aria-hidden
								className="pointer-events-none absolute inset-0 bg-[radial-gradient(50%_90%_at_100%_50%,rgba(0,161,232,0.26)_0%,transparent_70%)]"
							/>
							<CorvexMark className="pointer-events-none absolute top-1/2 right-44 hidden w-72 -translate-y-1/2 opacity-[0.08] md:block" />
							<div className="relative space-y-4">
								<CorvexLogo className="h-5 w-auto max-w-full" />
								<p className="max-w-xl text-sm leading-relaxed text-white/70 md:text-base">
									Open-weight models for teams with a security review to pass,
									on GPUs that Corvex owns and runs in the United States.
								</p>
								<ul className="flex flex-wrap gap-2">
									{corvexChips.map((chip) => (
										<li
											key={chip.label}
											className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/5 px-3 py-1 text-xs text-white/80"
										>
											<chip.icon className="h-3 w-3 text-[#5ecae4]" />
											{chip.label}
										</li>
									))}
								</ul>
							</div>
							<span className="relative inline-flex shrink-0 items-center gap-1.5 text-sm font-medium text-[#5ecae4] transition-transform group-hover:translate-x-0.5">
								Meet Corvex
								<ArrowRight className="h-3.5 w-3.5" />
							</span>
						</Link>
					</div>
				</section>

				<BecomePartner />
			</main>

			<Footer />
		</>
	);
}
