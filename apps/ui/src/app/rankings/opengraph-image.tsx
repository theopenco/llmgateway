import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Which models lead in usage?";

export default function Image() {
	return socialCard({
		eyebrow: "LLM rankings",
		title: "Which models",
		accent: "lead in usage?",
		art: "release",
	});
}
