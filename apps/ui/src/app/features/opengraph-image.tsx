import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Beyond one API.";

export default function Image() {
	return socialCard({
		eyebrow: "Gateway features",
		title: "Beyond",
		accent: "one API.",
	});
}
