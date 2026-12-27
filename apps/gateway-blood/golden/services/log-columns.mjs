// What `fitLogColumns` and `withoutLogPayload` (packages/db/src/log-columns.ts) make of rows with every kind of value, for
// src/log_columns_tests.blood.
import { writeFileSync } from "node:fs";

const root = new URL("../../../../", import.meta.url);
const { fitLogColumns, withoutLogPayload } = await import(
	new URL("packages/db/dist/index.js", root).href
);

const NUMBERS = [
	...[
		0, 1, -1, 1.2, -1.5, 12.000001, 0.1, 1e-7, 1e21, 2147483647, 2147483648,
		-2147483649, 1e12,
	],
	...[
		3.4e38, 3.4028235677973366e38, 3.4028235677973362e38, 1e39, -1e39, 7e-46,
		7.1e-46, 1e-50, -1e-50,
	],
	...[
		"",
		" ",
		" 7 ",
		"12",
		"-4",
		"007",
		"1.",
		".5",
		"1.50",
		"00.50",
		"1e3",
		"+5",
		"0x10",
		"Infinity",
	],
	...[
		"-",
		"--1",
		"1.2.3",
		"x",
		"1,5",
		"1".repeat(30),
		"1".repeat(31),
		`0.${"3".repeat(30)}`,
		`0.${"3".repeat(31)}`,
	],
	...[null, true, [], {}],
];
const COLUMNS = [
	...[
		"maxTokens",
		"reasoningMaxTokens",
		"webSearchCount",
		"temperature",
		"topP",
		"frequencyPenalty",
	],
	...[
		"presencePenalty",
		"cost",
		"inputCost",
		"outputCost",
		"cachedInputCost",
		"cacheWriteInputCost",
	],
	...[
		"requestCost",
		"webSearchCost",
		"contentFilterCost",
		"imageInputCost",
		"imageOutputCost",
	],
	...[
		"audioInputCost",
		"audioOutputCost",
		"videoOutputCost",
		"routingBaselineCost",
		"promptTokens",
	],
	...[
		"completionTokens",
		"totalTokens",
		"reasoningTokens",
		"cachedTokens",
		"cacheWriteTokens",
	],
	...[
		"cacheWrite5mTokens",
		"cacheWrite1hTokens",
		"imageInputTokens",
		"imageOutputTokens",
	],
	...[
		"audioInputTokens",
		"audioOutputTokens",
		"dataStorageCost",
		"discount",
		"duration",
		"billingCost",
	],
];
const TEXTS = [
	...[
		"short",
		"x".repeat(512),
		"x".repeat(513),
		`${"x".repeat(446)}\ud83d\ude00${"y".repeat(99)}`,
	],
	...["é".repeat(600), "cut \ud83d", null],
];
const DETAILS = [
	{ statusCode: 400, statusText: "Bad Request", responseText: "no" },
	{
		statusCode: 500,
		statusText: "e".repeat(10_001),
		responseText: `${"e".repeat(9_999)}\ud83d\ude00`,
	},
	{
		statusCode: 500,
		more: { a: "e".repeat(10_001) },
		list: [1, "e".repeat(20)],
		none: null,
	},
	null,
];

const rows = NUMBERS.map((_, shift) =>
	Object.fromEntries(
		COLUMNS.map((name, index) => [
			name,
			NUMBERS[(index + shift) % NUMBERS.length],
		]),
	),
);
for (const finishReason of [
	"client_error",
	"gateway_error",
	"upstream_error",
	"stop",
]) {
	for (const usedProvider of ["llmgateway", "openai"]) {
		TEXTS.forEach((text, index) => {
			const errorDetails = DETAILS[index % DETAILS.length];
			rows.push({
				...{ requestId: text, usedModel: text, finishReason, usedProvider },
				...{
					requestedModel: text,
					requestedProvider: text,
					usedModelMapping: text,
					sessionId: text,
				},
				...{
					errorDetails,
					internalErrorDetails: DETAILS[(index + 1) % DETAILS.length],
				},
				...{
					messages: [{ role: "user", content: "hi" }],
					content: "answer",
					tools: [1],
				},
				...{
					rawRequest: { a: 1 },
					params: { safety_identifier: "x", image_config: { n: 1 } },
				},
				...(index % 2 && {
					responseFormat: { type: "json_object" },
					dataStorageCost: "0.1",
				}),
			});
		});
	}
}

writeFileSync(
	`${process.env.TESTDATA}/services-log-columns.json`,
	`${JSON.stringify(
		rows.map((row) => {
			const given = JSON.stringify(row);
			return [
				given,
				JSON.stringify(fitLogColumns(JSON.parse(given))),
				JSON.stringify(withoutLogPayload(JSON.parse(given))),
			].map((text) =>
				text.replace(
					/(e|x|é)\1{99,}/g,
					(run, letter) => `<${letter}*${run.length}>`,
				),
			);
		}),
	)}\n`,
);
process.exit(0);
