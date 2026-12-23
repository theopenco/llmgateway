import { describe, expect, test } from "vitest";

import {
	canceledStreamOutputTokens,
	measureStreamedOutput,
	nextStreamedOutputCount,
} from "./canceled-stream-output-tokens.js";

const output = (characters: number, imageTokens = 0) => ({
	characters,
	imageTokens,
});
const base = {
	lastCount: null,
	delivered: output(0),
	maxOutput: Infinity,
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
		["delivered output", { delivered: output(400, 300) }, 400],
		[
			"an opening count, nothing delivered",
			{ lastCount: { tokens: 1, delivered: output(0) } },
			1,
		],
		[
			"an opening count before the output",
			{
				lastCount: { tokens: 1, delivered: output(0) },
				delivered: output(400),
			},
			100,
		],
		[
			"a count of all output",
			{
				lastCount: { tokens: 10, delivered: output(400) },
				delivered: output(400),
			},
			10,
		],
		[
			"a count and what came after it",
			{
				lastCount: { tokens: 10, delivered: output(400) },
				delivered: output(800, 300),
			},
			410,
		],
		[
			"a count of an image and text after it",
			{
				lastCount: { tokens: 250, delivered: output(0, 300) },
				delivered: output(400, 300),
			},
			350,
		],
		[
			"an estimate above the limit",
			{
				lastCount: { tokens: 10, delivered: output(400) },
				delivered: output(800),
				maxOutput: 64,
			},
			64,
		],
		[
			"a count above the limit",
			{
				lastCount: { tokens: 90, delivered: output(400) },
				delivered: output(800),
				maxOutput: 64,
			},
			90,
		],
	])("%s", (_name, stream, expected) => {
		expect(canceledStreamOutputTokens({ ...base, ...stream })).toBe(expected);
	});
});

test("a zero next to delivered output keeps the previous count", () => {
	const previous = { tokens: 10, delivered: output(400) };
	expect(nextStreamedOutputCount(previous, 0, output(800))).toBe(previous);
	expect(nextStreamedOutputCount(null, 0, output(800))).toBeNull();
	expect(nextStreamedOutputCount(null, 0, output(0))).toEqual({
		tokens: 0,
		delivered: output(0),
	});
	expect(nextStreamedOutputCount(previous, 20, output(800))).toEqual({
		tokens: 20,
		delivered: output(800),
	});
});

test("measures text, reasoning, tool calls and images", () => {
	expect(
		measureStreamedOutput({
			text: "ab",
			reasoning: "c",
			toolCalls: [null, { function: { name: "de", arguments: "fgh" } }],
			imageByteSize: 1500,
		}),
	).toEqual(output(8, 260));
});
