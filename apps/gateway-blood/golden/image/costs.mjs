// What the compiled TypeScript bills for pictures, for every mapping of an image API. Needs nothing running.
import { writeFileSync } from "node:fs";

import { describePrices } from "../../scripts/export/images.mjs";

const load = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);
const { models, expandAllProviderRegions } = await load("models/dist/index.js");
const { calculateCosts } = await load("actions/dist/costs.js");
const { logger } = await load("logger/dist/index.js");
for (const level of ["debug", "info", "warn", "error"]) {
	logger[level] = () => {};
}

let state = 1;
const random = (below) => {
	state = (state * 48271) % 2147483647;
	return state % below;
};
const pick = (list) => list[random(list.length)];

const SIZES = [
	...[undefined, undefined, "", "auto", "1K", "2k", "4K", "1.5K", "512"],
	...["1024x1024", "1536x1024", "2048x2048", "4096x4096", "1024*1024"],
	...["2048X2048", "3000x3000", "constructor", "default", "0x0", " 2k "],
];
const QUALITIES = [undefined, "low", "medium", "high", "auto", "max"];
const DISCOUNTS = ["0", "0", "0.1", "0.25", "0.333", "1"];

const prices = new Map();
const mappings = [];
for (const model of models) {
	for (const mapping of expandAllProviderRegions(model.providers)) {
		const described = describePrices(model, mapping);
		if (!described) {
			continue;
		}
		const key = JSON.stringify(described);
		if (prices.has(key)) {
			continue;
		}
		prices.set(key, JSON.parse(key));
		mappings.push([model, mapping, JSON.parse(key)]);
	}
}

const quotes = [];
for (const [model, mapping, described] of mappings) {
	const cases = [];
	for (let i = 0; i < 36; i++) {
		const reports = random(3) > 0;
		const prompt = reports ? pick([0, 40, 1000, 123457]) : pick([null, 0]);
		const completion = reports ? pick([0, 1056, 6208]) : pick([null, 0]);
		const cached = reports ? pick([null, 0, 10, 700, 2000]) : null;
		const imageIn = reports ? pick([null, 0, 30, 999, 5000]) : null;
		const imageOut = reports ? pick([null, 0, 196, 1056]) : null;
		const terms = {
			prompt,
			completion,
			cached,
			imageIn,
			imageOut,
			pictures: pick([0, 1, 1, 1, 2, 10]),
			sentIn: pick([0, 0, 1, 2, 16]),
			size: pick(SIZES),
			quality: pick(QUALITIES),
			discount: pick(DISCOUNTS),
			blocked: random(5) === 0,
			said: pick(["", "Image generated"]),
		};
		const costs = await calculateCosts(
			model.id,
			mapping.providerId,
			mapping.region ?? null,
			...[prompt, completion, cached],
			{ prompt: terms.said && "a prompt", completion: terms.said },
			null,
			...[terms.pictures, terms.size, terms.sentIn, null, null],
			...[terms.quality, imageIn, imageOut],
			{ effectiveDiscount: { discount: terms.discount } },
			terms.blocked,
		);
		cases.push({
			...terms,
			costs: [
				...[costs.inputCost, costs.outputCost, costs.cachedInputCost],
				...[costs.requestCost, costs.contentFilterCost],
				...[costs.imageInputCost, costs.imageOutputCost],
				...[costs.imageInputTokens, costs.imageOutputTokens],
				...[costs.totalCost, costs.promptTokens, costs.completionTokens],
				costs.estimatedCost,
			],
		});
	}
	quotes.push({
		name: `${mapping.providerId}/${model.id}`,
		prices: described,
		cases,
	});
}

writeFileSync(
	`${process.env.TESTDATA}/image-costs.json`,
	`${JSON.stringify(quotes)}\n`,
);
process.exit(0);
