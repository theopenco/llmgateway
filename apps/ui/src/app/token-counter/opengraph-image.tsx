import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Count your tokens.";

export default function Image() {
	return socialCard({
		eyebrow: "Token counter",
		title: "Count your",
		accent: "tokens.",
		art: "pricing",
	});
}
