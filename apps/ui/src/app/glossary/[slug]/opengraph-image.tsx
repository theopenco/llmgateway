import { getGlossaryTerm, glossaryTerms } from "@/lib/glossary";

import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Glossary";
export const dynamicParams = false;
export function generateStaticParams() {
	return glossaryTerms.map(({ slug }) => ({ slug }));
}
export default async function Image({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;

	return await socialCard({
		eyebrow: "Glossary",
		title: getGlossaryTerm(slug)?.question ?? "AI glossary",
		art: "guides",
	});
}
