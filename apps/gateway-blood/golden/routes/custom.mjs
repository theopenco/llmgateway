// Goldens for `mapping_of` of src/custom.blood: what a request costs at a provider of an organization's own, for
// many ways to describe its model, from the compiled `customModelToProviderMapping` and `calculateCosts`.
import { writeFileSync } from "node:fs";

const { WT, TESTDATA } = process.env;
const load = async (path) => await import(`${WT}/${path}`);
const { calculateCosts } = await load("packages/actions/dist/costs.js");
const { customModelToProviderMapping } = await load(
	"apps/gateway/dist/lib/custom-model.js",
);
const { isZeroCostModel } = await load(
	"apps/gateway/dist/chat/tools/is-model-truly-free.js",
);

let state = 0x51f15e;
const random = () => {
	state = (state + 0x6d2b79f5) | 0;
	let t = Math.imul(state ^ (state >>> 15), 1 | state);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];
const count = () => pick([0, 1, 7, 999, 12_345, 400_000, 1_000_001]);

const PRICES = [
	"inputPrice",
	"outputPrice",
	"cachedInputPrice",
	"cacheReadInputPrice",
	"cacheWriteInputPrice",
	"cacheWriteInputPrice1h",
	"requestPrice",
	"webSearchPrice",
	"imageInputPrice",
	"audioInputPrice",
];
/** As Postgres prints a `numeric` column. */
const TEXTS = [
	null,
	null,
	"0",
	"0.0",
	"0.000000",
	"0.00000001",
	"0.0000025",
	"0.000003",
	"0.0000151234567",
	"0.00000000012345678901",
	"0.01",
	"1.5",
];
const EMPTY = Object.fromEntries(PRICES.map((name) => [name, null]));
const FULL = Object.fromEntries(
	PRICES.map((name, index) => [name, `0.0000${11 + index}`]),
);

const rows = [
	EMPTY,
	FULL,
	// Each price alone, each one missing, and each one zero among the others.
	...PRICES.flatMap((name) => [
		{ ...EMPTY, [name]: "0.0000025" },
		{ ...EMPTY, [name]: "0" },
		{ ...FULL, [name]: null },
		{ ...FULL, [name]: "0" },
	]),
	...Array.from({ length: 60 }, () =>
		Object.fromEntries(PRICES.map((name) => [name, pick(TEXTS)])),
	),
].map((prices, index) => ({
	modelName: `m${index}`,
	contextSize: pick([null, 8000, 200_000]),
	maxOutput: pick([null, 3, 4096]),
	streaming: "true",
	vision: null,
	tools: null,
	reasoning: null,
	jsonOutput: null,
	audio: null,
	supportedParameters: null,
	...prices,
}));

async function costsOf(row, exact) {
	const prompt = exact ? 10_000 : pick([null, count(), count(), count()]);
	const completion = exact ? 500 : pick([null, count(), count()]);
	const cached = exact ? 2000 : pick([null, 0, Math.floor((prompt ?? 0) / 3)]);
	const written = exact ? 3000 : pick([null, 0, Math.floor((prompt ?? 0) / 4)]);
	const hour = exact ? 1000 : pick([null, 0, Math.floor((written ?? 0) / 2)]);
	const audio = exact ? 900 : pick([null, null, Math.floor((prompt ?? 0) / 5)]);
	const cachedAudio = exact ? 100 : pick([null, Math.floor((audio ?? 0) / 2)]);
	const reportedImages = exact ? 77 : pick([null, 77]);
	const images = exact ? 2 : pick([0, 0, 1, 3]);
	const searches = exact ? 2 : pick([0, 0, 1]);
	const explicit = exact ? false : pick([false, true]);
	const answer = pick(["", "hello world"]);
	const discount = pick(["0", "0", "0.1", "0.333333"]);
	const costs = await calculateCosts(
		row.modelName,
		"custom",
		null,
		prompt,
		completion,
		cached,
		{ prompt: "", completion: answer },
		null,
		0,
		undefined,
		images,
		searches,
		"org",
		undefined,
		reportedImages,
		null,
		{
			cacheWriteTokens: written,
			cacheWrite1hTokens: hour,
			audioInputTokens: audio,
			cachedAudioInputTokens: cachedAudio,
			explicitCacheUsed: explicit,
			customPricing: customModelToProviderMapping(row),
			effectiveDiscount: { discount, source: "global", excludedCostTypes: [] },
		},
	);
	return [
		[
			prompt,
			completion,
			cached,
			written,
			hour,
			audio,
			cachedAudio,
			reportedImages,
		],
		images,
		searches,
		explicit,
		answer,
		discount,
		[
			costs.inputCost,
			costs.outputCost,
			costs.cachedInputCost,
			costs.cacheWriteInputCost,
			costs.requestCost,
			costs.webSearchCost,
			costs.imageInputCost ?? null,
			costs.audioInputCost ?? null,
			costs.totalCost,
			costs.promptTokens,
			costs.completionTokens,
			costs.imageInputTokens ?? null,
		],
	];
}

const models = [];
for (const row of rows) {
	const mapping = customModelToProviderMapping(row);
	const costs = [await costsOf(row, true)];
	for (let i = 0; i < 8; i++) {
		costs.push(await costsOf(row, false));
	}
	models.push({
		row: [
			row.modelName,
			row.contextSize,
			row.maxOutput,
			...PRICES.map((name) => row[name]),
		],
		charges: !isZeroCostModel({ providers: [mapping] }, mapping),
		costs,
	});
}
writeFileSync(
	`${TESTDATA}/routes-custom.json`,
	`${JSON.stringify({
		columns: [
			"model_name",
			"context_size",
			"max_output",
			...PRICES.map((name) =>
				name
					.replace("Price1h", "_price1h")
					.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
			),
		],
		models,
	})}\n`,
);
process.exit(0);
