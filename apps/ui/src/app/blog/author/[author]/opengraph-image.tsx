import { getBlogAuthors } from "@/lib/blog-authors";

import { socialCard } from "@llmgateway/shared/social-card";

import { allBlogs } from "content-collections";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
const authors = getBlogAuthors(allBlogs);
export const alt = "Blog author";
export const dynamicParams = false;
export function generateStaticParams() {
	return authors.map(({ slug }) => ({ author: slug }));
}
export default async function Image({
	params,
}: {
	params: Promise<{ author: string }>;
}) {
	const { author } = await params;

	return await socialCard({
		eyebrow: "Blog author",
		title: "Articles by",
		accent: authors.find((a) => a.slug === author)?.name ?? "LLM Gateway",
		art: "guides",
	});
}
