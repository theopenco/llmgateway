import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "DevPass: Who’s coding the most?";

export default function Image() {
	return socialCard({
		brand: "devpass",
		eyebrow: "Leaderboard",
		title: "Who’s coding",
		accent: "the most?",
	});
}
