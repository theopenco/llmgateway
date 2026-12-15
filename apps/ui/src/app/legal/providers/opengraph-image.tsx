import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Provider policies";

export default function Image() {
	return socialCard({
		eyebrow: "Legal center",
		title: "Provider",
		accent: "policies",
		art: "guides",
	});
}
