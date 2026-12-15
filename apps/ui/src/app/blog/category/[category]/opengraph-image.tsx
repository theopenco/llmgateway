import {
	findBlogCategoryLabel,
	getBlogCategories,
} from "@/lib/blog-categories";

import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Blog";
export const dynamicParams = false;

export function generateStaticParams() {
	return Array.from(getBlogCategories().keys()).map((category) => ({
		category,
	}));
}

export default async function BlogCategoryOgImage({
	params,
}: {
	params: Promise<{ category: string }>;
}) {
	const { category } = await params;
	const label = findBlogCategoryLabel(category) ?? "Blog";
	return await socialCard({ eyebrow: "Blog", title: label, art: "guides" });
}
