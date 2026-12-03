import { ogContentType, ogImage, ogSize } from "@/lib/og";

export const size = ogSize;
export const contentType = ogContentType;
export const alt = "Morph on LLM Gateway — inference built for agents";

export default function Image() {
	return ogImage({
		eyebrow: "Partners / Morph",
		title: "Morph Is Now on LLM Gateway",
		subtitle:
			"Kimi, GLM, DeepSeek, and Amazon Ergo on an inference stack built for coding agents, behind one OpenAI-compatible API.",
	});
}
