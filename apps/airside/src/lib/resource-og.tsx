import { RESOURCE_PAGES } from "@/lib/resources";

import { socialCard } from "@llmgateway/shared/social-card";

export function resourceOgImage(path: string) {
	return socialCard({
		brand: "airside",
		eyebrow: path.startsWith("/tools/")
			? "Free provider tool"
			: "Provider guide",
		title: resourceOgAlt(path),
	});
}
export function resourceOgAlt(path: string) {
	return (
		RESOURCE_PAGES.find((entry) => entry.href === path)?.title ?? "Airside"
	);
}
