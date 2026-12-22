import { parseDataUrl } from "./parse-data-url.js";

const PIXEL_SIZE = /^(\d+)[x*](\d+)$/i;
const ASPECT_RATIO = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/;
const CANVAS_LONG_SIDE = 1024;

interface InputPart {
	type?: string;
	text?: string;
	image_url?: unknown;
}

interface InputItem {
	role?: string;
	content?: unknown;
}

/** Canvas in user units for an image size or, without one, an aspect ratio. */
export function svgCanvas(
	size: string | undefined,
	aspectRatio: string | undefined,
): { width: number; height: number } | undefined {
	const pixels = size?.match(PIXEL_SIZE);
	if (pixels) {
		return { width: Number(pixels[1]), height: Number(pixels[2]) };
	}
	const ratio = aspectRatio?.match(ASPECT_RATIO);
	const [w, h] = ratio ? [Number(ratio[1]), Number(ratio[2])] : [0, 0];
	if (w <= 0 || h <= 0) {
		return undefined;
	}
	const scale = CANVAS_LONG_SIDE / Math.max(w, h);
	return { width: Math.round(w * scale), height: Math.round(h * scale) };
}

/**
 * Shapes Responses API input for a model that reads and writes SVG as text:
 * SVG images become their source, since the model rejects them as images, and
 * the requested size joins the last user message as a canvas.
 */
export function prepareSvgOnlyInput<T extends InputItem>(
	input: T[],
	imageConfig?: { image_size?: string; aspect_ratio?: string },
): T[] {
	const items = input.map((item) =>
		Array.isArray(item.content)
			? { ...item, content: item.content.map(inlineSvgSource) }
			: item,
	);
	const canvas = svgCanvas(imageConfig?.image_size, imageConfig?.aspect_ratio);
	const lastUser = items.filter((item) => item.role === "user").at(-1);
	if (canvas && Array.isArray(lastUser?.content)) {
		lastUser.content.push({
			type: "input_text",
			text: `Canvas: viewBox="0 0 ${canvas.width} ${canvas.height}".`,
		});
	}
	return items;
}

function inlineSvgSource(part: InputPart): InputPart {
	if (part?.type !== "input_image" || typeof part.image_url !== "string") {
		return part;
	}
	const image = parseDataUrl(part.image_url);
	if (!image?.isBase64 || image.mediaType.toLowerCase() !== "image/svg+xml") {
		return part;
	}
	const source = Buffer.from(image.data, "base64").toString("utf8");
	return { type: "input_text", text: `\`\`\`svg\n${source}\n\`\`\`` };
}
