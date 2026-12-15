import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "DevPass: AI models built for code";

export default function Image() {
	return socialCard({
		brand: "devpass",
		eyebrow: "Coding models",
		title: "AI models",
		accent: "built for code",
	});
}
