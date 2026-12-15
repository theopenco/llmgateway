import { DEV_PLAN_PRICES } from "@llmgateway/shared";
import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = `DevPass: AI coding from $${DEV_PLAN_PRICES.lite}/mo`;

export default function Image() {
	return socialCard({
		brand: "devpass",
		eyebrow: "Monthly plans",
		title: "AI coding",
		accent: `from $${DEV_PLAN_PRICES.lite}/mo`,
		art: "pricing",
	});
}
