import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: AI apps with a head start.";

export default function Image() {
	return socialCard({
		eyebrow: "Starter templates",
		title: "AI apps with",
		accent: "a head start.",
		art: "create",
	});
}
