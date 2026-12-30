import { ArrowUpRight, Handshake, PlaneTakeoff } from "lucide-react";
import Link from "next/link";

import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { ListedThroughAirside } from "@/components/partners/listed-through-airside";
import { PartnerBoard } from "@/components/partners/partner-board";
import { PartnerRequestCard } from "@/components/partners/partner-request-card";
import { JsonLd } from "@/components/seo/json-ld";
import { Badge } from "@/lib/components/badge";
import { getPartner, getPartnerSchemas, getPolicyChips } from "@/lib/partners";

import { MARKETING_STATS } from "@llmgateway/shared";
import { CarrierMark } from "@llmgateway/shared/carrier-mark";

import type { Metadata } from "next";
import type { CSSProperties } from "react";

export const revalidate = 300;

const BASE_URL = "https://llmgateway.io";
const MORPH_ID = "morph";
const MORPH_WEBSITE = "https://www.morphllm.com";

const title = "Morph on LLM Gateway — Inference Built for Agents";
const description =
	"Morph serves frontier open-weight models on an inference stack tuned for coding agents. Route to it through LLM Gateway with one OpenAI-compatible API and one key.";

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

export default async function MorphPartnerPage() {
	const {
		provider: morph,
		models,
		exampleModelId,
	} = await getPartner(MORPH_ID);
	const isLive = models.length > 0;
	const trustChips = getPolicyChips(morph);
	const website = morph?.airsideProfile?.website ?? MORPH_WEBSITE;
	const statusPageUrl = morph?.airsideProfile?.statusPageUrl ?? null;

	return (
		<>
			<JsonLd
				data={getPartnerSchemas({
					name: "Morph",
					path: "/partners/morph",
					website,
					description: morph?.description,
					models,
				})}
			/>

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
								{isLive
									? "Morph is now live on LLM Gateway"
									: "Morph is now boarding on LLM Gateway"}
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
				<section
					className="border-b border-border/60"
					style={{ "--partner-accent": "#00eb81" } as CSSProperties}
				>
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
										Morph hosts frontier open-weight models on serving kernels
										tuned for the long, tool-heavy loops that coding agents run.
										On LLM Gateway it is one more provider behind the same
										OpenAI-compatible endpoint: pin it with the{" "}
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

								<PartnerRequestCard
									name="Morph"
									providerId={MORPH_ID}
									modelId={exampleModelId}
									prompt="Refactor this module."
								/>
							</div>
						</div>
					</div>
				</section>

				<PartnerBoard name="Morph" providerId={MORPH_ID} models={models} />

				<ListedThroughAirside
					intro="Morph did not wait on a sales call or a shared spreadsheet. Airside is the self-serve console where inference providers list their own models on LLM Gateway."
					announcement={{
						href: "/blog/morph-models-on-llm-gateway",
						label: "Read the announcement",
					}}
				/>
			</main>

			<Footer />
		</>
	);
}
