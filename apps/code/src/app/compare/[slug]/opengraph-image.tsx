import { socialCard } from "@llmgateway/shared/social-card";

import { allComparisons } from "content-collections";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Coding plans";
export const dynamicParams = false;
export function generateStaticParams() {
	return allComparisons
		.filter((entry) => !entry.draft)
		.map(({ slug }) => ({ slug }));
}
export default async function Image({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;

	return await socialCard({
		eyebrow: "Coding plans",
		brand: "devpass",
		title: "DevPass vs",
		accent:
			allComparisons.find((entry) => entry.slug === slug && !entry.draft)
				?.competitor ?? "alternatives",
	});
}
