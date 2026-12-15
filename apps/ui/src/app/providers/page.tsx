import Footer from "@/components/landing/footer";
import { HeroRSC } from "@/components/landing/hero-rsc";
import { ProvidersGrid } from "@/components/providers/providers-grid";
import { JsonLd } from "@/components/seo/json-ld";
import { fetchModels, fetchProviders } from "@/lib/fetch-models";
import {
	countApiModelsByProvider,
	customCarrierGridProviders,
	declaredComplianceByProvider,
	listedProviders,
	uploadedMarksByProvider,
} from "@/lib/providers-catalog";

import { MARKETING_STATS } from "@llmgateway/shared/marketing";

import type { Metadata } from "next";

export const metadata: Metadata = {
	title: "LLM Providers",
	description: `Browse ${MARKETING_STATS.providers} providers on LLM Gateway. Compare supported models and pricing through one API.`,
	alternates: { canonical: "/providers" },
	openGraph: {
		title: "LLM Providers | LLM Gateway",
		description: `Browse ${MARKETING_STATS.providers} providers on LLM Gateway. Compare supported models and pricing through one API.`,
		url: "https://llmgateway.io/providers",
		type: "website",
	},
};

const collectionSchema = {
	"@context": "https://schema.org",
	"@type": "CollectionPage",
	name: "LLM Providers",
	description: `Compare models and pricing across ${MARKETING_STATS.providers} providers on LLM Gateway.`,
	url: "https://llmgateway.io/providers",
	mainEntity: {
		"@type": "ItemList",
		numberOfItems: listedProviders.length,
		itemListElement: listedProviders.map((provider, index) => ({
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
	],
};

export default async function ProvidersPage() {
	// Carrier-uploaded branding (Airside claims) overlays the built-in marks.
	const [apiProviders, apiModels] = await Promise.all([
		fetchProviders(),
		fetchModels(),
	]);
	const uploadedLogos = uploadedMarksByProvider(apiProviders);
	const modelCounts = countApiModelsByProvider(apiModels);

	const extraProviders = customCarrierGridProviders(apiProviders, modelCounts);

	return (
		<div className="min-h-screen bg-white text-black dark:bg-black dark:text-white">
			<JsonLd data={[collectionSchema, breadcrumbSchema]} />
			<main>
				<HeroRSC />
				<ProvidersGrid
					uploadedLogos={uploadedLogos}
					extraProviders={extraProviders}
					modelCounts={modelCounts}
					declaredCompliance={declaredComplianceByProvider(apiProviders)}
				/>
			</main>
			<Footer />
		</div>
	);
}
