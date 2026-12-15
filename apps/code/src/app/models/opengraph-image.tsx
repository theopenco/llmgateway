import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "DevPass: Coding models. One key.";

export default function Image() {
	return socialCard({
		brand: "devpass",
		eyebrow: "Model directory",
		title: "Coding models.",
		accent: "One key.",
	});
}
