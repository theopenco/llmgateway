import { describe, expect, test } from "vitest";

import {
	canceledStreamOutputTokens,
	type ImageReport,
	measureStreamedOutput,
	nextImageReport,
	nextStreamedOutputCount,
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

	test.each<[string, number, number]>([
		["the same", 500, 500],
		["a higher", 600, 600],
		["a lower", 300, 500],
	])(
		"%s count of reasoning alone renews one that covered no output",
		(_name, tokens, expected) => {
			const first = nextStreamedOutputCount(null, event(500), output(0, 0, 80));
			expect(
				nextStreamedOutputCount(first, event(tokens, tokens), output(0, 0, 80)),
			).toEqual({
				tokens: expected,
				reasoningTokens: tokens,
				covered: output(0, 0, 80),
				isOpening: false,
			});
		},
	);

	test.each([
		["text", output(400)],
		["an image", output(0, 300)],
	])("reasoning adds to a count that covered %s", (_name, delivered) => {
		const first = nextStreamedOutputCount(null, event(500), delivered);
		expect(
			nextStreamedOutputCount(first, event(500, 500), delivered),
		).toMatchObject({ tokens: 1000 });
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
		toolCalls: [
			null,
			undefined,
			{},
			{ function: {} },
			{ function: { name: null, arguments: null } },
			{ function: { name: "de", arguments: "fgh" } },
		],
		imageCount: 2,
		imageByteSize: 1500,
		tokensPerImage: 1120,
		imageReport: null,
	};
	expect(measureStreamedOutput(stream)).toEqual(output(7, 2240, 1));
	expect(
		measureStreamedOutput({ ...stream, tokensPerImage: undefined }),
	).toEqual(output(7, 260, 1));
});

describe("image tokens of delivered and reported images", () => {
	const PRO = [1120, 2000];
	const FLASH = [747, 1120, 1680, 2520];
	const NANO = [1120, 1680, 3780, 11340];

	// Each report is [tokens, images delivered by then].
	test.each<
		[
			string,
			[number, number][],
			number,
			number | undefined,
			readonly number[],
			number,
		]
	>([
		["one image", [[1120, 1]], 1, 1120, PRO, 1120],
		["one of two", [[1120, 2]], 2, 1120, PRO, 2240],
		["both", [[2240, 2]], 2, 1120, PRO, 2240],
		["slightly fewer tokens", [[1100, 1]], 1, 1120, PRO, 1100],
		["one smaller image", [[1120, 1]], 1, 2000, PRO, 1120],
		["two smaller images", [[1494, 2]], 2, 1120, FLASH, 1494],
		["one of two smaller images", [[747, 2]], 2, 1120, FLASH, 1494],
		["images of two smaller sizes", [[2800, 2]], 2, 2520, FLASH, 2800],
		["two sizes, then one more", [[3640, 3]], 3, 2520, FLASH, 6160],
		["a report ahead of delivery", [[2240, 1]], 2, 1120, PRO, 2240],
		["a report ahead, then one more", [[2240, 1]], 3, 1120, PRO, 3360],
		["smaller images ahead of delivery", [[2240, 1]], 2, 2000, PRO, 2240],
		["a report before any image", [[1120, 0]], 1, 1120, PRO, 1120],
		[
			"a repeated report",
			[
				[1120, 1],
				[1120, 2],
			],
			2,
			1120,
			PRO,
			2240,
		],
		[
			"smaller images that add up to the requested size",
			[
				[3780, 1],
				[7560, 2],
				[11340, 3],
			],
			3,
			11340,
			NANO,
			11340,
		],
		["no fixed number", [[1500, 2]], 2, undefined, [], 1500],
		["no fixed number, then one more", [[1500, 1]], 2, undefined, [], 3000],
	])("%s", (_name, reports, imageCount, requested, sizes, imageTokens) => {
		const imageReport = reports.reduce<ImageReport | null>(
			(previous, [tokens, delivered]) =>
				nextImageReport(previous, tokens, delivered, requested, sizes),
			null,
		);
		expect(
			measureStreamedOutput({
				text: "",
				reasoning: "",
				toolCalls: null,
				imageCount,
				imageByteSize: 0,
				tokensPerImage: requested,
				imageReport,
			}).imageTokens,
		).toBe(imageTokens);
	});
});
