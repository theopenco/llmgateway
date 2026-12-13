import { airsideOgImage, ogSize, ogContentType } from "@/lib/og";

export const size = ogSize;
export const contentType = ogContentType;
export const alt = "Airside: Guides & tools for providers";

export default function Image() {
	return airsideOgImage({
		eyebrow: "Provider resources",
		title: "Guides & tools",
		accent: "for providers",
	});
}
