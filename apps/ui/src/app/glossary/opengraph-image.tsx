import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: AI terms, explained.";

export default function Image() {
	return socialCard({
		eyebrow: "Glossary",
		title: "AI terms,",
		accent: "explained.",
		art: "guides",
	});
}
