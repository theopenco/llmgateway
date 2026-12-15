import { Logo } from "@llmgateway/shared/logo";
import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogContentType as contentType,
	ogSize as size,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Find your next model.";

export default function Image() {
	return socialCard({
		eyebrow: "Model directory",
		title: "Find your",
		accent: "next model.",
		art: "chip",
		mark: <Logo style={{ width: 110, height: 117 }} />,
	});
}
