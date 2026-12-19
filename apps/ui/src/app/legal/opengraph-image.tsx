import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Terms & policies";

export default function Image() {
	return socialCard({
		eyebrow: "Legal center",
		title: "Terms &",
		accent: "policies",
		art: "guides",
	});
}
