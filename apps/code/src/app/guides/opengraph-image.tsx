import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "DevPass: Connect your coding agent";

export default function Image() {
	return socialCard({
		brand: "devpass",
		eyebrow: "Setup guides",
		title: "Connect your",
		accent: "coding agent",
		art: "guides",
	});
}
