import { Decimal } from "decimal.js";
import {
	AlertTriangle,
	ArrowLeft,
	Zap,
	Eye,
	Wrench,
	MessageSquare,
	Sliders,
	SlidersHorizontal,
	Braces,
	FileJson2,
	Globe,
	ListOrdered,
	ImagePlus,
	Video,
	Volume2,
	Mic,
	Boxes,
	Search,
} from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";

import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { adaptModel } from "@/components/models/adapt-model";
import { CopyModelName } from "@/components/models/copy-model-name";
import { DetailProviderCards } from "@/components/models/detail-provider-cards";
import { GlobalDiscountBanner } from "@/components/models/global-discount-banner";
import { MediaPricingSection } from "@/components/models/media-pricing-section";
import {
	ModelCtaButton,
	TryInLoungeLink,
} from "@/components/models/model-cta-button";
import { ModelRating } from "@/components/models/model-rating";
import { ModelStatusBadgeAuto } from "@/components/models/model-status-badge-auto";
import { buildProviderTabBranding } from "@/components/models/provider-tab-branding";
import { ProviderTabs } from "@/components/models/provider-tabs";
import { VirtualModelBanner } from "@/components/models/virtual-model-banner";
import { WhereItRuns } from "@/components/models/where-it-runs";
import { JsonLd } from "@/components/seo/json-ld";
import { findPublicModelDefinition } from "@/lib/airside-model-fallback";
import { Badge } from "@/lib/components/badge";
import {
	discountFraction,
	findEffectiveProviderDiscount,
} from "@/lib/discount";
import { fetchModelDiscounts, fetchProviders } from "@/lib/fetch-models";
import {
	buildMediaPricing,
	buildMediaPricingNotes,
	describeMediaPricing,
	getMediaOffer,
	listMediaOffers,
} from "@/lib/media-pricing";
import { isLoungeChatModel } from "@/lib/model-utils";
import { buildRatingSchema, type ModelRatingsData } from "@/lib/rating-schema";
import { decodeRouteParam } from "@/lib/route-params";
import { fetchServerData } from "@/lib/server-api";

import {
	models as modelDefinitions,
	providers as providerDefinitions,
	expandAllProviderRegions,
	getOwnKeyTrainingNote,
	type StabilityLevel,
	getVirtualModelTarget,
} from "@llmgateway/models";
import {
	getDefaultProviderMapping,
	isMappingDeactivated,
} from "@llmgateway/shared/components";
import { takesDiscounts } from "@llmgateway/shared/media-pricing";

import type { Metadata } from "next";

interface PageProps {
	params: Promise<{ name: string; provider: string }>;
}

/** Start before awaiting the model lookup so both round-trips run in parallel. */
async function findProviderInfo(providerId: string) {
	return (
		providerDefinitions.find((p) => p.id === providerId) ??
		((await fetchProviders()).find((p) => p.id === providerId) as unknown as
			(typeof providerDefinitions)[number] | undefined)
	);
}

export default async function ModelProviderPage({ params }: PageProps) {
	const { name, provider } = await params;
	const decodedName = decodeRouteParam(name);
	const canonicalName = getVirtualModelTarget(decodedName)?.id ?? decodedName;
	const decodedProvider = decodeRouteParam(provider);

	// Both resolve instead of throwing on failure: fetchModelDiscounts to [],
	// fetchServerData to null, including after an early 404.
	const modelDataPromise = Promise.all([
		// Cached per-model fetcher (60s revalidate), shared with the model page,
		// instead of an uncached per-view request.
		fetchModelDiscounts(canonicalName),
		fetchServerData<ModelRatingsData>("GET", "/public/model-ratings", {
			params: { query: { modelId: canonicalName } },
		}),
	]);
	const providerInfoPromise = findProviderInfo(decodedProvider);
	// Started here so the tab-branding lookup below doesn't add a serial
	// round trip after the model and ratings fetches. React.cache shares it
	// with findProviderInfo, and it resolves to [] on failure.
	const apiProvidersPromise = fetchProviders();
	const modelDef = await findPublicModelDefinition(decodedName);

	if (!modelDef) {
		notFound();
	}

	// Get ALL mappings for this provider (including regional variants)
	const expandedProviders = expandAllProviderRegions(modelDef.providers);
	const providerMappings = expandedProviders.filter(
		(p) => p.providerId === decodedProvider,
	);

	if (providerMappings.length === 0) {
		// The provider does not offer this model, or its carrier paused or
		// delisted the listing. A relist brings the page back, so this is a 404
		// and never a (browser-cached) permanent redirect.
		notFound();
	}

	const staticProviderMapping = getDefaultProviderMapping(providerMappings);

	const providerInfo = await providerInfoPromise;
	const trainingNote = getOwnKeyTrainingNote(providerInfo);
	const [discountData, ratingsData] = await modelDataPromise;
	const discounts = takesDiscounts(modelDef.output) ? discountData : [];
	// A provider whose mappings are all deactivated still renders this page, but
	// nothing can be routed to it — so it must not advertise a discounted price.
	const hasRoutableMapping = providerMappings.some(
		(mapping) => !isMappingDeactivated(mapping),
	);
	const bannerDiscount = hasRoutableMapping
		? findEffectiveProviderDiscount(discounts, decodedProvider, canonicalName)
		: null;

	const providerMapping = {
		...staticProviderMapping,
		discount: bannerDiscount?.discountPercent,
	};

	const getStabilityBadgeProps = (stability?: StabilityLevel) => {
		switch (stability) {
			case "beta":
				return {
					variant: "secondary" as const,
					color: "text-blue-600",
					label: "BETA",
				};
			case "unstable":
				return {
					variant: "destructive" as const,
					color: "text-red-600",
					label: "UNSTABLE",
				};
			case "experimental":
				return {
					variant: "destructive" as const,
					color: "text-orange-600",
					label: "EXPERIMENTAL",
				};
			default:
				return null;
		}
	};

	const shouldShowStabilityWarning = (stability?: StabilityLevel) => {
		return stability && ["unstable", "experimental"].includes(stability);
	};

	const allProviderIds = modelDef.providers.map((p) => p.providerId);
	const providerTabBranding = buildProviderTabBranding(
		allProviderIds,
		await apiProvidersPromise,
	);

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
				name: modelDef.name ?? modelDef.id,
				item: `https://llmgateway.io/models/${encodeURIComponent(decodedName)}`,
			},
			{
				"@type": "ListItem",
				position: 4,
				name: providerInfo?.name ?? decodedProvider,
				item: `https://llmgateway.io/models/${encodeURIComponent(decodedName)}/${encodeURIComponent(decodedProvider)}`,
			},
		],
	};

	const pricedMappings = providerMappings.map((p) => ({
		...p,
		providerInfo,
		// Regions deactivate independently, and the cards can reveal a
		// deactivated one — it must not show a discounted price.
		discount: isMappingDeactivated(p)
			? undefined
			: bannerDiscount?.discountPercent,
	}));
	const adaptedModel = adaptModel(modelDef, pricedMappings);
	const mediaPricing = buildMediaPricing(
		modelDef,
		adaptedModel.providerDetails,
	);
	const mediaOffers = listMediaOffers(
		canonicalName,
		modelDef.output,
		pricedMappings,
	);

	// OCR bills per page and media per image or second; their zero token prices
	// must not advertise a free offer.
	const ocrPagePrice = new Decimal(providerMapping.ocrPagePrice ?? 0);
	const isPerPage = ocrPagePrice.greaterThan(0);
	const listPrice = isPerPage
		? ocrPagePrice
		: new Decimal(providerMapping.inputPrice || 0).times(1_000_000);
	const offer = mediaPricing
		? getMediaOffer(mediaPricing)
		: {
				prices: [
					Number(
						listPrice
							.times(
								new Decimal(1).minus(
									discountFraction(bannerDiscount?.discountPercent),
								),
							)
							.toFixed(6),
					),
				],
				unit: isPerPage ? "per page" : "per 1M input tokens",
			};
	const lowestPrice = Math.min(...offer.prices);

	const productSchema = {
		"@context": "https://schema.org",
		"@type": "Product",
		name: `${modelDef.name ?? modelDef.id} on ${providerInfo?.name ?? decodedProvider}`,
		description:
			modelDef.description ??
			`Access ${modelDef.name ?? modelDef.id} via ${providerInfo?.name ?? decodedProvider} through LLM Gateway's unified API.`,
		image: `https://llmgateway.io/models/${encodeURIComponent(decodedName)}/${encodeURIComponent(decodedProvider)}/opengraph-image`,
		brand: {
			"@type": "Brand",
			name: providerInfo?.name ?? decodedProvider,
		},
		// AggregateOffer (not a single Offer) keeps this page a product
		// snippet instead of a merchant-listing candidate, so Google does not
		// require shippingDetails/hasMerchantReturnPolicy — fields that don't
		// apply to a digital API product.
		offers: {
			"@type": "AggregateOffer",
			priceCurrency: "USD",
			lowPrice: lowestPrice,
			highPrice: Math.max(...offer.prices),
			offerCount: 1,
			priceSpecification: {
				"@type": "UnitPriceSpecification",
				price: lowestPrice,
				priceCurrency: "USD",
				unitText: offer.unit,
			},
			availability: "https://schema.org/InStock",
			url: `https://llmgateway.io/models/${encodeURIComponent(decodedName)}/${encodeURIComponent(decodedProvider)}`,
			seller: {
				"@type": "Organization",
				name: "LLM Gateway",
			},
		},
		category: "AI/ML API Service",
		...buildRatingSchema(ratingsData),
	};

	return (
		<>
			<JsonLd data={breadcrumbSchema} />
			<JsonLd data={productSchema} />
			<Navbar />
			<div className="min-h-screen bg-background pt-24 md:pt-32 pb-16">
				<div className="container mx-auto px-4 py-8">
					<div className="mb-6">
						<Link
							href={`/models/${encodeURIComponent(decodedName)}`}
							className="inline-flex items-center text-sm text-muted-foreground hover:text-foreground"
						>
							<ArrowLeft className="mr-2 h-4 w-4" />
							Back to {modelDef.name}
						</Link>
					</div>
					<VirtualModelBanner
						target={modelDef.virtualModelTarget}
						providers={modelDef.providers.filter(
							(p) => p.providerId === decodedProvider,
						)}
						discounts={discounts}
					/>
					<div className="mb-8">
						<div className="flex items-center gap-3 mb-2 flex-wrap">
							<h1 className="text-3xl md:text-4xl font-bold tracking-tight">
								{modelDef.name}
							</h1>
							{shouldShowStabilityWarning(modelDef.stability) && (
								<AlertTriangle className="h-6 w-6 md:h-8 md:w-8 text-orange-500" />
							)}
						</div>
						{modelDef.description && (
							<p className="text-muted-foreground mb-4">
								{modelDef.description}
							</p>
						)}
						<div className="flex flex-wrap items-center gap-2 md:gap-3 mb-4">
							<CopyModelName
								modelName={decodedName}
								providerId={decodedProvider}
							/>
							{(() => {
								const stabilityProps = getStabilityBadgeProps(
									modelDef.stability,
								);
								return stabilityProps ? (
									<Badge
										variant={stabilityProps.variant}
										className="text-xs md:text-sm px-2 md:px-3 py-1"
									>
										{stabilityProps.label}
									</Badge>
								) : (
									<Badge
										variant="outline"
										className="text-xs md:text-sm px-2 md:px-3 py-1"
									>
										STABLE
									</Badge>
								);
							})()}
							<ModelStatusBadgeAuto
								providers={[
									{
										deprecatedAt: providerMapping.deprecatedAt
											? providerMapping.deprecatedAt.toISOString()
											: null,
										deactivatedAt: providerMapping.deactivatedAt
											? providerMapping.deactivatedAt.toISOString()
											: null,
									},
								]}
							/>

							<ModelCtaButton
								modelId={canonicalName}
								output={modelDef.output}
								size="sm"
								className="gap-2"
								iconClassName="h-3 w-3"
								location="model_provider_page"
							/>

							{isLoungeChatModel(modelDef, providerMappings) && (
								<TryInLoungeLink
									modelId={canonicalName}
									location="model_provider_page"
									className="inline-flex items-center gap-1.5 rounded-md border border-border/60 px-2.5 py-1 text-xs md:text-sm text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors"
								/>
							)}
						</div>

						{/* Capabilities */}
						<div className="flex flex-wrap items-center gap-4 mb-6">
							{(() => {
								const items: Array<{
									key: string;
									icon: typeof Zap;
									label: string;
									color: string;
								}> = [];

								if (providerMapping.streaming) {
									items.push({
										key: "streaming",
										icon: Zap,
										label: "Streaming",
										color: "text-blue-500",
									});
								}
								if (providerMapping.vision) {
									items.push({
										key: "vision",
										icon: Eye,
										label: "Vision",
										color: "text-green-500",
									});
								}
								if (providerMapping.tools) {
									items.push({
										key: "tools",
										icon: Wrench,
										label: "Tools",
										color: "text-purple-500",
									});
								}
								if (providerMapping.reasoning) {
									items.push({
										key: "reasoning",
										icon: MessageSquare,
										label: "Reasoning",
										color: "text-orange-500",
									});
								}
								if (providerMapping.reasoningMaxTokens) {
									items.push({
										key: "reasoningMaxTokens",
										icon: Sliders,
										label: "Reasoning Budget",
										color: "text-amber-500",
									});
								}
								if (providerMapping.jsonOutput) {
									items.push({
										key: "jsonOutput",
										icon: Braces,
										label: "JSON Output",
										color: "text-cyan-500",
									});
								}
								if (providerMapping.jsonOutputSchema) {
									items.push({
										key: "jsonOutputSchema",
										icon: FileJson2,
										label: "Structured JSON",
										color: "text-teal-500",
									});
								}
								const hasImageGen = Array.isArray(modelDef.output)
									? modelDef.output.includes("image")
									: false;
								if (hasImageGen) {
									items.push({
										key: "image",
										icon: ImagePlus,
										label: "Image Generation",
										color: "text-pink-500",
									});
								}
								const hasVideoGen = Array.isArray(modelDef.output)
									? modelDef.output.includes("video")
									: false;
								if (hasVideoGen) {
									items.push({
										key: "video",
										icon: Video,
										label: "Video Generation",
										color: "text-violet-500",
									});
								}
								const hasAudio = Array.isArray(modelDef.output)
									? modelDef.output.includes("audio")
									: false;
								if (hasAudio) {
									items.push({
										key: "audio",
										icon: Volume2,
										label: "Speech Generation",
										color: "text-rose-500",
									});
								}
								const hasTranscription = Array.isArray(modelDef.output)
									? modelDef.output.includes("transcription")
									: false;
								if (hasTranscription) {
									items.push({
										key: "transcription",
										icon: Mic,
										label: "Transcription",
										color: "text-sky-500",
									});
								}
								const hasEmbedding = Array.isArray(modelDef.output)
									? modelDef.output.includes("embedding")
									: false;
								if (hasEmbedding) {
									items.push({
										key: "embedding",
										icon: Boxes,
										label: "Embeddings",
										color: "text-indigo-500",
									});
								}
								const hasDecision = Array.isArray(modelDef.output)
									? modelDef.output.includes("decision")
									: false;
								if (hasDecision) {
									items.push({
										key: "decision",
										icon: SlidersHorizontal,
										label: "Decisions",
										color: "text-teal-500",
									});
								}
								if (
									Array.isArray(modelDef.output) &&
									modelDef.output.includes("search")
								) {
									items.push({
										key: "search",
										icon: Search,
										label: "Search API",
										color: "text-sky-500",
									});
								}
								if (providerMapping.rerank) {
									items.push({
										key: "rerank",
										icon: ListOrdered,
										label: "Rerank",
										color: "text-amber-500",
									});
								}
								if (providerMapping.webSearch) {
									items.push({
										key: "webSearch",
										icon: Globe,
										label: "Web Search",
										color: "text-sky-500",
									});
								}

								return items.map(({ key, icon: Icon, label, color }) => (
									<div
										key={key}
										className="inline-flex items-center gap-2 text-sm text-foreground"
									>
										<Icon className={`h-4 w-4 ${color}`} />
										<span className="text-muted-foreground">{label}</span>
									</div>
								));
							})()}
						</div>

						<ModelRating
							modelId={canonicalName}
							initialData={ratingsData ?? undefined}
						/>
					</div>

					{bannerDiscount && (
						<div className="mb-6">
							<GlobalDiscountBanner
								discount={bannerDiscount}
								providerName={
									bannerDiscount.provider
										? (providerInfo?.name ?? bannerDiscount.provider)
										: null
								}
							/>
						</div>
					)}

					<div className="mb-8">
						<h2 className="text-xl md:text-2xl font-semibold mb-4">
							Select Provider
						</h2>
						<ProviderTabs
							modelId={decodedName}
							providerIds={allProviderIds}
							activeProviderId={decodedProvider}
							branding={providerTabBranding}
						/>
					</div>

					<div className="mb-8">
						{mediaPricing ? (
							<div className="mb-8">
								<MediaPricingSection
									modelName={modelDef.name ?? modelDef.id}
									title={`${providerInfo?.name ?? decodedProvider} pricing for ${modelDef.name ?? modelDef.id}`}
									summary={describeMediaPricing(
										modelDef.name ?? modelDef.id,
										mediaOffers,
									)}
									data={mediaPricing}
									notes={buildMediaPricingNotes(
										mediaOffers,
										modelDef.maxVideoDurationSeconds,
									)}
								/>
							</div>
						) : (
							<div className="flex flex-col md:flex-row md:items-center md:justify-between mb-6 gap-2">
								<div>
									<h2 className="text-xl md:text-2xl font-semibold mb-2">
										{providerInfo?.name ?? decodedProvider} Pricing for{" "}
										{modelDef.name}
									</h2>
									<p className="text-muted-foreground">
										View detailed pricing and capabilities for this provider.
									</p>
								</div>
							</div>
						)}

						<DetailProviderCards
							performanceModelId={canonicalName}
							model={adaptedModel}
						/>
						{trainingNote ? (
							<p className="mt-4 text-sm text-muted-foreground">
								{trainingNote}
							</p>
						) : null}
						<WhereItRuns
							modelId={canonicalName}
							showProviderLinks={false}
							mappings={providerMappings
								.filter((p) => !isMappingDeactivated(p))
								.map((p) => ({
									providerId: p.providerId,
									providerName: providerInfo?.name ?? p.providerId,
									region: p.region,
								}))}
						/>
					</div>
				</div>
			</div>
			<Footer />
		</>
	);
}

export async function generateStaticParams() {
	const params: { name: string; provider: string }[] = [];

	for (const model of modelDefinitions) {
		const uniqueProviders = Array.from(
			new Set(model.providers.map((p) => p.providerId)),
		);
		for (const providerId of uniqueProviders) {
			params.push({
				name: encodeURIComponent(model.id),
				provider: encodeURIComponent(providerId),
			});
		}
	}

	return params;
}

export async function generateMetadata({
	params,
}: PageProps): Promise<Metadata> {
	const { name, provider } = await params;
	const decodedName = decodeRouteParam(name);
	const decodedProvider = decodeRouteParam(provider);

	const providerInfoPromise = findProviderInfo(decodedProvider);
	const model = await findPublicModelDefinition(decodedName);

	if (!model) {
		return {};
	}

	const providerInfo = await providerInfoPromise;
	const providerName = providerInfo?.name ?? decodedProvider;

	const title = `${model.name ?? model.id} on ${providerName}`;
	const description = `Pricing, latency, and capabilities for ${model.name ?? model.id} via ${providerName} on LLM Gateway.`;
	const canonical = `https://llmgateway.io/models/${encodeURIComponent(decodedName)}`;
	const ogImageUrl = `/models/${encodeURIComponent(decodedName)}/${encodeURIComponent(decodedProvider)}/opengraph-image`;

	return {
		title,
		description,
		alternates: {
			canonical,
		},
		openGraph: {
			title,
			description,
			type: "website",
			url: canonical,
			images: [
				{
					url: ogImageUrl,
					width: 1200,
					height: 630,
					alt: `${model.name ?? model.id} on ${providerName} model card`,
				},
			],
		},
		twitter: {
			card: "summary_large_image",
			title,
			description,
			images: [ogImageUrl],
		},
	};
}
