import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Paying too much for AI?";

export default function Image() {
	return socialCard({
		eyebrow: "LLM savings audit",
		title: "Paying too",
		accent: "much for AI?",
		art: "pricing",
	});
}
