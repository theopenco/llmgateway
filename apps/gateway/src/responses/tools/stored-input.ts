const REMOVED = { type: "input_text", text: "[image removed]" };

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Replace `input_image` parts of a content or tool-output array. */
function withoutImageParts(value: unknown): unknown {
	if (!Array.isArray(value)) {
		return value;
	}
	return value.map((part) =>
		isRecord(part) && part.type === "input_image" ? REMOVED : part,
	);
}

/**
 * Input as stored: a content filter block keeps its text but never its
 * images, which may be what was blocked. Covers message content, tool call
 * outputs and earlier generated images.
 */
export function storedInput(
	inputItems: unknown[],
	incompleteReason: string | null | undefined,
): unknown[] {
	if (incompleteReason !== "content_filter") {
		return inputItems;
	}
	return inputItems.map((item) => {
		if (!isRecord(item)) {
			return item;
		}
		if (item.type === "image_generation_call") {
			const { result: _result, ...rest } = item;
			return rest;
		}
		return {
			...item,
			...("content" in item
				? { content: withoutImageParts(item.content) }
				: {}),
			...("output" in item ? { output: withoutImageParts(item.output) } : {}),
		};
	});
}
