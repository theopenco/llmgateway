import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "DevPass: Compare AI coding plans";

export default function Image() {
	return socialCard({
		brand: "devpass",
		eyebrow: "DevPass vs alternatives",
		title: "Compare AI",
		accent: "coding plans",
	});
}
