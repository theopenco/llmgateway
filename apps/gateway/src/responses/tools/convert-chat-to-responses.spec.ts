import { setFlagsFromString } from "node:v8";

import { afterEach, describe, expect, it } from "vitest";

import { convertChatResponseToResponses } from "./convert-chat-to-responses.js";

describe("convertChatResponseToResponses large images", () => {
	afterEach(() => {
		setFlagsFromString("--regexp-optimization");
	});

	it("converts a multi-MB base64 image without overflowing the stack", () => {
		// V8 stops optimizing newly compiled regexps once a long-running process
		// has generated a lot of regexp code; this flag forces that state so a
		// regex scanning the payload would throw RangeError here.
		setFlagsFromString("--no-regexp-optimization");
		const data = "A".repeat(16 * 1024 * 1024);

		const result = convertChatResponseToResponses(
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							images: [
								{
									type: "image_url",
									image_url: { url: `data:image/png;base64,${data}` },
								},
							],
						},
						finish_reason: "stop",
					},
				],
			},
			"test-model",
		);

		const image = result.output.find(
			(item) => item.type === "image_generation_call",
		);
		expect(image).toMatchObject({ status: "completed" });
		expect(image && "result" in image ? image.result : "").toHaveLength(
			data.length,
		);
	});

	it("skips non-image and non-base64 data URLs", () => {
		const result = convertChatResponseToResponses(
			{
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							images: [
								{ image_url: { url: "data:text/plain;base64,QUJD" } },
								{ image_url: { url: "data:image/png,raw" } },
								{ image_url: { url: "data:image/png;base64," } },
								{ image_url: { url: "https://example.com/a.png" } },
							],
						},
						finish_reason: "stop",
					},
				],
			},
			"test-model",
		);

		expect(
			result.output.filter((item) => item.type === "image_generation_call"),
		).toHaveLength(0);
	});
});
