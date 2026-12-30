import { describe, expect, it } from "vitest";

import { prepareSvgOnlyInput, svgCanvas } from "./prepare-svg-only-input.js";

describe("svgCanvas", () => {
	it.each([
		["1536x1024", undefined, { width: 1536, height: 1024 }],
		["1536x1024", "3:2", { width: 1536, height: 1024 }],
		["1536x1024", "1:1", { width: 1536, height: 1536 }],
		["1536x1024", "auto", { width: 1536, height: 1024 }],
		[undefined, "9:16", { width: 576, height: 1024 }],
		["1K", "3:2", { width: 1024, height: 683 }],
		["auto", "auto", undefined],
		[undefined, "0:0", undefined],
		[undefined, undefined, undefined],
	])("maps size %s and ratio %s", (size, ratio, canvas) => {
		expect(svgCanvas(size, ratio)).toEqual(canvas);
	});
});

describe("prepareSvgOnlyInput", () => {
	const png = { type: "input_image", image_url: "data:image/png;base64,iVBO" };

	it("sends an SVG image as source and leaves other images alone", () => {
		const svg = "<svg><title>é</title></svg>";
		const data = Buffer.from(svg).toString("base64");
		expect(
			prepareSvgOnlyInput([
				{
					role: "user",
					content: [
						png,
						{
							type: "input_image",
							image_url: `data:image/svg+xml;base64,${data}`,
						},
					],
				},
			]),
		).toEqual([
			{
				role: "user",
				content: [
					png,
					{ type: "input_text", text: `\`\`\`svg\n${svg}\n\`\`\`` },
				],
			},
		]);
	});

	it("adds the canvas to the last user message only", () => {
		const text = (value: string) => ({ type: "input_text", text: value });
		const input = [
			{ role: "user", content: [text("A cat")] },
			{ role: "assistant", content: [text("Done")] },
			{ role: "user", content: [text("Wider")] },
		];
		const prepared = prepareSvgOnlyInput(input, { image_size: "1536x1024" });

		expect(prepared.slice(0, 2)).toEqual(input.slice(0, 2));
		expect(prepared[2].content).toEqual([
			text("Wider"),
			text('Canvas: viewBox="0 0 1536 1024".'),
		]);
		expect(input[2].content).toHaveLength(1);
	});
});
