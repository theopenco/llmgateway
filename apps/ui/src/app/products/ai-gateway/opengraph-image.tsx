import { MARKETING_STATS } from "@llmgateway/shared";
import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = `LLM Gateway: ${MARKETING_STATS.providers} providers. One API.`;

export default function Image() {
	return socialCard({
		eyebrow: "AI gateway",
		title: `${MARKETING_STATS.providers} providers.`,
		accent: "One API.",
	});
}
