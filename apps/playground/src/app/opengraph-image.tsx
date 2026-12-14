import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Lounge: Many models. One chat.";

export default function Image() {
	return socialCard({
		brand: "lounge",
		eyebrow: "Image, video & voice studios",
		title: "Many models.",
		accent: "One chat.",
	});
}
