import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: What will you build?";

export default function Image() {
	return socialCard({
		eyebrow: "Use cases",
		title: "What will",
		accent: "you build?",
		art: "create",
	});
}
