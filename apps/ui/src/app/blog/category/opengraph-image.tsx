import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "LLM Gateway: Explore the blog";

export default function Image() {
	return socialCard({
		eyebrow: "All categories",
		title: "Explore",
		accent: "the blog",
		art: "guides",
	});
}
