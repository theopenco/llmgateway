import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Logos & brand assets";

export default function Image() {
	return socialCard({
		eyebrow: "Brand kit",
		title: "Logos &",
		accent: "brand assets",
	});
}
