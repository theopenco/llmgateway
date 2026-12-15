import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "DevPass: Privacy policy";

export default function Image() {
	return socialCard({
		brand: "devpass",
		eyebrow: "DevPass · Legal",
		title: "Privacy",
		accent: "policy",
		art: "guides",
	});
}
