import { resourceOgAlt, resourceOgImage } from "@/lib/resource-og";

import { ogContentType, ogSize } from "@llmgateway/shared/social-card";

const path = "/guides/llm-inference-pricing";

export const alt = resourceOgAlt(path);
export const size = ogSize;
export const contentType = ogContentType;

export default function ResourceOgImage() {
	return resourceOgImage(path);
}
