import { airsideOgImage, ogSize, ogContentType } from "@/lib/og";

export const size = ogSize;
export const contentType = ogContentType;
export const alt = "Airside: Your models, cleared for takeoff.";

export default function Image() {
	return airsideOgImage({
		eyebrow: "List your LLM API",
		title: "Your models,",
		accent: "cleared for takeoff.",
	});
}
