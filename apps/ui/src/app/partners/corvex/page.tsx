import {
	ArrowRight,
	ArrowUpRight,
	BrainCog,
	EyeOff,
	Handshake,
	PlaneTakeoff,
	Server,
} from "lucide-react";
import Link from "next/link";

import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { CorvexLogo, CorvexMark } from "@/components/partners/corvex-logo";
import { ListedThroughAirside } from "@/components/partners/listed-through-airside";
import { PartnerBoard } from "@/components/partners/partner-board";
import { PartnerRequestCard } from "@/components/partners/partner-request-card";
import { JsonLd } from "@/components/seo/json-ld";
import { Badge } from "@/lib/components/badge";
import { fetchProviders } from "@/lib/fetch-models";
import { pageTitle } from "@/lib/page-title";
import {
	getPartner,
	getPartnerSchemas,
	getPolicyChips,
	hasZeroRetention,
} from "@/lib/partners";

import type { ApiProvider } from "@/lib/fetch-models";
import type { Metadata } from "next";
import type { CSSProperties } from "react";

export const revalidate = 300;

const BASE_URL = "https://llmgateway.io";
const CORVEX_ID = "corvex-ai";
const CORVEX_WEBSITE = "https://www.corvex.ai/token-factory";
const TRUST_CENTER = "https://trust.corvex.ai";

const claimList = new Intl.ListFormat("en-GB");

/** Everything the page says about compliance, read from the Airside profile. */
function getCompliance(provider: ApiProvider | undefined) {
	const policy = provider?.airsideProfile?.dataPolicy;
	const zeroRetention = hasZeroRetention(provider);
	const certifications = [
		{
			id: "soc2",
			stated: policy?.soc2 === 2,
			name: "SOC 2",
			qualifier: "Type II",
			claim: "SOC 2 Type II",
			blurb:
				"An independent auditor tested how Corvex's security controls performed over a period of time.",
		},
		{
			id: "iso27001",
			stated: policy?.iso27001 === true,
			name: "ISO 27001",
			qualifier: "Certified",
			claim: "ISO 27001",
			blurb:
				"Corvex's information security management system is certified to the international standard.",
		},
		{
			id: "hipaa",
			stated: policy?.hipaa === true,
			name: "HIPAA",
			qualifier: "BAA available",
			claim: "HIPAA",
			blurb:
				"Corvex's safeguards were assessed against the HIPAA Security Rule. Business Associate Agreements are available.",
		},
	].filter((certification) => certification.stated);
	const dataHandling = [
		{
			icon: EyeOff,
			stated: zeroRetention,
			title: "Zero data retention",
			blurb:
				"Prompts and completions are processed in memory. By default Corvex does not log or store them.",
		},
		{
			icon: BrainCog,
			stated: policy?.apiTraining === false,
			title: "No training on your data",
			blurb:
				"Corvex never trains on prompts or responses, and never forwards them to the model's developer.",
		},
		{
			icon: Server,
			stated: true,
			title: "US hardware, run by Corvex",
			blurb:
				"Inference runs on GPUs that Corvex owns and manages in the United States.",
		},
	].filter((item) => item.stated);
	const claims = certifications.map((certification) => certification.claim);
	return {
		certifications,
		dataHandling,
		headline: claimList.format(claims),
		withClaims:
			claims.length > 0
				? `, with ${claimList.format([...claims, ...(zeroRetention ? ["zero data retention"] : [])])}`
				: "",
	};
}

export async function generateMetadata(): Promise<Metadata> {
	const providers = await fetchProviders();
	const { headline, withClaims } = getCompliance(
		providers.find((provider) => provider.id === CORVEX_ID),
	);
	const title = headline
		? `Corvex: ${headline} Inference`
		: "Corvex on LLM Gateway";
	const description = `Corvex runs open-weight models on its own US GPUs${withClaims}. Call it through LLM Gateway with one API key.`;
	return {
		title: pageTitle(title),
		description,
		alternates: { canonical: "/partners/corvex" },
		openGraph: {
			title,
			description,
			type: "website",
			url: `${BASE_URL}/partners/corvex`,
		},
		twitter: {
			card: "summary_large_image",
			title,
			description,
		},
	};
}

export default async function CorvexPartnerPage() {
	const {
		provider: corvex,
		models,
		exampleModelId,
	} = await getPartner(CORVEX_ID);
	const isLive = models.length > 0;
	const trustChips = getPolicyChips(corvex);
	const { certifications, dataHandling, withClaims } = getCompliance(corvex);

	return (
		<>
			<JsonLd
				data={getPartnerSchemas({
					name: "Corvex",
					path: "/partners/corvex",
					website: CORVEX_WEBSITE,
					description: corvex?.description,
					models,
				})}
			/>

			<Navbar />

			<main
				className="relative min-h-screen overflow-hidden bg-background pt-20 md:pt-24"
				style={{ "--partner-accent": "#5ecae4" } as CSSProperties}
			>
				<div
					aria-hidden
					className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-[480px] bg-[radial-gradient(60%_60%_at_50%_0%,rgba(0,161,232,0.12)_0%,transparent_70%)]"
				/>

				<section className="border-b border-border/60">
					<div className="container mx-auto px-4 py-12 md:py-16">
						<div className="mx-auto max-w-3xl space-y-5 text-center">
							<Badge
								asChild
								variant="outline"
								className="gap-1.5 rounded-full px-3 py-1 text-xs"
							>
								<Link href="/partners">
									<Handshake className="h-3.5 w-3.5 text-sky-600 dark:text-(--partner-accent)" />
									Partners
									<span className="text-muted-foreground">/ Corvex</span>
								</Link>
							</Badge>
							<h1 className="font-display text-3xl font-bold tracking-tight text-balance md:text-5xl">
								{isLive
									? "Corvex is now live on LLM Gateway"
									: "Corvex is now boarding on LLM Gateway"}
							</h1>
							<p className="mx-auto max-w-2xl text-balance text-sm text-muted-foreground md:text-base">
								Corvex runs open-weight models on its own GPUs in the United
								States{withClaims}. You call them with the API key you already
								use.
							</p>
						</div>
					</div>
				</section>

				<section className="border-b border-border/60">
					<div className="container mx-auto px-4 py-14 md:py-20">
						<div className="relative overflow-hidden rounded-3xl border border-white/10 bg-[#020f17] text-white">
							<div
								aria-hidden
								className="pointer-events-none absolute inset-0 bg-[radial-gradient(60%_70%_at_100%_0%,rgba(0,161,232,0.28)_0%,transparent_60%),radial-gradient(50%_50%_at_0%_100%,rgba(0,101,171,0.18)_0%,transparent_60%)]"
							/>
							<CorvexMark
								gradientId="corvex-card"
								className="pointer-events-none absolute right-[-10%] -bottom-16 w-[58%] text-white opacity-[0.07]"
							/>

							<div className="relative grid gap-10 p-8 md:p-12 lg:grid-cols-[1.05fr_1fr] lg:gap-14">
								<div className="space-y-6">
									<div className="flex items-center gap-2 font-mono text-xs uppercase tracking-widest text-(--partner-accent)">
										<PlaneTakeoff className="h-3.5 w-3.5" />
										Carrier / {CORVEX_ID}
									</div>

									<CorvexLogo className="h-auto w-full max-w-72 md:max-w-88" />

									<p className="max-w-xl text-sm leading-relaxed text-white/70 md:text-base">
										Corvex Token Factory serves open-weight models from GPUs
										that Corvex owns and runs. On LLM Gateway it is one more
										provider behind the same OpenAI-compatible endpoint: pin it
										with the{" "}
										<code className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[0.85em] text-white">
											{CORVEX_ID}/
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
													<chip.icon className="h-3 w-3 text-(--partner-accent)" />
													{chip.label}
												</li>
											))}
										</ul>
									) : null}

									<div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm font-medium">
										<a
											href={CORVEX_WEBSITE}
											target="_blank"
											rel="noopener noreferrer"
											className="inline-flex items-center gap-1.5 text-(--partner-accent) transition-colors hover:text-white"
										>
											corvex.ai
											<ArrowUpRight className="h-3.5 w-3.5" />
										</a>
										<a
											href={TRUST_CENTER}
											target="_blank"
											rel="noopener noreferrer"
											className="inline-flex items-center gap-1.5 text-white/60 transition-colors hover:text-white"
										>
											Trust Center
											<ArrowUpRight className="h-3.5 w-3.5" />
										</a>
									</div>
								</div>

								<PartnerRequestCard
									name="Corvex"
									providerId={CORVEX_ID}
									modelId={exampleModelId}
									prompt="Summarize this contract."
									exclusive
								/>
							</div>
						</div>
					</div>
				</section>

				{certifications.length > 0 ? (
					<section className="border-b border-border/60">
						<div className="container mx-auto px-4 py-14 md:py-20">
							<div className="mx-auto mb-8 max-w-3xl space-y-3 text-center">
								<h2 className="font-display text-2xl font-bold tracking-tight md:text-3xl">
									Compliance your security team can check
								</h2>
								<p className="text-sm text-muted-foreground md:text-base">
									Corvex states these on its Airside profile. Its controls and
									reports are in the Corvex Trust Center.
								</p>
							</div>

							<ul className="mx-auto grid max-w-5xl grid-cols-[repeat(auto-fit,minmax(min(100%,19rem),1fr))] gap-4">
								{certifications.map((certification) => (
									<li
										key={certification.id}
										className="relative overflow-hidden rounded-3xl border border-border/60 bg-card p-6 before:absolute before:inset-x-0 before:top-0 before:h-1 before:bg-linear-to-r before:from-[#0065ab] before:to-[#5ecae4] md:p-8"
									>
										<CorvexMark
											gradientId={`corvex-${certification.id}`}
											className="pointer-events-none absolute -right-8 -bottom-10 w-44 opacity-[0.06]"
										/>
										<h3 className="font-display text-4xl font-bold tracking-tight md:text-5xl">
											{certification.name}{" "}
											<span className="mt-1 block text-xl text-[#0065ab] md:text-2xl dark:text-(--partner-accent)">
												{certification.qualifier}
											</span>
										</h3>
										<p className="mt-5 max-w-md text-sm leading-relaxed text-muted-foreground">
											{certification.blurb}
										</p>
									</li>
								))}
							</ul>

							<ul className="mx-auto mt-4 grid max-w-5xl gap-4 md:grid-cols-3">
								{dataHandling.map((item) => (
									<li
										key={item.title}
										className="rounded-2xl border border-border/60 bg-muted/30 p-5"
									>
										<item.icon className="h-5 w-5 text-[#0065ab] dark:text-(--partner-accent)" />
										<h3 className="mt-3 font-display text-sm font-semibold">
											{item.title}
										</h3>
										<p className="mt-1.5 text-sm text-muted-foreground">
											{item.blurb}
										</p>
									</li>
								))}
							</ul>

							<div className="mx-auto mt-8 max-w-3xl space-y-4 text-center">
								<p className="text-sm text-muted-foreground">
									A Business Associate Agreement with Corvex covers Corvex.
									Before you send protected health information through LLM
									Gateway,{" "}
									<Link
										href="/enterprise#contact"
										className="font-medium whitespace-nowrap text-foreground underline underline-offset-4"
									>
										talk to us
									</Link>{" "}
									about the agreements your use case needs.
								</p>
								<a
									href="https://docs.llmgateway.io/features/compliance"
									className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
								>
									Enterprise: require SOC 2 Type 2 or no training on every
									request
									<ArrowRight className="h-3.5 w-3.5" />
								</a>
							</div>
						</div>
					</section>
				) : null}

				<PartnerBoard name="Corvex" providerId={CORVEX_ID} models={models} />

				<ListedThroughAirside
					intro="Corvex registered its models and filed its own prices. Airside is the self-serve console where inference providers list themselves on LLM Gateway."
					announcement={{
						href: "/changelog/corvex-on-llm-gateway",
						label: "Read the changelog",
					}}
				/>
			</main>

			<Footer />
		</>
	);
}
