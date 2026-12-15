import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "DevPass model census";
export default async function ModelCensusOgImage({
	params,
}: {
	params: Promise<{ year: string }>;
}) {
	const { year } = await params;
	return await socialCard({
		brand: "devpass",
		title: "Which coding models are worth it?",
		eyebrow: `${year} model census`,
	});
}
