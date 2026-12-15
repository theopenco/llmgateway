import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Models, side by side.";

export default function Image() {
	return socialCard({
		eyebrow: "Compare models",
		title: "Models,",
		accent: "side by side.",
	});
}
