import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: The state of AI usage";

export default function Image() {
	return socialCard({
		eyebrow: "2026 · Interactive report",
		title: "The state of",
		accent: "AI usage",
		art: "release",
	});
}
