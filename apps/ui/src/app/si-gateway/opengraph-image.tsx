import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: One API for SI models";

export default function Image() {
	return socialCard({
		eyebrow: "SI Gateway",
		title: "One API for",
		accent: "SI models",
	});
}
