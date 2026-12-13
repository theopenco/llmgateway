import { listedProviders, listedModelCount } from "@/lib/providers-catalog";

import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway provider directory";
export default function Image() {
	return socialCard({
		eyebrow: `${listedModelCount} models`,
		title: `${listedProviders.length} providers.`,
		accent: "One API.",
	});
}
