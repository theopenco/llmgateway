import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Chat, images, video & voice.";

export default function Image() {
	return socialCard({
		eyebrow: "Lounge",
		title: "Chat, images,",
		accent: "video & voice.",
		art: "lounge",
	});
}
