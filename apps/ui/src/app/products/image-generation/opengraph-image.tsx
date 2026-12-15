import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Image models. One API.";

export default function Image() {
	return socialCard({
		eyebrow: "Image generation",
		title: "Image models.",
		accent: "One API.",
		art: "create",
	});
}
