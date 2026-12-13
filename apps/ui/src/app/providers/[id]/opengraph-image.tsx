import { getOgProviderIcon } from "@/lib/og-icons";
import { activeModelCounts } from "@/lib/providers-catalog";
import { safeDecodeURIComponent } from "@/lib/route-params";

import {
	getProviderCountries,
	providers as providerDefinitions,
} from "@llmgateway/models";
import { ogIconSize } from "@llmgateway/shared/components";
import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway provider profile";
// Prerendered at build time: rendering these cards on demand runs satori inside
// the request, which the production pods do not have the headroom for and which
// took the whole route down with a 503. dynamicParams keeps unknown ids from
// reaching the renderer at runtime at all.
export const dynamicParams = false;

export function generateStaticParams() {
	return providerDefinitions
		.filter((provider) => provider.name !== "LLM Gateway")
		.map((provider) => ({ id: provider.id }));
}

interface ImageProps {
	params: Promise<{ id: string }>;
}

const countryNames = new Map(
	getProviderCountries().map((country) => [country.code, country.name]),
);

export default async function ProviderOgImage({ params }: ImageProps) {
	const { id } = await params;
	const provider = providerDefinitions.find(
		(p) => p.id === (safeDecodeURIComponent(id) ?? id),
	);
	if (!provider || provider.name === "LLM Gateway") {
		return await socialCard({
			eyebrow: "Provider directory",
			title: "Explore providers",
		});
	}
	const Icon = getOgProviderIcon(provider.id);
	const count = activeModelCounts[provider.id] ?? 0;
	const country =
		provider.headquarters && countryNames.get(provider.headquarters);
	return await socialCard({
		eyebrow: country ? `Provider / ${country}` : "Provider",
		title: provider.name,
		detail:
			"managedInAirside" in provider && provider.managedInAirside
				? "Listed via Airside"
				: `${count} ${count === 1 ? "model" : "models"}`,
		art: "chip",
		mark: <Icon {...ogIconSize(Icon, 114)} />,
	});
}
