import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Built with LLM Gateway";

export default function Image() {
	return socialCard({
		eyebrow: "App showcase",
		title: "Built with",
		accent: "LLM Gateway",
		art: "create",
	});
}
