import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: What does Copilot cost?";

export default function Image() {
	return socialCard({
		eyebrow: "Cost calculator",
		title: "What does",
		accent: "Copilot cost?",
		art: "pricing",
	});
}
