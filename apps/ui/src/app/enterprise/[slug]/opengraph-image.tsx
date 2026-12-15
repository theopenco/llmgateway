import {
	enterpriseFeatures,
	getEnterpriseFeatureBySlug,
} from "@/lib/enterprise-features";

import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Enterprise";
export const dynamicParams = false;

export function generateStaticParams() {
	return enterpriseFeatures.map((feature) => ({ slug: feature.slug }));
}

export default async function EnterpriseFeatureOgImage({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;
	const feature = getEnterpriseFeatureBySlug(slug);
	return await socialCard({
		eyebrow: "Enterprise",
		title: feature?.title ?? "Enterprise",
	});
}
