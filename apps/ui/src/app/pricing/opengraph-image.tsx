import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Provider rates. One bill.";

export default function Image() {
	return socialCard({
		eyebrow: "Pricing",
		title: "Provider rates.",
		accent: "One bill.",
		art: "pricing",
	});
}
