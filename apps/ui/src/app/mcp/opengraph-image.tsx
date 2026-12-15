import { MARKETING_STATS } from "@llmgateway/shared";
import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: One MCP server.";

export default function Image() {
	return socialCard({
		eyebrow: `${MARKETING_STATS.models} models`,
		title: "One MCP",
		accent: "server.",
	});
}
