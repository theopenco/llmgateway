import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Track every AI request.";

export default function Image() {
	return socialCard({
		eyebrow: "Observability",
		title: "Track every",
		accent: "AI request.",
	});
}
