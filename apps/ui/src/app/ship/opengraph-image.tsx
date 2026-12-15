import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Ship an AI app in 10 minutes.";

export default function Image() {
	return socialCard({
		eyebrow: "Quickstart",
		title: "Ship an AI app",
		accent: "in 10 minutes.",
		art: "guides",
	});
}
