import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: What will tokens cost?";

export default function Image() {
	return socialCard({
		eyebrow: "Cost calculator",
		title: "What will",
		accent: "tokens cost?",
		art: "pricing",
	});
}
