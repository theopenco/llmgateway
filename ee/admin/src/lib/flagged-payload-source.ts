type InputType = "text" | "image";

/** Which input the deciding classifier flagged; null on rows that predate it. */
export function describeFlagSource(inputTypes: InputType[] | null): string {
	if (!inputTypes || inputTypes.length === 0) {
		return "Not recorded";
	}
	const text = inputTypes.includes("text");
	const image = inputTypes.includes("image");
	return text && image ? "Text and image" : image ? "Image" : "Text";
}

export function describeImageCount(count: number): string {
	return count === 1 ? "1 image attached" : `${count} images attached`;
}
