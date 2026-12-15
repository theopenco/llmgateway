import { socialCard } from "@llmgateway/shared/social-card";

export {
	ogSize as size,
	ogContentType as contentType,
} from "@llmgateway/shared/social-card";
export const alt = "Lounge: Talk to AI in real time.";

export default function Image() {
	return socialCard({
		brand: "lounge",
		eyebrow: "Live voice",
		title: "Talk to AI",
		accent: "in real time.",
	});
}
