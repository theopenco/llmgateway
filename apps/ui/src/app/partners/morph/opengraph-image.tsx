import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Morph on LLM Gateway";

export default function Image() {
	return socialCard({
		eyebrow: "Partner spotlight",
		title: "Morph on",
		accent: "LLM Gateway",
	});
}
