import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Lounge: Meet the top members";

export default function Image() {
	return socialCard({
		brand: "lounge",
		eyebrow: "Leaderboard",
		title: "Meet the top",
		accent: "members",
	});
}
