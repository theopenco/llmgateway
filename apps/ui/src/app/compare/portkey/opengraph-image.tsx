import { PortkeyOgIcon } from "@/app/compare/og-icons";

import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway vs Portkey";
export default function Image() {
	return socialCard({
		eyebrow: "Comparison",
		title: "LLM Gateway vs",
		accent: "Portkey",
		art: "chip",
		mark: <PortkeyOgIcon size={116} />,
	});
}
