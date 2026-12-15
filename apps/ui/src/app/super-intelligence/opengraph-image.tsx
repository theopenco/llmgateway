import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: From AI to SI";

export default function Image() {
	return socialCard({
		eyebrow: "Super intelligence",
		title: "From AI",
		accent: "to SI",
		art: "guides",
	});
}
