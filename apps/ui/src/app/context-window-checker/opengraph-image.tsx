import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Will your prompt fit?";

export default function Image() {
	return socialCard({
		eyebrow: "Context window checker",
		title: "Will your",
		accent: "prompt fit?",
	});
}
