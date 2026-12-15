import { MARKETING_STATS } from "@llmgateway/shared";
import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = `LLM Gateway: One API. ${MARKETING_STATS.models} models.`;

export default function Image() {
	return socialCard({
		eyebrow: "Open-source AI gateway",
		title: "One API.",
		accent: `${MARKETING_STATS.models} models.`,
	});
}
