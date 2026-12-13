import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Airside: Verified inference.";

export default function Image() {
	return socialCard({
		brand: "airside",
		eyebrow: "Airworthy · AW-1",
		title: "Verified",
		accent: "inference.",
	});
}
