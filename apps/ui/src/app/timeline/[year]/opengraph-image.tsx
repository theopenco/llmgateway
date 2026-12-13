import { models as modelDefinitions } from "@llmgateway/models";
import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Model release timeline";
export const dynamicParams = false;

export function generateStaticParams() {
	const years = new Set<string>();

	for (const model of modelDefinitions) {
		if (!("releasedAt" in model) || !model.releasedAt) {
			continue;
		}
		const date = new Date(model.releasedAt);
		if (!Number.isNaN(date.getTime())) {
			years.add(String(date.getUTCFullYear()));
		}
	}

	return Array.from(years, (year) => ({ year }));
}

interface ImageProps {
	params: Promise<{ year: string }>;
}

export default async function TimelineYearOgImage({ params }: ImageProps) {
	const { year } = await params;

	const count = modelDefinitions.filter((model) => {
		if (!("releasedAt" in model) || !model.releasedAt) {
			return false;
		}
		const date = new Date(model.releasedAt);
		return (
			!Number.isNaN(date.getTime()) && String(date.getUTCFullYear()) === year
		);
	}).length;

	return await socialCard({
		eyebrow: "Model release timeline",
		title: `${count} ${count === 1 ? "model" : "models"}`,
		accent: `in ${year}`,
		art: "release",
	});
}
