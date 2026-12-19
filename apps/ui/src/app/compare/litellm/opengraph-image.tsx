import { LiteLLMOgIcon } from "@/app/compare/og-icons";

import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway vs LiteLLM";
export default function Image() {
	return socialCard({
		eyebrow: "Comparison",
		title: "LLM Gateway vs",
		accent: "LiteLLM",
		art: "chip",
		mark: <LiteLLMOgIcon size={86} />,
	});
}
