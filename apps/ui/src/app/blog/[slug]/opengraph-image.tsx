import { notFound } from "next/navigation";

import { ogImage } from "@/lib/og";

import { allBlogs } from "content-collections";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway Blog";
export const dynamicParams = false;
const published = allBlogs.filter((entry) => !entry.draft);
export function generateStaticParams() {
	return published.map(({ slug }) => ({ slug }));
}
export default async function Image({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;
	const entry = published.find((post) => post.slug === slug);
	if (!entry) {
		notFound();
	}
	return await ogImage(entry);
}
