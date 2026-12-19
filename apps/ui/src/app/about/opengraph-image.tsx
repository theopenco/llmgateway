import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Who builds LLM Gateway?";

export default function Image() {
	return socialCard({
		eyebrow: "About us",
		title: "Who builds",
		accent: "LLM Gateway?",
	});
}
