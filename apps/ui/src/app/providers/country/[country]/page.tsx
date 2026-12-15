import { notFound } from "next/navigation";

import Footer from "@/components/landing/footer";
import { HeroRSC } from "@/components/landing/hero-rsc";
import { ProvidersGrid } from "@/components/providers/providers-grid";
import { JsonLd } from "@/components/seo/json-ld";
import { fetchModels, fetchProviders } from "@/lib/fetch-models";
import { socialCardImages } from "@/lib/og";
import {
	activeModelCounts,
	countApiModelsByProvider,
	customCarrierGridProviders,
	declaredComplianceByProvider,
	listedProviders,
	uploadedMarksByProvider,
} from "@/lib/providers-catalog";

import { getProviderCountries } from "@llmgateway/models";

import type { Metadata } from "next";

interface CountryPageProps {
	params: Promise<{ country: string }>;
}

function findCountry(code: string) {
	return getProviderCountries().find(
		(country) => country.code.toLowerCase() === code.toLowerCase(),
	);
}

function providersForCountry(code: string) {
	return listedProviders.filter((provider) => provider.headquarters === code);
}

function modelCountForProviders(
	providers: { id: string }[],
	modelCounts: Record<string, number>,
): number {
	return providers.reduce(
		(sum, provider) =>
			sum + (modelCounts[provider.id] ?? activeModelCounts[provider.id] ?? 0),
		0,
	);
}

async function loadCountryProviders(code: string) {
	const [apiProviders, apiModels] = await Promise.all([
		fetchProviders(),
		fetchModels(),
	]);
	const modelCounts = countApiModelsByProvider(apiModels);
	const extraProviders = customCarrierGridProviders(apiProviders, modelCounts);
	const countryProviders = [
		...providersForCountry(code),
		...extraProviders.filter((p) => p.headquarters === code),
	];
	return { apiProviders, modelCounts, extraProviders, countryProviders };
}

export default async function ProviderCountryPage({
	params,
}: CountryPageProps) {
	const { country: countryParam } = await params;
	const country = findCountry(countryParam);

	if (!country) {
		notFound();
	}

	const { apiProviders, modelCounts, extraProviders, countryProviders } =
		await loadCountryProviders(country.code);
	const uploadedLogos = uploadedMarksByProvider(apiProviders);
	const modelCount = modelCountForProviders(countryProviders, modelCounts);

	const countryUrl = `https://llmgateway.io/providers/country/${country.code.toLowerCase()}`;

	const collectionSchema = {
		"@context": "https://schema.org",
		"@type": "CollectionPage",
		name: `LLM providers headquartered in ${country.name}`,
		description: `Browse the ${countryProviders.length} AI providers headquartered in ${country.name} available through LLM Gateway's unified, OpenAI-compatible API.`,
		url: countryUrl,
		mainEntity: {
			"@type": "ItemList",
			numberOfItems: countryProviders.length,
			itemListElement: countryProviders.map((provider, index) => ({
				"@type": "ListItem",
				position: index + 1,
				url: `https://llmgateway.io/providers/${provider.id}`,
				name: provider.name,
			})),
		},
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
				name: country.name,
				item: countryUrl,
			},
		],
	};

	return (
		<div className="min-h-screen bg-white text-black dark:bg-black dark:text-white">
			<JsonLd data={[collectionSchema, breadcrumbSchema]} />
			<main>
				<HeroRSC />
				<ProvidersGrid
					countryCode={country.code}
					modelCounts={modelCounts}
					uploadedLogos={uploadedLogos}
					extraProviders={extraProviders}
					declaredCompliance={declaredComplianceByProvider(apiProviders)}
					heading={`${country.flag} AI Providers in ${country.name}`}
					subheading={`Access ${modelCount} models from ${countryProviders.length} AI ${
						countryProviders.length === 1 ? "provider" : "providers"
					} headquartered in ${country.name} through our unified API`}
				/>
			</main>
			<Footer />
		</div>
	);
}

export async function generateStaticParams() {
	return getProviderCountries().map((country) => ({
		country: country.code.toLowerCase(),
	}));
}

export async function generateMetadata({
	params,
}: CountryPageProps): Promise<Metadata> {
	const { country: countryParam } = await params;
	const country = findCountry(countryParam);

	if (!country) {
		return {};
	}

	const { countryProviders } = await loadCountryProviders(country.code);
	const description = `Browse ${countryProviders.length} AI providers headquartered in ${country.name} — access their models through LLM Gateway's OpenAI-compatible API with automatic fallback, caching, and cost analytics.`;
	const canonical = `/providers/country/${country.code.toLowerCase()}`;
	const images = socialCardImages(canonical, `AI providers in ${country.name}`);

	return {
		title: `AI Providers in ${country.name}`,
		description,
		alternates: { canonical },
		openGraph: {
			title: `AI Providers in ${country.name} | LLM Gateway`,
			description,
			type: "website",
			url: `https://llmgateway.io${canonical}`,
			images,
		},
		twitter: {
			card: "summary_large_image",
			images,
			title: `AI Providers in ${country.name} | LLM Gateway`,
			description,
		},
	};
}
