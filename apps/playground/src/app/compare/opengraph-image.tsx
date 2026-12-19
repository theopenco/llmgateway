import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Lounge: Compare AI studios";

export default function Image() {
	return socialCard({
		brand: "lounge",
		eyebrow: "Lounge vs alternatives",
		title: "Compare",
		accent: "AI studios",
	});
}
