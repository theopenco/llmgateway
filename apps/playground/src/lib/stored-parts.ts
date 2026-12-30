import { parseImageFile } from "@/lib/image-utils";

export interface StoredImagePart {
	image_url: { url: string };
}

export interface StoredImageFilePart {
	type: "file";
	mediaType: string;
	url: string;
}

export function isStoredImagePart(value: unknown): value is StoredImagePart {
	return (
		typeof value === "object" &&
		value !== null &&
		"image_url" in value &&
		typeof value.image_url === "object" &&
		value.image_url !== null &&
		"url" in value.image_url &&
		typeof value.image_url.url === "string" &&
		value.image_url.url.trim().length > 0
	);
}

export function parseStoredImages(images: string): StoredImageFilePart[] {
	const parsedImages = JSON.parse(images) as unknown;
	if (!Array.isArray(parsedImages)) {
		return [];
	}

	const parts: StoredImageFilePart[] = [];
	for (const image of parsedImages) {
		if (!isStoredImagePart(image)) {
			continue;
		}
		const { dataUrl } = parseImageFile({ url: image.image_url.url });
		if (!URL.canParse(dataUrl)) {
			continue;
		}
		parts.push({
			type: "file",
			mediaType: dataUrl.match(/^data:([^;,]+)/)?.[1] ?? "image/png",
			url: dataUrl,
		});
	}
	return parts;
}
