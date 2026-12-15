import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Lounge: Decisions with probabilities";

export default function Image() {
	return socialCard({
		brand: "lounge",
		eyebrow: "Decision studio",
		title: "Decisions with",
		accent: "probabilities",
	});
}
