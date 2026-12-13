import { describe, expect, it } from "vitest";

import { readTencentImageBody } from "./read-tencent-image-body.js";

const imageFrame = {
	object: "image.chat.completion.chunk",
	choices: [{ index: 0, delta: { image: { url: "https://x/main.png" } } }],
	tokenhub_usage: { total_tokens: 15000 },
};

describe("readTencentImageBody", () => {
	it("parses a single JSON body", () => {
		expect(readTencentImageBody(JSON.stringify(imageFrame))).toEqual(
			imageFrame,
		);
	});

	it("picks the image frame from an SSE body", () => {
		const text = [
			`data: ${JSON.stringify({ object: "image.chat.completion.chunk", choices: [{ delta: { content: "thinking" } }] })}`,
			"",
			`data: ${JSON.stringify(imageFrame)}`,
			"",
			"data: [DONE]",
			"",
		].join("\n");

		expect(readTencentImageBody(text)).toEqual(imageFrame);
	});

	it("retains independent usage totals across image, metadata and empty frames", () => {
		const { tokenhub_usage, ...image } = imageFrame;
		const usage = { total_tokens: 12000 };
		const body = [
			{ usage },
			image,
			{ tokenhub_usage },
			{ usage: {} },
			{ tokenhub_usage: null },
			{},
		]
			.map((frame) => "data:" + JSON.stringify(frame) + "\n\n")
			.join("");
		expect(readTencentImageBody(body)).toEqual({
			...image,
			usage,
			tokenhub_usage,
		});
	});

	it("uses the last reported total for each counter, including zero", () => {
		const body = [
			imageFrame,
			{ usage: { total_tokens: 10 } },
			{ tokenhub_usage: { total_tokens: 0 } },
			{},
		]
			.map((frame) => "data:" + JSON.stringify(frame) + "\r\r")
			.join("");
		expect(readTencentImageBody(body)).toMatchObject({
			usage: { total_tokens: 10 },
			tokenhub_usage: { total_tokens: 0 },
		});
	});

	it("rejects a body with no frames", () => {
		expect(() => readTencentImageBody("event: ping\n")).toThrow(SyntaxError);
	});
});
