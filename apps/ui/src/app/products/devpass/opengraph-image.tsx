import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: AI coding. Flat rate.";

export default function Image() {
	return socialCard({
		eyebrow: "DevPass",
		title: "AI coding.",
		accent: "Flat rate.",
		art: "devpass",
	});
}
