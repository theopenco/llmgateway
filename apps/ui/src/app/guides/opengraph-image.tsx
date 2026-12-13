import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Connect your tools.";

export default function Image() {
	return socialCard({
		eyebrow: "Setup guides",
		title: "Connect",
		accent: "your tools.",
		art: "guides",
	});
}
