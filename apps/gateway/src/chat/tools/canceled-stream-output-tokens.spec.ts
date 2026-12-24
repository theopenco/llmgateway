import { describe, expect, test } from "vitest";

import {
	canceledStreamOutputTokens,
	measureStreamedOutput,
	nextStreamedOutputCount,
	outputCoveredByReport,
} from "./canceled-stream-output-tokens.js";

const output = (text: number, imageTokens = 0, reasoning = 0) => ({
	text,
	reasoning,
	imageTokens,
});
const counted = (tokens: number, covered = output(0)) => ({
	tokens,
	reasoningTokens: 0,
	covered,
	isOpening: false,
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
		["delivered output", { delivered: output(200, 300, 200) }, 400],
		[
			"an opening value, nothing delivered",
			{ lastCount: { ...counted(1), isOpening: true } },
			1,
		],
		[
			"an opening value before the output",
			{
				lastCount: { ...counted(1), isOpening: true },
				delivered: output(400),
			},
			100,
		],
		[
			"a count before the output",
			{ lastCount: counted(50), delivered: output(400) },
			150,
		],
		[
			"a count of all output",
			{ lastCount: counted(10, output(400)), delivered: output(400) },
			10,
		],
		[
			"a count and what came after it",
			{ lastCount: counted(10, output(400)), delivered: output(800, 300) },
			410,
		],
		[
			"a count of an image and text after it",
			{
				lastCount: counted(250, output(0, 300)),
				delivered: output(400, 300),
			},
			350,
		],
		[
			"an estimate above the limit",
			{
				lastCount: counted(10, output(400)),
				delivered: output(800),
				maxOutput: 64,
			},
			64,
		],
		[
			"a count above the limit",
			{
				lastCount: counted(90, output(400)),
				delivered: output(800),
				maxOutput: 64,
			},
			90,
		],
	])("%s", (_name, stream, expected) => {
		expect(canceledStreamOutputTokens({ ...base, ...stream })).toBe(expected);
	});
});

describe("nextStreamedOutputCount", () => {
	const event = (tokens: number, reasoningTokens: number | null = null) => ({
		tokens,
		reasoningTokens,
		isOpening: false,
	});
	const previous = counted(10, output(400));

	test("a zero keeps the previous count", () => {
		expect(nextStreamedOutputCount(previous, event(0), output(800))).toBe(
			previous,
		);
		expect(
			nextStreamedOutputCount(counted(500), event(0), output(0)),
		).toMatchObject({ tokens: 500 });
	});

	test("a first zero covers nothing", () => {
		expect(nextStreamedOutputCount(null, event(0), output(800))).toEqual(
			counted(0),
		);
	});

	test("a count covers what was delivered with it", () => {
		expect(nextStreamedOutputCount(previous, event(20), output(800))).toEqual(
			counted(20, output(800)),
		);
	});

	test("a count of reasoning alone covers only reasoning", () => {
		const first = nextStreamedOutputCount(
			null,
			event(600, 600),
			output(400, 300, 80),
		);
		expect(first).toEqual({
			tokens: 600,
			reasoningTokens: 600,
			covered: output(0, 0, 80),
			isOpening: false,
		});
		const second = nextStreamedOutputCount(
			first,
			event(700, 650),
			output(400, 300, 80),
		);
		expect(
			nextStreamedOutputCount(second, event(900, 900), output(800, 300, 160)),
		).toEqual({
			tokens: 950,
			reasoningTokens: 900,
			covered: output(400, 300, 160),
			isOpening: false,
		});
	});

	test("a count replaces the opening value", () => {
		const opening = nextStreamedOutputCount(
			null,
			{ ...event(1), isOpening: true },
			output(0),
		);
		expect(opening.isOpening).toBe(true);
		expect(
			nextStreamedOutputCount(opening, event(40, 40), output(0)),
		).toMatchObject({ tokens: 40, isOpening: false });
	});
});

test("measures text, reasoning, tool calls and images", () => {
	const stream = {
		text: "ab",
		reasoning: "c",
		toolCalls: [null, { function: { name: "de", arguments: "fgh" } }],
		imageCount: 2,
		imageByteSize: 1500,
		tokensPerImage: 1120,
	};
	expect(measureStreamedOutput(stream)).toEqual(output(7, 2240, 1));
	expect(
		measureStreamedOutput({ ...stream, tokensPerImage: undefined }),
	).toEqual(output(7, 260, 1));
});

test.each<[string, number | null, number, number | undefined, number]>([
	["no image tokens cover all", null, 2240, 1120, 2240],
	["one image covers one of two", 1120, 2240, 1120, 1120],
	["two images cover both", 2240, 2240, 1120, 2240],
	["slightly fewer tokens cover the image", 1100, 1120, 1120, 1120],
	["a smaller image covers the only one", 747, 2000, 2000, 2000],
	["a report cannot cover more than was delivered", 1120, 0, 1120, 0],
	["a model without a fixed number covers all", 1120, 1592, undefined, 1592],
])("reported: %s", (_name, reported, delivered, perImage, covered) => {
	expect(
		outputCoveredByReport(output(5, delivered), reported, perImage),
	).toEqual(output(5, covered));
});
