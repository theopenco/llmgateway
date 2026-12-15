import { socialCard } from "@llmgateway/shared/social-card";

import { allUseCases, type UseCase } from "content-collections";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Use cases";
export const dynamicParams = false;

export function generateStaticParams() {
	return allUseCases
		.filter((entry: UseCase) => !entry.draft)
		.map((entry: UseCase) => ({ slug: entry.slug }));
}

export default async function UseCaseOgImage({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;
	const entry = allUseCases.find((e: UseCase) => e.slug === slug);
	return await socialCard({
		eyebrow: "Use cases",
		title: entry?.title ?? "Use cases",
		art: "create",
	});
}
