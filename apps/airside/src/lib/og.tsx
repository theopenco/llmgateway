import { socialCard } from "@llmgateway/shared/social-card";

import type { SocialCardOptions } from "@llmgateway/shared/social-card";

export { ogSize, ogContentType } from "@llmgateway/shared/social-card";

export function airsideOgImage(
	options: Pick<SocialCardOptions, "eyebrow" | "title" | "accent" | "art">,
) {
	return socialCard({ ...options, brand: "airside" });
}
