import { features, getFeatureBySlug } from "@/lib/features";

import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Gateway features";
export const dynamicParams = false;
export function generateStaticParams() {
	return features.map((feature) => ({ slug: feature.slug }));
}
export default async function Image({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;

	return await socialCard({
		eyebrow: "Gateway features",
		title: getFeatureBySlug(slug)?.title ?? "Features",
	});
}
