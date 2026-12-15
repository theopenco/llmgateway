import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Lounge: One question. Many voices.";

export default function Image() {
	return socialCard({
		brand: "lounge",
		eyebrow: "Group chat",
		title: "One question.",
		accent: "Many voices.",
	});
}
