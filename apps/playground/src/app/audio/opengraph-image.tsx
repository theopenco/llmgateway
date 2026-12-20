import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Lounge: From text to speech.";

export default function Image() {
	return socialCard({
		brand: "lounge",
		eyebrow: "Audio studio",
		title: "From text",
		accent: "to speech.",
	});
}
