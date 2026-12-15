import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: What’s new at the gate?";

export default function Image() {
	return socialCard({
		eyebrow: "Product updates",
		title: "What’s new",
		accent: "at the gate?",
		art: "release",
	});
}
