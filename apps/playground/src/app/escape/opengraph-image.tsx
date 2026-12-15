import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Lounge: Can your AI break out?";

export default function Image() {
	return socialCard({
		brand: "lounge",
		eyebrow: "Sandbox Escape",
		title: "Can your AI",
		accent: "break out?",
		art: "release",
	});
}
