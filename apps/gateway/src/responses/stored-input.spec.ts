import { describe, expect, test } from "vitest";

import { storedInput } from "./tools/stored-input.js";

describe("storedInput", () => {
	const input = [
		{
			role: "user",
			content: [
				{ type: "input_text", text: "describe this" },
				{ type: "input_image", image_url: "data:image/png;base64,AQID" },
			],
		},
		"plain string item",
	];

	test("keeps the input as is unless a content filter blocked it", () => {
		expect(storedInput(input, null)).toBe(input);
		expect(storedInput(input, "max_output_tokens")).toBe(input);
	});

	test("drops images from tool outputs and earlier generations", () => {
		const items = [
			{
				type: "function_call_output",
				call_id: "c1",
				output: [
					{ type: "input_text", text: "result" },
					{ type: "input_image", image_url: "data:image/png;base64,AQID" },
				],
			},
			{ type: "function_call_output", call_id: "c2", output: "plain" },
			{ type: "image_generation_call", id: "ig1", result: "AQID" },
		];
		expect(storedInput(items, "content_filter")).toEqual([
			{
				type: "function_call_output",
				call_id: "c1",
				output: [
					{ type: "input_text", text: "result" },
					{ type: "input_text", text: "[image removed]" },
				],
			},
			{ type: "function_call_output", call_id: "c2", output: "plain" },
			{ type: "image_generation_call", id: "ig1" },
		]);
	});

	test("drops images from a blocked input and keeps its text", () => {
		expect(storedInput(input, "content_filter")).toEqual([
			{
				role: "user",
				content: [
					{ type: "input_text", text: "describe this" },
					{ type: "input_text", text: "[image removed]" },
				],
			},
			"plain string item",
		]);
	});
});
