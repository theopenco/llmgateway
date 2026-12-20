import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Compare AI gateways";

export default function Image() {
	return socialCard({
		eyebrow: "Alternatives",
		title: "Compare",
		accent: "AI gateways",
	});
}
