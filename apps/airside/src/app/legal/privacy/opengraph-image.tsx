import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Airside: Privacy notice";

export default function Image() {
	return socialCard({
		brand: "airside",
		eyebrow: "Airside · Legal",
		title: "Privacy",
		accent: "notice",
		art: "guides",
	});
}
