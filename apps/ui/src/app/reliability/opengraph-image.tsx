import { MARKETING_STATS } from "@llmgateway/shared";
import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = `LLM Gateway: ${MARKETING_STATS.uptimeSla} Enterprise Cloud uptime SLA`;

export default function Image() {
	return socialCard({
		eyebrow: "Reliability",
		title: MARKETING_STATS.uptimeSla,
		accent: "Enterprise Cloud uptime SLA",
	});
}
