import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: AI routing for the enterprise";

export default function Image() {
	return socialCard({
		eyebrow: "Enterprise",
		title: "AI routing for",
		accent: "the enterprise",
	});
}
