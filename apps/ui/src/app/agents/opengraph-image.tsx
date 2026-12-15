import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Ready-made AI agents";

export default function Image() {
	return socialCard({
		eyebrow: "Agent library",
		title: "Ready-made",
		accent: "AI agents",
	});
}
