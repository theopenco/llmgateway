import { socialCard } from "@llmgateway/shared/social-card";

import { allMigrations } from "content-collections";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Migration guide";
export const dynamicParams = false;
export function generateStaticParams() {
	return allMigrations.map((migration) => ({ slug: migration.slug }));
}
export default async function Image({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;
	const migration = allMigrations.find((m) => m.slug === slug);
	return await socialCard({
		eyebrow: "Migration guide",
		title: migration?.title ?? "Switch to LLM Gateway",
		art: "guides",
	});
}
