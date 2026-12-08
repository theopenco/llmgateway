import { notFound } from "next/navigation";

import { isEuEndpointEnabled } from "@/lib/eu-endpoint";
import { ogContentType, ogImage, ogSize } from "@/lib/og";

export const size = ogSize;
export const contentType = ogContentType;
export const alt = "LLM Gateway: EU-hosted LLMs, one API";

export default function Image() {
	if (!isEuEndpointEnabled()) {
		notFound();
	}
	return ogImage({
		eyebrow: "EU data residency",
		title: "EU-hosted LLMs, one API",
		subtitle:
			"On eu.llmgateway.io, prompts and responses are processed in the EU and models run in EU regions.",
	});
}
