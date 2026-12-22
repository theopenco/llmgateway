import type { ImageObject } from "./types.js";

const FENCED_BLOCK = /```[^\n`]*\n([\s\S]*?)```/g;

/**
 * The complete SVG documents in a text answer, as image data URLs: every fenced
 * block that is one, else a bare document in the text. A drawing cut off by the
 * token limit yields nothing.
 */
export function extractSvgImages(
	text: string | null | undefined,
): ImageObject[] {
	if (!text?.includes("</svg>")) {
		return [];
	}
	const fenced = Array.from(text.matchAll(FENCED_BLOCK), (match) => match[1]);
	const documents = (fenced.length > 0 ? fenced : [text]).flatMap((block) => {
		const start = block.search(/<svg[\s>]/);
		const end = block.lastIndexOf("</svg>");
		return start !== -1 && end > start
			? [block.slice(start, end + "</svg>".length)]
			: [];
	});
	return documents.map((svg): ImageObject => ({
		type: "image_url",
		image_url: {
			url: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
		},
	}));
}
