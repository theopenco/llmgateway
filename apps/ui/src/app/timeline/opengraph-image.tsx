import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: When did it launch?";

export default function Image() {
	return socialCard({
		eyebrow: "Model release timeline",
		title: "When did it",
		accent: "launch?",
		art: "release",
	});
}
