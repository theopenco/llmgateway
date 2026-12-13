import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Airside: Terms of use";

export default function Image() {
	return socialCard({
		brand: "airside",
		eyebrow: "Airside · Legal",
		title: "Terms",
		accent: "of use",
		art: "guides",
	});
}
