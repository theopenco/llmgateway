import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Inside the gateway.";

export default function Image() {
	return socialCard({
		eyebrow: "Engineering blog",
		title: "Inside the",
		accent: "gateway.",
		art: "guides",
	});
}
