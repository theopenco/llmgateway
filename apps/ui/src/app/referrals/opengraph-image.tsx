import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Refer a dev. Earn credits.";

export default function Image() {
	return socialCard({
		eyebrow: "1% of referred spend",
		title: "Refer a dev.",
		accent: "Earn credits.",
		art: "pricing",
	});
}
