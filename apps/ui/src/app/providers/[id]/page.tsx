import { notFound } from "next/navigation";

import { BlogMentionsList } from "@/components/blog/blog-mentions-list";
import { CompareFaq } from "@/components/compare/compare-faq";
import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { adaptProviderMapping } from "@/components/models/adapt-model";
import { Hero } from "@/components/providers/hero";
import { ProviderModelsGrid } from "@/components/providers/provider-models-grid";
import { ProviderRegions } from "@/components/providers/provider-regions";
import { ProviderStatsRow } from "@/components/providers/provider-stats-row";
import { DataAsOf } from "@/components/seo/data-as-of";
import { JsonLd } from "@/components/seo/json-ld";
import { fetchModels, fetchProviders } from "@/lib/fetch-models";
import { pageTitle } from "@/lib/page-title";

import {
	getOwnKeyTrainingNote,
	models as modelDefinitions,
	providers as providerDefinitions,
	type ModelDefinition,
	type ProviderModelMapping,
} from "@llmgateway/models";
import { isPremiumModel } from "@llmgateway/shared";
import { isMappingDeactivated } from "@llmgateway/shared/components";

import type { CompareFaqItem } from "@/components/compare/compare-faq";
import type {
	ApiModel,
	ApiModelProviderMapping,
	ApiProvider,
} from "@/lib/fetch-models";
import type { Metadata } from "next";

const regionNames = new Intl.DisplayNames(["en"], { type: "region" });

interface ModelWithProviders extends ApiModel {
	providerDetails: Array<{
		provider: ApiModelProviderMapping;
		providerInfo: ApiProvider;
	}>;
}

interface ProviderPageProps {
	params: Promise<{ id: string }>;
}

/**
 * Fallback for providers that exist only in the DB catalogue (custom Airside
 * carriers): the static definitions know nothing about them, so the page is
 * built from the API's provider + model data instead of 404ing.
 */
async function renderDynamicProviderPage(id: string) {
	const [apiProviders, apiModels] = await Promise.all([
		fetchProviders(),
		fetchModels(),
	]);
	const apiProvider = apiProviders.find((p) => p.id === id);
	if (!apiProvider) {
		return null;
	}
	const providerModels: ModelWithProviders[] = apiModels
		.filter((model) =>
			model.mappings.some(
				(mapping) => mapping.providerId === id && mapping.status === "active",
			),
		)
		.map((model) => ({
			...model,
			// The grid and cards read providerDetails only; keeping every other
			// provider's mappings would serialize them all into the page HTML.
			mappings: [],
			providerDetails: model.mappings
				.filter((mapping) => mapping.providerId === id)
				.map((mapping) => ({ provider: mapping, providerInfo: apiProvider })),
		}));
	const uploadedLogo = apiProvider.airsideLogoUrl ?? undefined;
	const providerName = apiProvider.name ?? id;
	const description =
		apiProvider.description && apiProvider.description !== "(empty)"
			? apiProvider.description
			: null;

	return (
		<div className="min-h-screen bg-white text-black dark:bg-black dark:text-white">
			<main>
				<Navbar />
				<Hero
					providerId={id as (typeof providerDefinitions)[number]["id"]}
					uploadedLogo={uploadedLogo}
					dynamicProvider={{ name: providerName, description }}
					airsideProfile={apiProvider.airsideProfile ?? null}
					certification={apiProvider.airsideCertification ?? null}
				/>
				<ProviderStatsRow providerId={id} />
				<section className="py-12 bg-background">
					<div className="container mx-auto px-4">
						<h2 className="text-3xl font-bold mb-2">Available Models</h2>
						<DataAsOf className="mb-8" />
						<ProviderModelsGrid models={providerModels} />
					</div>
				</section>
				<CompareFaq
					heading={`${providerName} API questions`}
					faqs={buildProviderFaqs(
						{ id, name: providerName },
						providerModels.filter((model) =>
							model.providerDetails.some(
								({ provider: mapping }) => !isMappingDeactivated(mapping),
							),
						),
					)}
				/>
			</main>
			<Footer />
		</div>
	);
}

export default async function ProviderPage({ params }: ProviderPageProps) {
	const { id } = await params;

	const provider = providerDefinitions.find((p) => p.id === id);

	if (provider?.name === "LLM Gateway") {
		notFound();
	}

	if (!provider) {
		const dynamicPage = await renderDynamicProviderPage(id);
		if (dynamicPage) {
			return dynamicPage;
		}
		notFound();
	}

	const [apiProviders, apiModels] = await Promise.all([
		fetchProviders(),
		fetchModels(),
	]);
	const apiProvider = apiProviders.find((p) => p.id === id);
	const uploadedLogo = apiProvider?.airsideLogoUrl ?? undefined;
	const apiModelById = new Map(apiModels.map((m) => [m.id, m]));
	const discountByModelId = new Map<string, string>();
	for (const apiModel of apiModels) {
		for (const mapping of apiModel.mappings) {
			if (
				mapping.providerId === provider.id &&
				mapping.discount &&
				parseFloat(mapping.discount) > 0
			) {
				discountByModelId.set(apiModel.id, mapping.discount);
			}
		}
	}

	// Convert ModelDefinition to ApiModel-like structure
	const convertToApiModel = (
		def: ModelDefinition,
		map: ProviderModelMapping,
		providerInfo: (typeof providerDefinitions)[number],
	): ModelWithProviders => {
		const adapted = adaptProviderMapping(
			{
				...map,
				discount: discountByModelId.get(def.id) ?? null,
				providerInfo,
			},
			def.id,
			def.output,
		);

		return {
			id: def.id,
			premium: apiModelById.get(def.id)?.premium ?? isPremiumModel(def.id),
			createdAt: new Date().toISOString(),
			releasedAt: def.releasedAt?.toISOString() ?? null,
			name: def.name ?? null,
			aliases: def.aliases ?? null,
			description: def.description ?? null,
			family: def.family,
			free: def.free ?? null,
			output: def.output ?? null,
			stability: def.stability ?? null,
			status: "active",
			mappings: [],
			providerDetails: [
				{
					provider: {
						...adapted.provider,
						createdAt: new Date().toISOString(),
					},
					providerInfo: {
						...adapted.providerInfo,
						createdAt: new Date().toISOString(),
						cancellation: providerInfo.cancellation ?? null,
						announcement: providerInfo.announcement ?? null,
					},
				},
			],
		};
	};

	const staticProviderModels: ModelWithProviders[] = modelDefinitions
		.filter((model) =>
			model.providers.some((p) => p.providerId === provider.id),
		)
		.map((model) => {
			const currentProviderMapping = model.providers.find(
				(p) => p.providerId === provider.id,
			)!;
			const providerInfo = providerDefinitions.find(
				(p) => p.id === provider.id,
			)!;

			return convertToApiModel(model, currentProviderMapping, providerInfo);
		})
		.sort((a, b) => {
			const aDate = a.releasedAt ? new Date(a.releasedAt).getTime() : 0;
			const bDate = b.releasedAt ? new Date(b.releasedAt).getTime() : 0;
			return bDate - aDate; // Descending (newest first)
		});

	// The API catalogue includes approved Airside listings and is authoritative
	// for mappings it serves. Keep unmatched static definitions as a deployment
	// fallback while the catalogue sync catches up.
	const publicProviderInfo: ApiProvider =
		apiProvider ??
		({
			id: provider.id,
			createdAt: new Date().toISOString(),
			name: provider.name,
			description: provider.description ?? null,
			cancellation: provider.cancellation ?? null,
			color: provider.color ?? null,
			website: provider.website ?? null,
			announcement: provider.announcement ?? null,
			status: "active",
		} satisfies ApiProvider);
	const apiProviderModels: ModelWithProviders[] = apiModels
		.filter((model) =>
			model.mappings.some(
				(mapping) =>
					mapping.providerId === provider.id && mapping.status === "active",
			),
		)
		.map((model) => ({
			...model,
			// The grid and cards read providerDetails only; keeping every other
			// provider's mappings would serialize them all into the page HTML.
			mappings: [],
			providerDetails: model.mappings
				.filter(
					(mapping) =>
						mapping.providerId === provider.id && mapping.status === "active",
				)
				.map((mapping) => ({
					provider: mapping,
					providerInfo: publicProviderInfo,
				})),
		}));
	const apiModelIds = new Set(apiProviderModels.map((model) => model.id));
	// A listing the carrier paused or delisted stays off the page: its static
	// mapping must not stand in for it.
	const unlistedModelIds = new Set(
		apiModels
			.filter((model) => model.unlistedProviderIds?.includes(provider.id))
			.map((model) => model.id),
	);
	const providerModels = [
		...apiProviderModels,
		...staticProviderModels.filter(
			(model) => !apiModelIds.has(model.id) && !unlistedModelIds.has(model.id),
		),
	].sort((a, b) => {
		const aDate = a.releasedAt ? new Date(a.releasedAt).getTime() : 0;
		const bDate = b.releasedAt ? new Date(b.releasedAt).getTime() : 0;
		return bDate - aDate;
	});

	// Deactivated models are still reachable behind the grid's toggle, but they
	// are not part of what this provider currently offers.
	const activeProviderModels = providerModels.filter((model) =>
		model.providerDetails.some(
			({ provider: mapping }) => !isMappingDeactivated(mapping),
		),
	);

	const providerUrl = `https://llmgateway.io/providers/${provider.id}`;

	const organizationSchema = {
		"@context": "https://schema.org",
		"@type": "Organization",
		name: provider.name,
		url: provider.website ?? providerUrl,
		...(provider.description ? { description: provider.description } : {}),
		subjectOf: {
			"@type": "WebPage",
			url: providerUrl,
		},
	};

	const itemListSchema = {
		"@context": "https://schema.org",
		"@type": "ItemList",
		name: `${provider.name} models on LLM Gateway`,
		numberOfItems: activeProviderModels.length,
		itemListElement: activeProviderModels.map((model, index) => ({
			"@type": "ListItem",
			position: index + 1,
			url: `https://llmgateway.io/models/${encodeURIComponent(model.id)}`,
			name: model.name ?? model.id,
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
				name: "Providers",
				item: "https://llmgateway.io/providers",
			},
			{
				"@type": "ListItem",
				position: 3,
				name: provider.name,
				item: providerUrl,
			},
		],
	};

	return (
		<div className="min-h-screen bg-white text-black dark:bg-black dark:text-white">
			<JsonLd data={[organizationSchema, itemListSchema, breadcrumbSchema]} />
			<main>
				<Navbar />
				<Hero
					providerId={provider.id}
					uploadedLogo={uploadedLogo}
					airsideProfile={apiProvider?.airsideProfile ?? null}
					certification={apiProvider?.airsideCertification ?? null}
				/>

				<ProviderStatsRow providerId={provider.id} />
				<ProviderRegions providerId={provider.id} />

				<section className="py-12 bg-background">
					<div className="container mx-auto px-4">
						<h2 className="text-3xl font-bold mb-2">Available Models</h2>
						<DataAsOf className="mb-8" />
						<ProviderModelsGrid models={providerModels} />
						<div className="mt-12">
							<BlogMentionsList
								kind="provider"
								ids={[provider.id]}
								name={provider.name}
							/>
						</div>
					</div>
				</section>
				<CompareFaq
					heading={`${provider.name} API questions`}
					faqs={buildProviderFaqs(provider, activeProviderModels)}
				/>
			</main>
			<Footer />
		</div>
	);
}

export async function generateStaticParams() {
	return providerDefinitions
		.filter((provider) => provider.name !== "LLM Gateway")
		.map((provider) => ({
			id: provider.id,
		}));
}

export async function generateMetadata({
	params,
}: ProviderPageProps): Promise<Metadata> {
	const { id } = await params;

	const provider = providerDefinitions.find((p) => p.id === id);
	// Only the DB-only branch below reads the providers; fetched alongside the
	// models rather than after them.
	const [apiModels, apiProviders] = await Promise.all([
		fetchModels(),
		provider ? [] : fetchProviders(),
	]);
	const activeModelCount = (providerId: string) =>
		apiModels.filter((model) =>
			model.mappings.some(
				(mapping) =>
					mapping.providerId === providerId &&
					mapping.status === "active" &&
					!isMappingDeactivated(mapping),
			),
		).length;
	const describe = (name: string, modelCount: number) =>
		`Access ${modelCount} ${name} ${
			modelCount === 1 ? "model" : "models"
		} through LLM Gateway's OpenAI-compatible API with per-token pricing, automatic fallback, caching, and cost analytics.`;

	if (provider?.name === "LLM Gateway") {
		return {};
	}

	if (!provider) {
		const apiProvider = apiProviders.find((p) => p.id === id);
		if (!apiProvider) {
			return {};
		}
		const name = apiProvider.name ?? apiProvider.id;
		const title = `${name} API — Models & Pricing`;
		const description = describe(name, activeModelCount(apiProvider.id));
		return {
			title: pageTitle(title),
			description,
			alternates: { canonical: `/providers/${id}` },
			// The segment's OG card only prerenders static providers
			// (dynamicParams=false); advertise the site card instead of a 404.
			openGraph: {
				title: `${title} | LLM Gateway`,
				description,
				type: "website",
				url: `https://llmgateway.io/providers/${id}`,
				images: ["/opengraph.png"],
			},
			twitter: {
				card: "summary_large_image",
				title: `${title} | LLM Gateway`,
				description,
				images: ["/opengraph.png"],
			},
		};
	}

	const servedModelIds = new Set(
		apiModels
			.filter((model) =>
				model.mappings.some(
					(mapping) =>
						mapping.providerId === provider.id && mapping.status === "active",
				),
			)
			.map((model) => model.id),
	);
	const unlistedModelIds = new Set(
		apiModels
			.filter((model) => model.unlistedProviderIds?.includes(provider.id))
			.map((model) => model.id),
	);
	const staticFallbackCount = (
		modelDefinitions as readonly ModelDefinition[]
	).filter(
		(model) =>
			!servedModelIds.has(model.id) &&
			!unlistedModelIds.has(model.id) &&
			model.providers.some(
				(p) => p.providerId === provider.id && !isMappingDeactivated(p),
			),
	).length;
	const modelCount = activeModelCount(provider.id) + staticFallbackCount;
	const description = describe(provider.name, modelCount);

	return {
		title: pageTitle(`${provider.name} API — Models & Pricing`),
		description,
		alternates: { canonical: `/providers/${provider.id}` },
		openGraph: {
			title: `${provider.name} API — Models & Pricing | LLM Gateway`,
			description,
			type: "website",
			url: `https://llmgateway.io/providers/${provider.id}`,
		},
		twitter: {
			card: "summary_large_image",
			title: `${provider.name} API — Models & Pricing | LLM Gateway`,
			description,
		},
	};
}
function buildProviderFaqs(
	provider: ProviderFaqSource,
	models: ModelWithProviders[],
): CompareFaqItem[] {
	const names = models.slice(0, 5).map((model) => model.name ?? model.id);
	const example = models[0]?.id;
	const faqs: CompareFaqItem[] = [
		{
			question: `How do I use the ${provider.name} API?`,
			answer: `Create an LLM Gateway API key and point any OpenAI-compatible SDK at https://api.llmgateway.io/v1.${
				example
					? ` Set the model to ${example}. On pay-as-you-go keys, ${provider.id}/${example} pins every request to ${provider.name}; DevPass coding plans do not support provider pinning.`
					: ""
			} You do not need a separate ${provider.name} account or SDK.`,
		},
	];
	if (names.length) {
		faqs.push({
			question: `Which ${provider.name} models are available?`,
			answer: `LLM Gateway serves ${models.length} ${provider.name} ${
				models.length === 1 ? "model" : "models"
			}${
				models.length > names.length ? ", including" : ":"
			} ${names.join(", ")}. Each model page lists per-token pricing, context window and capabilities.`,
		});
	}
	if (
		provider.dataPolicy &&
		provider.dataPolicy.apiTraining !== null &&
		provider.dataPolicy.apiTraining !== undefined
	) {
		const ownKeyNote = getOwnKeyTrainingNote(
			providerDefinitions.find((entry) => entry.id === provider.id),
		);
		faqs.push({
			question: `Does ${provider.name} train on API data?`,
			answer: provider.dataPolicy.apiTraining
				? `Yes. ${provider.name}'s published policy allows training on API traffic. Use provider routing rules in LLM Gateway to keep sensitive workloads on providers that do not.`
				: (ownKeyNote ??
					`No. ${provider.name}'s published policy states that API traffic is not used for model training.`),
		});
	}
	if (provider.headquarters) {
		faqs.push({
			question: `Where is ${provider.name} based?`,
			answer: `${provider.name} is headquartered in ${
				regionNames.of(provider.headquarters) ?? provider.headquarters
			}. LLM Gateway shows each provider's location and data policy so you can route by compliance requirements.`,
		});
	}
	faqs.push({
		question: `What happens if the ${provider.name} API is down?`,
		answer: `When you request a model without a provider prefix, LLM Gateway retries failed requests on other providers that serve the same model, so an outage at ${provider.name} does not have to take your app down. Send X-No-Fallback: true with a provider-pinned model when every request must reach ${provider.name}.`,
	});
	return faqs;
}
interface ProviderFaqSource {
	id: string;
	name: string;
	dataPolicy?: { apiTraining?: boolean | null } | null;
	headquarters?: string | null;
}
