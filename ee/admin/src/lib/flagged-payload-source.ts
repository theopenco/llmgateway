type InputType = "text" | "image";

export type FlagSourceFilter =
	"text_only" | "image_attached" | "image" | "not_recorded";

export const FLAG_SOURCE_OPTIONS: {
	value: FlagSourceFilter | "all";
	label: string;
}[] = [
	{ value: "all", label: "Any source" },
	{ value: "text_only", label: "Text only" },
	{ value: "image_attached", label: "Text flagged, image attached" },
	{ value: "image", label: "Image" },
	{ value: "not_recorded", label: "Not recorded" },
];

export function parseFlagSource(
	value: string | undefined,
): FlagSourceFilter | undefined {
	return FLAG_SOURCE_OPTIONS.some(
		(option) => option.value === value && value !== "all",
	)
		? (value as FlagSourceFilter)
		: undefined;
}

/**
 * Which input the deciding classifier flagged; null on rows that predate it.
 * A text match with an image attached is not "text only": the classifier did
 * not flag the image, which says nothing about other checks on it.
 */
export function describeFlagSource(
	inputTypes: InputType[] | null,
	imageCount = 0,
): string {
	if (!inputTypes || inputTypes.length === 0) {
		return "Not recorded";
	}
	const text = inputTypes.includes("text");
	const image = inputTypes.includes("image");
	if (text && image) {
		return "Text and image";
	}
	if (image) {
		return "Image";
	}
	return imageCount > 0 ? "Text flagged, image attached" : "Text only";
}

export function describeImageCount(count: number): string {
	return count === 1 ? "1 image attached" : `${count} images attached`;
}
