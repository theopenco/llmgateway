import { GitHubCopilotOgIcon } from "@/app/compare/og-icons";

import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway vs GitHub Copilot";
export default function Image() {
	return socialCard({
		eyebrow: "Comparison",
		title: "LLM Gateway vs",
		accent: "GitHub Copilot",
		art: "chip",
		mark: <GitHubCopilotOgIcon size={116} />,
	});
}
