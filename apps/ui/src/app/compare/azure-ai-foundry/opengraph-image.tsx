import { AzureOgIcon } from "@/app/compare/og-icons";

import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway vs Microsoft Foundry";
export default function Image() {
	return socialCard({
		eyebrow: "Comparison",
		title: "LLM Gateway vs",
		accent: "Microsoft Foundry",
		art: "chip",
		mark: <AzureOgIcon size={116} />,
	});
}
