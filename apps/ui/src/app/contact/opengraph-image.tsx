import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Talk to our team.";

export default function Image() {
	return socialCard({
		eyebrow: "Contact",
		title: "Talk to",
		accent: "our team.",
		art: "lounge",
	});
}
