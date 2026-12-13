import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Live prices and status.";

export default function Image() {
	return socialCard({
		eyebrow: "Embeddable badges",
		title: "Live prices",
		accent: "and status.",
		art: "pricing",
	});
}
