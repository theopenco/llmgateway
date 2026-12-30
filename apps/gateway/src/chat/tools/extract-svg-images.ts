import type { ImageObject } from "./types.js";

const SVG_TOKEN = /<svg(?=[\s/>])[^<>]*>|<\/svg\s*>|<!--|<!\[CDATA\[/gi;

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
	let fence = "";
	let lines: string[] = [];
	for (const line of text.split("\n")) {
		if (!fence) {
			fence = line.match(/^\s*(`{3,})[^`]*$/)?.[1] ?? "";
			lines = [];
		} else if (/^`+$/.test(line.trim()) && line.trim().length >= fence.length) {
			blocks.push(lines.join("\n"));
			fence = "";
		} else {
			lines.push(line);
		}
	}
	return fence ? [...blocks, lines.join("\n")] : blocks;
}

/** Outermost <svg> elements that are closed; nested ones belong to them. */
function svgDocuments(text: string): string[] {
	const documents: string[] = [];
	const token = new RegExp(SVG_TOKEN);
	let depth = 0;
	let start = 0;
	for (let match = token.exec(text); match; match = token.exec(text)) {
		const [tag] = match;
		if (tag.startsWith("<!")) {
			const terminator = tag === "<!--" ? "-->" : "]]>";
			const end = text.indexOf(terminator, token.lastIndex);
			if (end === -1) {
				break;
			}
			token.lastIndex = end + terminator.length;
		} else if (tag.startsWith("</")) {
			if (depth === 1) {
				documents.push(text.slice(start, token.lastIndex));
			}
			depth = Math.max(0, depth - 1);
		} else if (!tag.endsWith("/>")) {
			if (depth === 0) {
				start = match.index;
			}
			depth++;
		}
	}
	return documents;
}
