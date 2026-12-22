import type { ImageObject } from "./types.js";

const SVG_TAG = /<svg(?=[\s/>])[^<>]*>|<\/svg\s*>/gi;

/**
 * The complete SVG documents in a text answer, as image data URLs: those in
 * fenced blocks, else those in the text itself. A drawing cut off by the token
 * limit yields nothing.
 */
export function extractSvgImages(
	text: string | null | undefined,
): ImageObject[] {
	if (!text?.includes("</svg")) {
		return [];
	}
	const fenced = fencedBlocks(text).flatMap(svgDocuments);
	const documents = fenced.length > 0 ? fenced : svgDocuments(text);
	return documents.map((svg): ImageObject => ({
		type: "image_url",
		image_url: {
			url: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
		},
	}));
}

/** Contents of Markdown fences. Only a line of its own opens or closes one. */
function fencedBlocks(text: string): string[] {
	const blocks: string[] = [];
	let open: string[] | undefined;
	for (const line of text.split("\n")) {
		if (open === undefined) {
			if (/^\s*```[^`]*$/.test(line)) {
				open = [];
			}
		} else if (line.trim() === "```") {
			blocks.push(open.join("\n"));
			open = undefined;
		} else {
			open.push(line);
		}
	}
	return open ? [...blocks, open.join("\n")] : blocks;
}

/** Outermost <svg> elements that are closed; nested ones belong to them. */
function svgDocuments(text: string): string[] {
	const documents: string[] = [];
	let depth = 0;
	let start = 0;
	for (const { 0: tag, index } of text.matchAll(SVG_TAG)) {
		if (tag.startsWith("</")) {
			if (depth === 0) {
				continue;
			}
			depth--;
			if (depth === 0) {
				documents.push(text.slice(start, index + tag.length));
			}
		} else if (!tag.endsWith("/>")) {
			if (depth === 0) {
				start = index;
			}
			depth++;
		}
	}
	return documents;
}
