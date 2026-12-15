import { socialCard } from "@llmgateway/shared/social-card";

import { allLegals } from "content-collections";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Legal";
export const dynamicParams = false;

export function generateStaticParams() {
	return allLegals.map((entry) => ({ slug: entry.slug }));
}

export default async function LegalOgImage({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;
	const entry = allLegals.find((e) => e.slug === slug);
	return await socialCard({
		eyebrow: "Legal",
		title: entry?.title ?? "Legal & policies",
		art: "guides",
	});
}
