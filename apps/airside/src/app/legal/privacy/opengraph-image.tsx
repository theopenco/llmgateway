import { airsideOgImage, ogSize, ogContentType } from "@/lib/og";

export const size = ogSize;
export const contentType = ogContentType;
export const alt = "Airside: Privacy notice";

export default function Image() {
	return airsideOgImage({
		eyebrow: "Airside · Legal",
		title: "Privacy",
		accent: "notice",
		art: "guides",
	});
}
