import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Is your API online?";

export default function Image() {
	return socialCard({
		eyebrow: "Provider status",
		title: "Is your API",
		accent: "online?",
	});
}
