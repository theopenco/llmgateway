import { describe, expect, it } from "vitest";

import { extractSvgImages } from "./extract-svg-images.js";

const svg = '<svg viewBox="0 0 24 24"><svg x="2"><path d="M0 0"/></svg></svg>';

function documents(text: string | null) {
	return extractSvgImages(text).map((image) => {
		const [header, data] = image.image_url.url.split(",");
		expect(header).toBe("data:image/svg+xml;base64");
		return Buffer.from(data, "base64").toString("utf8");
	});
}

describe("extractSvgImages", () => {
	it("returns the fenced document after the commentary", () => {
		expect(
			documents(`I'll draw an <svg> icon.\n\n\`\`\`svg\n${svg}\n\`\`\``),
		).toEqual([svg]);
	});

	it("returns every fenced document and skips other blocks", () => {
		const fence = (body: string) => `\`\`\`svg\n${body}\n\`\`\`\n`;
		expect(
			documents(fence(svg) + fence("npm i") + fence("<svg></svg>")),
		).toEqual([svg, "<svg></svg>"]);
	});

	it("returns a bare document", () => {
		expect(documents(svg)).toEqual([svg]);
	});

	it("keeps backticks inside the drawing", () => {
		const code = "<svg><text>```</text></svg>";
		expect(documents(`\`\`\`svg\n${code}\n\`\`\``)).toEqual([code]);
	});

	it("returns nothing for a cut-off drawing, plain text or no text", () => {
		expect(documents("```svg\n<svg><svg></svg>")).toEqual([]);
		expect(documents('```svg\n<svg viewBox="0 0 24 24"><path')).toEqual([]);
		expect(documents("Hello")).toEqual([]);
		expect(documents(null)).toEqual([]);
	});
});
