import { describe, expect, test } from "vitest";

import { canceledStreamOutputTokens } from "./canceled-stream-output-tokens.js";

const none = {
	reported: null,
	reportedFinal: false,
	text: "",
	reasoning: "",
	toolCalls: null,
	imageTokens: 0,
	maxOutput: undefined,
};

describe("canceledStreamOutputTokens", () => {
	test.each<
		[
			string,
			Partial<Parameters<typeof canceledStreamOutputTokens>[0]>,
			number | null,
		]
	>([
		["nothing reported or delivered", {}, null],
		["an opening count, nothing delivered", { reported: 1 }, 1],
		["delivered text", { reported: 1, text: "x".repeat(400) }, 100],
		[
			"delivered text and reasoning",
			{ text: "x".repeat(400), reasoning: "x".repeat(200) },
			150,
		],
		[
			"an interim count above the estimate",
			{ reported: 120, text: "x".repeat(400) },
			120,
		],
		[
			"a final count below the estimate",
			{ reported: 90, reportedFinal: true, text: "x".repeat(400) },
			90,
		],
		["images", { text: "x".repeat(400), imageTokens: 300 }, 400],
		[
			"an estimate above the model's limit",
			{ text: "x".repeat(400), maxOutput: 64 },
			64,
		],
	])("%s", (_name, stream, expected) => {
		expect(canceledStreamOutputTokens({ ...none, ...stream })).toBe(expected);
	});
});
