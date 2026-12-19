import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Switch to LLM Gateway";

export default function Image() {
	return socialCard({
		eyebrow: "Migration guides",
		title: "Switch to",
		accent: "LLM Gateway",
		art: "guides",
	});
}
