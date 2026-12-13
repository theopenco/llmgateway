import { airsideOgImage, ogSize, ogContentType } from "@/lib/og";

export const size = ogSize;
export const contentType = ogContentType;
export const alt = "Airside: Terms of use";

export default function Image() {
	return airsideOgImage({
		eyebrow: "Airside · Legal",
		title: "Terms",
		accent: "of use",
		art: "guides",
	});
}
