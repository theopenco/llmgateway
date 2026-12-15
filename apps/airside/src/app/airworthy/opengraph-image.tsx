import { airsideOgImage, ogSize, ogContentType } from "@/lib/og";

export const size = ogSize;
export const contentType = ogContentType;
export const alt = "Airside: Verified inference.";

export default function Image() {
	return airsideOgImage({
		eyebrow: "Airworthy · AW-1",
		title: "Verified",
		accent: "inference.",
	});
}
