import {
	getComparison,
	getComparisonSlugs,
	studioOf,
	STUDIOS,
} from "@/lib/comparisons";

import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Compare studios";
export const dynamicParams = false;
export function generateStaticParams() {
	return getComparisonSlugs().map((slug) => ({ slug }));
}
export default async function Image({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;
	const comparison = getComparison(slug);
	const studio = comparison ? studioOf(comparison) : STUDIOS.chat;
	return await socialCard({
		eyebrow: "Compare studios",
		brand: "lounge",
		title: `${studio.product} vs`,
		accent: comparison?.competitor ?? "alternatives",
	});
}
