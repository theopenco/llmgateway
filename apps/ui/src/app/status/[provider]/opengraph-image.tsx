import { getOgProviderIcon } from "@/lib/og-icons";
import { findStatusProvider, statusProviders } from "@/lib/provider-status";

import { ogIconSize } from "@llmgateway/shared/components";
import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "API status";
export const dynamicParams = false;
export function generateStaticParams() {
	return statusProviders.map(({ id }) => ({ provider: id }));
}
export default async function Image({
	params,
}: {
	params: Promise<{ provider: string }>;
}) {
	const { provider } = await params;
	const Icon = getOgProviderIcon(provider);
	return await socialCard({
		eyebrow: "Uptime & incidents",
		title: findStatusProvider(provider)?.name ?? "Provider",
		accent: "API status",
		art: "chip",
		mark: <Icon {...ogIconSize(Icon, 114)} />,
	});
}
