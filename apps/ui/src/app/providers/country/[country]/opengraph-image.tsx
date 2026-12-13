import {
	countModelsForProviders,
	listedProviders,
} from "@/lib/providers-catalog";

import { getProviderCountries } from "@llmgateway/models";
import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM providers by country";
// Satori cannot run at request time in production; prerender every country.
export const dynamicParams = false;

export function generateStaticParams() {
	return getProviderCountries().map((country) => ({
		country: country.code.toLowerCase(),
	}));
}

export default async function ProviderCountryOgImage({
	params,
}: {
	params: Promise<{ country: string }>;
}) {
	const { country } = await params;
	const match = getProviderCountries().find(
		(c) => c.code.toLowerCase() === country.toLowerCase(),
	);
	const countryProviders = match
		? listedProviders.filter((p) => p.headquarters === match.code)
		: [];
	const modelCount = countModelsForProviders(
		new Set(countryProviders.map((provider) => provider.id)),
	);
	return await socialCard({
		eyebrow: "Provider headquarters",
		title: "AI providers in",
		accent: match?.name ?? "each country",
		detail: `${countryProviders.length} ${countryProviders.length === 1 ? "provider" : "providers"} · ${modelCount} ${modelCount === 1 ? "model" : "models"}`,
	});
}
