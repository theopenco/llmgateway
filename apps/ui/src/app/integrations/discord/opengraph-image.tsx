import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway Discord app";
export default function Image() {
	return socialCard({
		eyebrow: "LLM Gateway",
		title: "Your channel.",
		accent: "Discord app.",
	});
}
