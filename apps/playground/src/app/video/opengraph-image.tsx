import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Lounge: Make videos with AI.";

export default function Image() {
	return socialCard({
		brand: "lounge",
		eyebrow: "Video studio",
		title: "Make videos",
		accent: "with AI.",
		art: "create",
	});
}
