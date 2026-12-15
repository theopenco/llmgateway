import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Host your own gateway.";

export default function Image() {
	return socialCard({
		eyebrow: "Open source · AGPLv3",
		title: "Host your",
		accent: "own gateway.",
	});
}
