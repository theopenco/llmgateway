import { CHAT_PLAN_PRICES } from "@llmgateway/shared";
import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = `Lounge: Fast models from $${CHAT_PLAN_PRICES.starter}/mo`;

export default function Image() {
	return socialCard({
		brand: "lounge",
		eyebrow: "Lounge memberships",
		title: "Fast models",
		accent: `from $${CHAT_PLAN_PRICES.starter}/mo`,
		art: "pricing",
	});
}
