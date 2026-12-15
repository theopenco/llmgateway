import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Your stack. One API.";

export default function Image() {
	return socialCard({
		eyebrow: "Integrations",
		title: "Your stack.",
		accent: "One API.",
	});
}
