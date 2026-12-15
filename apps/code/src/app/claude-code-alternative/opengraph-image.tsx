import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "DevPass: Claude Code alternatives";

export default function Image() {
	return socialCard({
		brand: "devpass",
		eyebrow: "Coding agents",
		title: "Claude Code",
		accent: "alternatives",
	});
}
