import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Airside: Your models, cleared for takeoff.";

export default function Image() {
	return socialCard({
		brand: "airside",
		eyebrow: "List your LLM API",
		title: "Your models,",
		accent: "cleared for takeoff.",
	});
}
