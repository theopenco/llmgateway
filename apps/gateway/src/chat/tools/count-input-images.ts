/**
 * Counts images in messages for cost calculation.
 * Used primarily for Gemini image model pricing (gemini-3-pro-image, gemini-3.1-flash-image).
 * Counts explicit image_url content parts.
 */
export function countInputImages(messages: { content?: unknown }[]): number {
	let inputImageCount = 0;

	for (const message of messages) {
		if (Array.isArray(message.content)) {
			for (const part of message.content) {
				if (
					typeof part === "object" &&
					part !== null &&
					"type" in part &&
					part.type === "image_url" &&
					hasImageUrl(part)
				) {
					inputImageCount++;
				}
			}
		}
	}

	return inputImageCount;
}

// Request shaping drops parts without a URL, so they are never billed.
function hasImageUrl(part: object): boolean {
	const imageUrl = "image_url" in part ? part.image_url : undefined;
	if (typeof imageUrl === "string") {
		return imageUrl.length > 0;
	}
	return (
		typeof imageUrl === "object" &&
		imageUrl !== null &&
		"url" in imageUrl &&
		typeof imageUrl.url === "string" &&
		imageUrl.url.length > 0
	);
}
