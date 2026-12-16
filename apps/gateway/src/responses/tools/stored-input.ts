/**
 * Input as stored: a content filter block keeps its text but never its
 * images, which may be what was blocked.
 */
export function storedInput(
	inputItems: unknown[],
	incompleteReason: string | null | undefined,
): unknown[] {
	if (incompleteReason !== "content_filter") {
		return inputItems;
	}
	return inputItems.map((item) => {
		if (
			item === null ||
			typeof item !== "object" ||
			!Array.isArray((item as { content?: unknown }).content)
		) {
			return item;
		}
		const content = (item as { content: unknown[] }).content.map((part) =>
			part !== null &&
			typeof part === "object" &&
			(part as { type?: unknown }).type === "input_image"
				? { type: "input_text", text: "[image removed]" }
				: part,
		);
		return { ...item, content };
	});
}
