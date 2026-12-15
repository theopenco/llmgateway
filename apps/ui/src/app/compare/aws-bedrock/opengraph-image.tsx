import { AwsBedrockOgIcon } from "@/app/compare/og-icons";

import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway vs AWS Bedrock";
export default function Image() {
	return socialCard({
		eyebrow: "Comparison",
		title: "LLM Gateway vs",
		accent: "AWS Bedrock",
		art: "chip",
		mark: <AwsBedrockOgIcon size={116} />,
	});
}
