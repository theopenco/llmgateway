import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Lounge: JSON in. UI out.";

export default function Image() {
	return socialCard({
		brand: "lounge",
		eyebrow: "Canvas",
		title: "JSON in.",
		accent: "UI out.",
		art: "create",
	});
}
