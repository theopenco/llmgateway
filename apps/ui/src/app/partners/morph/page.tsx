import {
	ArrowRight,
	ArrowUpRight,
	BadgeCheck,
	FileCheck2,
	Handshake,
	PlaneTakeoff,
	Radar,
} from "lucide-react";
import Link from "next/link";

import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { JsonLd } from "@/components/seo/json-ld";
import { Badge } from "@/lib/components/badge";
import { Button } from "@/lib/components/button";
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
import type { PartnerModelEntry } from "@/lib/partners";
import type { Metadata } from "next";

export const revalidate = 300;

const BASE_URL = "https://llmgateway.io";
const AIRSIDE_URL = "https://airside.llmgateway.io";
const MORPH_ID = "morph";
const MORPH_WEBSITE = "https://www.morphllm.com";

const title = "Morph on LLM Gateway — Inference Built for Agents";
const description =
	"Morph serves Kimi, GLM, DeepSeek, and Amazon Ergo on an inference stack tuned for coding agents. Route to it through LLM Gateway with one OpenAI-compatible API and one key.";

export const metadata: Metadata = {
	title,
	description,
	alternates: { canonical: "/partners/morph" },
	openGraph: {
		title,
		description,
		type: "website",
		url: `${BASE_URL}/partners/morph`,
	},
	twitter: {
		card: "summary_large_image",
		title,
		description,
	},
};

// The lineup Morph filed through Airside. Shown while its listings are
// still in review; the live catalogue takes over once any of them is active.
const MORPH_FILED_MODEL_IDS: readonly string[] = [
	"kimi-k3.1-pro",
	"kimi-k3",
	"kimi-k3-fast",
	"glm-5.3",
	"glm-5.3-flash",
	"glm-5.2",
	"deepseek-v4.1-flash-1017",
	"deepseek-v4.1-flash",
	"deepseek-v4-flash-0731",
	"ergo-1.0",
];

// Published by Morph on morphllm.com.
const morphFigures = [
	{ value: "1T+", label: "tokens served per day" },
	{ value: "400+", label: "agents in production" },
	{ value: "100 tok/s", label: "Kimi K3.1 on Morph" },
];

const airsideSteps = [
	{
		icon: BadgeCheck,
		title: "Claim the carrier",
		blurb:
			"A provider signs up with its company email. Airside checks the domain against the API endpoint, so nobody lists a provider they do not run.",
	},
	{
		icon: Radar,
		title: "Verify every model live",
		blurb:
			"Each model is registered with its capabilities, then preflighted against the real endpoint with the same key that serves traffic.",
	},
	{
		icon: FileCheck2,
		title: "File prices, get cleared",
		blurb:
			"Per-million rates are filed for review. Once approved, the model goes on the board and starts competing for routed requests.",
	},
];

const requestExample = `curl https://api.llmgateway.io/v1/chat/completions \\
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "morph/kimi-k3.1-pro",
    "messages": [
      { "role": "user", "content": "Refactor this module." }
    ]
  }'`;

type PublicModelStats =
	paths["/public/models/stats"]["get"]["responses"][200]["content"]["application/json"];

export default async function MorphPartnerPage() {
	const [apiModels, apiProviders, stats] = await Promise.all([
		fetchModels(),
		fetchProviders(),
		fetchServerData<PublicModelStats>("GET", "/public/models/stats", {
			params: { query: { window: "30d" } },
		}),
	]);
	const morph = apiProviders.find((p) => p.id === MORPH_ID);
	const liveModels = getPartnerModels(apiModels, [MORPH_ID]);
	const isLive = liveModels.length > 0;
	const filedModels: PartnerModelEntry[] = MORPH_FILED_MODEL_IDS.flatMap(
		(id) => {
			const model = apiModels.find((m) => m.id === id);
			return model
				? [
						{
							id: model.id,
							name: model.name ?? model.id,
							family: model.family,
							providerId: MORPH_ID,
							contextSize: null,
							inputPerM: null,
							outputPerM: null,
							releasedAt: model.releasedAt ? Date.parse(model.releasedAt) : 0,
						},
					]
				: [];
		},
	);
	const tokensByModelId = new Map<string, number>(
		(stats?.models ?? []).map((m) => [m.modelId, m.totalTokens]),
	);
	const boardModels = isLive
		? rankPartnerModels(liveModels, tokensByModelId)
		: filedModels;
	const trustChips = getPolicyChips(morph);
	const website = morph?.airsideProfile?.website ?? MORPH_WEBSITE;
	const statusPageUrl = morph?.airsideProfile?.statusPageUrl ?? null;

	const organizationSchema = {
		"@context": "https://schema.org",
		"@type": "Organization",
		name: "Morph",
		url: website,
		description: morph?.description,
	};

	const itemListSchema = {
		"@context": "https://schema.org",
		"@type": "ItemList",
		name: "Models served by Morph on LLM Gateway",
		numberOfItems: boardModels.length,
		itemListElement: boardModels.map((model, index) => ({
			"@type": "ListItem",
			position: index + 1,
			name: model.name,
			url: `${BASE_URL}/models/${encodeURIComponent(model.id)}`,
		})),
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
			{
				"@type": "ListItem",
				position: 3,
				name: "Morph",
				item: `${BASE_URL}/partners/morph`,
			},
		],
	};

	return (
		<>
			<JsonLd data={[organizationSchema, itemListSchema, breadcrumbSchema]} />

			<Navbar />

			<main className="relative min-h-screen overflow-hidden bg-background pt-20 md:pt-24">
				<div
					aria-hidden
					className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-[480px] bg-[radial-gradient(60%_60%_at_50%_0%,rgba(0,235,129,0.10)_0%,transparent_70%)]"
				/>

				{/* Hero */}
				<section className="border-b border-border/60">
					<div className="container mx-auto px-4 py-12 md:py-16">
						<div className="mx-auto max-w-3xl space-y-5 text-center">
							<Badge
								asChild
								variant="outline"
								className="gap-1.5 rounded-full px-3 py-1 text-xs"
							>
								<Link href="/partners">
									<Handshake className="h-3.5 w-3.5 text-emerald-500" />
									Partners
									<span className="text-muted-foreground">/ Morph</span>
								</Link>
							</Badge>
							<h1 className="font-display text-3xl font-bold tracking-tight text-balance md:text-5xl">
								Morph is now boarding on LLM Gateway
							</h1>
							<p className="mx-auto max-w-2xl text-balance text-sm text-muted-foreground md:text-base">
								Morph runs open models on an inference stack built for coding
								agents. It joined the gateway through Airside, so its models sit
								one prefix away from the {MARKETING_STATS.models} models you
								already reach with a single API key.
							</p>
						</div>
					</div>
				</section>

				{/* Partner card */}
				<section className="border-b border-border/60">
					<div className="container mx-auto px-4 py-14 md:py-20">
						<div className="relative overflow-hidden rounded-3xl border border-white/10 bg-[#070a08] text-white">
							<div
								aria-hidden
								className="pointer-events-none absolute inset-0 bg-[radial-gradient(60%_70%_at_100%_0%,rgba(0,235,129,0.18)_0%,transparent_60%),radial-gradient(50%_50%_at_0%_100%,rgba(0,235,129,0.07)_0%,transparent_60%)]"
							/>
							<div
								aria-hidden
								className="pointer-events-none absolute inset-0 bg-[linear-gradient(rgba(255,255,255,0.035)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,0.035)_1px,transparent_1px)] bg-[size:28px_28px] [mask-image:radial-gradient(80%_80%_at_80%_20%,black,transparent)]"
							/>

							<div className="relative grid gap-10 p-8 md:p-12 lg:grid-cols-[1.05fr_1fr] lg:gap-14">
								<div className="space-y-6">
									<div className="flex items-center gap-2 font-mono text-xs uppercase tracking-widest text-[#00eb81]">
										<PlaneTakeoff className="h-3.5 w-3.5" />
										Carrier / {MORPH_ID}
									</div>

									<div className="flex items-center gap-3">
										{morph?.airsideIconUrl ? (
											<CarrierMark
												src={morph.airsideIconUrl}
												className="size-12 object-contain md:size-14"
											/>
										) : null}
										<span className="font-display text-4xl font-bold tracking-tight md:text-5xl">
											Morph
										</span>
									</div>

									<p className="max-w-xl text-sm leading-relaxed text-white/70 md:text-base">
										Morph hosts frontier open-weight models, among them Kimi
										K3.1, GLM-5.3, DeepSeek V4.1 Flash, and Amazon Ergo, on
										serving kernels tuned for the long, tool-heavy loops that
										coding agents run. On LLM Gateway it is one more provider
										behind the same OpenAI-compatible endpoint: pin it with the{" "}
										<code className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[0.85em] text-white">
											morph/
										</code>{" "}
										prefix, or let routing pick it when it is the best option
										for the request.
									</p>

									{trustChips.length > 0 ? (
										<ul className="flex flex-wrap gap-2">
											{trustChips.map((chip) => (
												<li
													key={chip.label}
													className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/5 px-3 py-1 text-xs text-white/80"
												>
													<chip.icon className="h-3 w-3 text-[#00eb81]" />
													{chip.label}
												</li>
											))}
										</ul>
									) : null}

									<div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm font-medium">
										<a
											href={website}
											target="_blank"
											rel="noopener noreferrer"
											className="inline-flex items-center gap-1.5 text-[#00eb81] transition-colors hover:text-white"
										>
											morphllm.com
											<ArrowUpRight className="h-3.5 w-3.5" />
										</a>
										{statusPageUrl ? (
											<a
												href={statusPageUrl}
												target="_blank"
												rel="noopener noreferrer"
												className="inline-flex items-center gap-1.5 text-white/60 transition-colors hover:text-white"
											>
												Status page
												<ArrowUpRight className="h-3.5 w-3.5" />
											</a>
										) : null}
									</div>
								</div>

								<div className="flex min-w-0 flex-col justify-center">
									<div className="overflow-hidden rounded-2xl border border-white/10 bg-black/60">
										<div className="flex items-center justify-between border-b border-white/10 px-4 py-2.5 font-mono text-xs text-white/50">
											<span>POST /v1/chat/completions</span>
											<span className="inline-flex items-center gap-1.5 text-[#00eb81]">
												<span className="size-1.5 rounded-full bg-[#00eb81]" />
												morph
											</span>
										</div>
										<pre className="overflow-x-auto p-4 font-mono text-xs leading-relaxed text-white/80 md:text-[13px]">
											<code>{requestExample}</code>
										</pre>
									</div>
									<p className="mt-3 text-xs text-white/50">
										Same endpoint, same key. Add{" "}
										<code className="font-mono text-white/70">
											X-No-Fallback: true
										</code>{" "}
										to require Morph for the request.
									</p>
								</div>
							</div>

							<div className="relative border-t border-white/10">
								<dl className="grid divide-y divide-white/10 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
									{morphFigures.map((figure) => (
										<div key={figure.label} className="px-8 py-6 md:px-12">
											<dt className="sr-only">{figure.label}</dt>
											<dd className="font-display text-3xl font-bold tabular-nums tracking-tight text-white">
												{figure.value}
											</dd>
											<p aria-hidden className="mt-1 text-sm text-white/55">
												{figure.label}
											</p>
										</div>
									))}
								</dl>
								<p className="border-t border-white/10 px-8 py-3 text-xs text-white/40 md:px-12">
									Figures published by Morph on morphllm.com.
								</p>
							</div>
						</div>
					</div>
				</section>

				{/* Departure board */}
				<section className="border-b border-border/60">
					<div className="container mx-auto px-4 py-14 md:py-20">
						<div className="mx-auto mb-8 max-w-3xl space-y-3 text-center">
							<h2 className="font-display text-2xl font-bold tracking-tight md:text-3xl">
								{isLive ? "Morph models on the board" : "The Morph lineup"}
							</h2>
							<p className="text-sm text-muted-foreground md:text-base">
								{isLive
									? "Live on LLM Gateway now, with the rates Morph filed through Airside."
									: "Filed through Airside and in final review. Each model goes live the moment it is cleared."}
							</p>
						</div>

						<div className="mx-auto max-w-5xl overflow-hidden rounded-2xl border border-border/60 bg-card">
							<div className="hidden grid-cols-[minmax(0,1.4fr)_minmax(0,1.3fr)_6rem_9rem_7rem] gap-4 border-b border-border/60 bg-muted/40 px-5 py-2.5 font-mono text-[11px] uppercase tracking-widest text-muted-foreground md:grid">
								<span>Model</span>
								<span>Request as</span>
								<span>Context</span>
								<span>Per 1M tokens</span>
								<span className="text-right">Status</span>
							</div>
							<ul className="divide-y divide-border/60">
								{boardModels.map((model) => {
									const FamilyIcon = getModelFamilyIcon(model.family);

									return (
										<li key={model.id}>
											<Link
												href={`/models/${encodeURIComponent(model.id)}`}
												className="group grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-5 py-4 transition-colors hover:bg-muted/40 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1.3fr)_6rem_9rem_7rem]"
											>
												<span className="flex min-w-0 items-center gap-3">
													<span className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border/60 bg-muted/40">
														<FamilyIcon className="max-h-5 max-w-5 object-contain" />
													</span>
													<span className="truncate font-display text-sm font-semibold">
														{model.name}
													</span>
												</span>
												<span className="order-3 col-span-2 truncate font-mono text-xs text-muted-foreground md:order-none md:col-span-1">
													{MORPH_ID}/{model.id}
												</span>
												<span className="hidden text-xs tabular-nums text-muted-foreground md:block">
													{model.contextSize
														? formatCompactNumber(model.contextSize)
														: "—"}
												</span>
												<span className="hidden text-xs tabular-nums text-muted-foreground md:block">
													{model.inputPerM && model.outputPerM
														? `${model.inputPerM} in · ${model.outputPerM} out`
														: "—"}
												</span>
												<span className="flex items-center justify-end gap-2 text-xs font-medium">
													{isLive ? (
														<span className="inline-flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
															<span className="size-1.5 rounded-full bg-emerald-500" />
															Live
														</span>
													) : (
														<span className="inline-flex items-center gap-1.5 text-amber-600 dark:text-amber-400">
															<span className="size-1.5 rounded-full bg-amber-500" />
															Boarding
														</span>
													)}
													<ArrowRight className="h-3.5 w-3.5 text-muted-foreground/50 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
												</span>
											</Link>
										</li>
									);
								})}
							</ul>
						</div>

						<div className="mt-8 text-center">
							<Link
								href={`/providers/${MORPH_ID}`}
								className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
							>
								Morph provider page: uptime, latency, and throughput
								<ArrowRight className="h-3.5 w-3.5" />
							</Link>
						</div>
					</div>
				</section>

				{/* Airside */}
				<section>
					<div className="container mx-auto px-4 py-14 md:py-20">
						<div className="mx-auto mb-10 max-w-3xl space-y-3 text-center">
							<h2 className="font-display text-2xl font-bold tracking-tight md:text-3xl">
								Listed through Airside
							</h2>
							<p className="text-sm text-muted-foreground md:text-base">
								Morph did not wait on a sales call or a shared spreadsheet.
								Airside is the self-serve console where inference providers list
								their own models on LLM Gateway.
							</p>
						</div>

						<ol className="mx-auto grid max-w-4xl gap-4 md:grid-cols-3">
							{airsideSteps.map((step, index) => (
								<li
									key={step.title}
									className="rounded-2xl border border-border/60 bg-muted/30 p-5"
								>
									<div className="flex items-center justify-between">
										<step.icon className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
										<span className="font-mono text-xs tabular-nums text-muted-foreground/60">
											0{index + 1}
										</span>
									</div>
									<h3 className="mt-3 font-display text-sm font-semibold">
										{step.title}
									</h3>
									<p className="mt-1.5 text-sm text-muted-foreground">
										{step.blurb}
									</p>
								</li>
							))}
						</ol>

						<div className="mt-10 flex flex-col items-center justify-center gap-3 sm:flex-row">
							<Button asChild size="lg" className="rounded-xl">
								<Link href={AIRSIDE_URL}>
									List your provider
									<ArrowRight className="ml-1.5 h-4 w-4" />
								</Link>
							</Button>
							<Button asChild size="lg" variant="ghost" className="rounded-xl">
								<Link href="/blog/morph-models-on-llm-gateway">
									Read the announcement
								</Link>
							</Button>
						</div>
					</div>
				</section>
			</main>

			<Footer />
		</>
	);
}
