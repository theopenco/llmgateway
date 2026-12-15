import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "DevPass: Your tools. One key.";

export default function Image() {
	return socialCard({
		brand: "devpass",
		eyebrow: "Flat-rate AI coding",
		title: "Your tools.",
		accent: "One key.",
	});
}
