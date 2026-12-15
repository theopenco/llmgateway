import { usageReportYears } from "@/lib/usage-report";

import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Annual report";
export const dynamicParams = false;

export function generateStaticParams() {
	return usageReportYears().map((year) => ({ year: String(year) }));
}

export default async function StateOfLlmUsageOgImage({
	params,
}: {
	params: Promise<{ year: string }>;
}) {
	const { year } = await params;
	return await socialCard({
		eyebrow: "Annual report",
		title: "State of LLM usage",
		accent: year,
		art: "release",
	});
}
