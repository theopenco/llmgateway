import {
	socialCard,
	ogContentType,
	ogSize,
} from "@llmgateway/shared/social-card";

import type { SocialCardOptions } from "@llmgateway/shared/social-card";
import type { Blog, Changelog } from "content-collections";

function cover(entry: Blog | Changelog): SocialCardOptions["art"] {
	if ("tags" in entry) {
		return entry.tags.length === 1 && entry.tags[0] !== "llmgateway"
			? entry.tags[0]
			: "release";
	}
	if (entry.categories.includes("Guides")) {
		return "guides";
	}
	if (entry.categories.includes("Integrations")) {
		return "devpass";
	}
	if (entry.categories.includes("Announcements")) {
		return "release";
	}
	return "gateway";
}

export function ogImage(entry: Blog | Changelog) {
	const update = "tags" in entry;
	return socialCard({
		brand: update && entry.tags.length === 1 ? entry.tags[0] : "llmgateway",
		title: entry.title,
		eyebrow: `${update ? "Changelog" : "Blog"} / ${entry.date}`,
		art: cover(entry),
	});
}

export function socialCardImages(path: string, alt: string) {
	return [
		{ url: `${path}/opengraph-image`, ...ogSize, type: ogContentType, alt },
	];
}

export function contentSocialCard({ image }: Blog | Changelog) {
	if (!image?.useAsSocialCard) {
		return {};
	}
	const { src, alt, width, height } = image;
	return { images: [{ url: src, alt, width, height }] };
}
