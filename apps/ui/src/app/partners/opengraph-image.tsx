import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Meet our partners";

export default function Image() {
	return socialCard({
		eyebrow: "Infrastructure",
		title: "Meet our",
		accent: "partners",
	});
}
