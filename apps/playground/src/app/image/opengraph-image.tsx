import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Lounge: One prompt. Many images.";

export default function Image() {
	return socialCard({
		brand: "lounge",
		eyebrow: "Image studio",
		title: "One prompt.",
		accent: "Many images.",
		art: "create",
	});
}
