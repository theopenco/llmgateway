import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogContentType as contentType,
	ogSize as size,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway provider directory";
export default function Image() {
	return socialCard({
		eyebrow: "Compare models & pricing",
		title: "Many providers.",
		accent: "One API.",
	});
}
