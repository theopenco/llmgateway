import {
	changelogProducts,
	changelogTags,
	isChangelogTag,
} from "@/lib/changelog";

import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Product updates from LLM Gateway";
export const dynamicParams = false;
export function generateStaticParams() {
	return changelogTags.map((tag) => ({ tag }));
}
export default async function Image({
	params,
}: {
	params: Promise<{ tag: string }>;
}) {
	const { tag } = await params;
	const brand = isChangelogTag(tag) ? tag : "llmgateway";
	return await socialCard({
		brand,
		title: "What’s new in",
		accent: changelogProducts[brand].name,
		eyebrow: "Changelog",
	});
}
