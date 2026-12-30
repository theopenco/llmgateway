import { notFound, redirect } from "next/navigation";

import Footer from "@/components/landing/footer";
import { HeroRSC } from "@/components/landing/hero-rsc";
import { ProvidersGrid } from "@/components/providers/providers-grid";
import { JsonLd } from "@/components/seo/json-ld";
import { fetchModels, fetchProviders } from "@/lib/fetch-models";
import { socialCardImages } from "@/lib/og";
import {
	buildProviderDirectory,
	liveProviderCountries,
	uploadedMarksByProvider,
} from "@/lib/providers-catalog";

import { getProviderCountries } from "@llmgateway/models";
import { COUNTRY_CODES } from "@llmgateway/shared/airside-billing-details";

import type { Metadata } from "next";

interface CountryPageProps {
	params: Promise<{ country: string }>;
}

/** Checked before uppercasing, which turns "ß" into "SS" and "uſ" into "US". The list holds the
 * ISO 3166-1 codes plus XK, which Kosovo uses without an ISO code. */
function isCountryCode(value: string) {
	return /^[A-Za-z]{2}$/.test(value) && COUNTRY_CODES.has(value.toUpperCase());
}

async function loadCountry(param: string) {
	if (!isCountryCode(param)) {
		return undefined;
	}
	const [apiProviders, apiModels] = await Promise.all([
		fetchProviders(),
		fetchModels(),
	]);
	const code = param.toUpperCase();
	const country = liveProviderCountries(apiProviders, apiModels).find(
		(candidate) => candidate.code === code,
	);
	return (
		country && {
			country,
			...buildProviderDirectory(apiProviders, apiModels, code),
			uploadedLogos: uploadedMarksByProvider(apiProviders),
		}
	);
}

export default async function ProviderCountryPage({
	params,
}: CountryPageProps) {
	const { country: countryParam } = await params;
	const live = await loadCountry(countryParam);

	if (!live) {
		// A country's page leaves with its last provider and may come back, so
		// send visitors to the directory without a permanent redirect.
		if (isCountryCode(countryParam)) {
			redirect("/providers");
		}
		notFound();
	}

	const {
		country,
		providers: countryProviders,
		modelCount,
		uploadedLogos,
	} = live;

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
					providers={countryProviders}
					modelCount={modelCount}
					uploadedLogos={uploadedLogos}
					heading={`${country.flag} AI Providers in ${country.name}`}
					subheading={`Access ${modelCount} distinct ${modelCount === 1 ? "model" : "models"} from ${countryProviders.length} AI ${countryProviders.length === 1 ? "provider" : "providers"} headquartered in ${country.name} through our unified API`}
				/>
			</main>
			<Footer />
		</div>
	);
}

export async function generateStaticParams() {
	const [apiProviders, apiModels] = await Promise.all([
		fetchProviders(),
		fetchModels(),
	]);
	return liveProviderCountries(apiProviders, apiModels).map((country) => ({
		country: country.code.toLowerCase(),
	}));
}

export async function generateMetadata({
	params,
}: CountryPageProps): Promise<Metadata> {
	const { country: countryParam } = await params;
	const live = await loadCountry(countryParam);

	if (!live) {
		return {};
	}

	const { country, providers: countryProviders } = live;
	const description = `Browse ${countryProviders.length} AI providers headquartered in ${country.name} — access their models through LLM Gateway's OpenAI-compatible API with automatic fallback, caching, and cost analytics.`;
	const canonical = `/providers/country/${country.code.toLowerCase()}`;
	// Cards are prerendered from the static catalogue only; a country that
	// arrived with an Airside carrier shares the directory's card.
	const hasCard = getProviderCountries().some(
		(candidate) => candidate.code === country.code,
	);
	const images = socialCardImages(
		hasCard ? canonical : "/providers",
		`AI providers in ${country.name}`,
	);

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
