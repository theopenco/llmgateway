import { getIconForGuide } from "@/app/guides/og-icons";

import { socialCard } from "@llmgateway/shared/social-card";

import { allGuides } from "content-collections";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Setup guide";
export const dynamicParams = false;
export function generateStaticParams() {
	return allGuides.map((guide) => ({ slug: guide.slug }));
}
export default async function Image({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;
	const Icon = await getIconForGuide(slug);
	return await socialCard({
		eyebrow: "Setup guide",
		title: allGuides.find((guide) => guide.slug === slug)?.title ?? "Guides",
		art: "chip",
		mark: <Icon size={115} />,
	});
}
