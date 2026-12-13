import { getProviderCountries } from "@llmgateway/models";
import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogContentType as contentType,
	ogSize as size,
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

	return await socialCard({
		eyebrow: "Provider headquarters",
		title: "AI providers in",
		accent: match?.name ?? "each country",
	});
}
