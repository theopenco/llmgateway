// Golden cases for gateway.costs, computed by the compiled TypeScript.
// Run through generate.sh, which points the packages at the private Redis and the seeded Postgres.
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const { WT, GOLDEN_OUT } = process.env;
const { Decimal } = createRequire(`${WT}/packages/actions/package.json`)(
	"decimal.js",
);
const { calculateCosts } = await import(`${WT}/packages/actions/dist/costs.js`);
const { calculateDataStorageCost } = await import(
	`${WT}/apps/gateway/dist/lib/logs.js`
);
const { estimateMaxRequestCostUsd, resolveMaxOutputTokens } = await import(
	`${WT}/apps/gateway/dist/lib/spend-reservation.js`
);
const { getEffectiveDiscount } = await import(
	`${WT}/packages/db/dist/index.js`
);
const { models } = await import(`${WT}/packages/models/dist/index.js`);

let state = 0x9e3779b9;
const random = () => {
	state = (state + 0x6d2b79f5) | 0;
	let t = Math.imul(state ^ (state >>> 15), 1 | state);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];
const tokens = () =>
	pick([
		() => pick([0, 1, 2, 3, 999_999, 1_000_000, 2_000_000]),
		() => Math.floor(random() * 200),
		() => Math.floor(Math.exp(random() * Math.log(2_000_000))),
		() => Math.floor(Math.exp(random() * Math.log(2_000_000))),
		() => Math.floor(random() * 2_000_001),
	])();
const digits = (n) =>
	Array.from({ length: n }, () => Math.floor(random() * 10)).join("");

// Properties that change how a plain chat request is priced; every other mapping is covered.
const SPECIAL = [
	"pricingTiers",
	"peakPricing",
	"cacheWriteInputPrice",
	"imageInputPrice",
	"imageOutputPrice",
	"perImagePrice",
	"perInputImagePrice",
	"perSecondPrice",
	"inputCharacterPrice",
	"outputAudioPrice",
	"inputAudioPrice",
	"inputAudioHourPrice",
	"videoOutputPrice",
	"regions",
];
const SEEN = [
	"0",
	"0.10",
	"0.05",
	"0.15",
	"0.20",
	"0.25",
	"0.3",
	"0.5",
	"0.75",
	"0.90",
	"1",
	"1.00",
];
const AWKWARD = [
	"0.333333",
	"0.075",
	"0.1234567890123456789",
	"0.33333333333333333333",
	"0.00000000000000000001",
	"0.99999999999999999999",
	"0.000001",
	"0.6180339887",
];
const TEXTS = [
	"",
	"a",
	"ab",
	"hello world",
	"héllo 😀 “x”",
	'say "hi" \\ there\n\ttab\u0001\u000b\u001f\u007f\u2028\b\f\r',
	"\n",
	"\u000b",
	"\f",
	"x".repeat(1000),
	"日本語😀".repeat(333),
];

const quotes = [];
const quoteIndex = new Map();
const quoteOf = (m) => {
	const quote = [
		m.inputPrice,
		m.outputPrice,
		m.cachedInputPrice ?? null,
		m.requestPrice ?? null,
		m.maxOutput ?? null,
		m.contextSize ?? null,
	];
	const key = JSON.stringify(quote);
	const known = quoteIndex.get(key);
	if (known !== undefined) {
		return [known, false];
	}
	quoteIndex.set(key, quotes.length);
	quotes.push(quote);
	return [quotes.length - 1, true];
};

const cases = [];
let mappings = 0;
const add = async (index, model, provider, customPricing, forced = {}) => {
	const discount =
		forced.discount ?? (random() < 0.6 ? pick(SEEN) : pick(AWKWARD));
	const excluded = random() < 0.2 ? ["web_search"] : [];
	const estimate = random() < 0.15;
	const prompt =
		forced.prompt ?? (estimate && random() < 0.7 ? pick([null, 0]) : tokens());
	const completion =
		forced.completion ??
		(estimate && random() < 0.7 ? pick([null, 0]) : tokens());
	const cached =
		forced.cached ??
		pick([
			null,
			0,
			Math.floor(random() * ((prompt ?? 0) + 1)),
			prompt,
			(prompt ?? 0) + 5,
		]);
	const reasoning = pick([null, null, 0, Math.floor(random() * 5000)]);
	const promptText = pick(TEXTS);
	const completionText = pick(TEXTS);
	const retention = random() < 0.7 ? "retain" : "none";
	const c = await calculateCosts(
		model,
		provider,
		null,
		prompt,
		completion,
		cached,
		{ prompt: promptText, completion: completionText },
		reasoning,
		0,
		undefined,
		0,
		null,
		"org",
		undefined,
		null,
		null,
		{
			customPricing,
			effectiveDiscount: {
				discount,
				source: "global",
				excludedCostTypes: excluded,
			},
		},
	);
	cases.push([
		index,
		prompt,
		completion,
		cached,
		reasoning,
		TEXTS.indexOf(promptText),
		TEXTS.indexOf(completionText),
		discount,
		excluded,
		retention === "retain",
		[
			c.inputCost,
			c.outputCost,
			c.cachedInputCost,
			c.cacheWriteInputCost,
			c.requestCost,
			c.webSearchCost,
			c.contentFilterCost,
			c.totalCost,
			c.promptTokens,
			c.completionTokens,
			c.estimatedCost,
			c.discount ?? null,
			calculateDataStorageCost(
				c.promptTokens,
				cached,
				c.completionTokens,
				reasoning,
				retention,
			),
		],
	]);
};

const listed = [];
for (const model of models) {
	const seen = new Set();
	for (const m of model.providers) {
		if (seen.has(m.providerId) || m.region) {
			continue;
		}
		seen.add(m.providerId);
		if (!m.inputPrice || SPECIAL.some((key) => m[key] !== undefined)) {
			continue;
		}
		mappings++;
		listed.push([model.id, m]);
		const [index, fresh] = quoteOf(m);
		const rounds = fresh ? 12 : 1;
		for (let i = 0; i < rounds; i++) {
			await add(index, model.id, m.providerId);
		}
	}
}
const catalogueCases = cases.length;
for (let i = 0; i < 1500; i++) {
	const price = () =>
		pick([
			() => `0.${"0".repeat(6)}${digits(1 + Math.floor(random() * 14))}`,
			() =>
				`${digits(1 + Math.floor(random() * 3))}.${digits(1 + Math.floor(random() * 5))}e-6`,
			() => `0.${digits(20)}`,
			() => String(Math.floor(random() * 30)),
		])();
	const custom = {
		providerId: "custom",
		externalId: "x",
		inputPrice: price(),
		outputPrice: price(),
		...(random() < 0.6 && { cachedInputPrice: price() }),
		...(random() < 0.6 && {
			requestPrice: pick(["0", "0.005", "0.01", price()]),
		}),
		...(random() < 0.6 && { maxOutput: pick([100, 128_000]) }),
	};
	await add(quoteOf(custom)[0], "custom-model", "custom", custom);
}

// Rounding to 20 digits almost never shows in a double, so search for the inputs where it does:
// the exact result and the one decimal.js reaches step by step convert to different doubles.
const Exact = Decimal.clone({ precision: 200 });
const total = (D, p) => {
	const left = new D(1).minus(p.discount);
	const line = (n, price) => new D(n).times(price).times(left);
	return line(p.prompt - p.cached, p.input)
		.plus(line(p.completion, p.output))
		.plus(line(p.cached, p.cachedInput))
		.plus(new D(p.request).times(left))
		.toNumber();
};
let adversarial = 0;
while (adversarial < 200) {
	const p = {
		input: `0.${digits(20)}`,
		output: `0.${digits(20)}`,
		cachedInput: `0.${digits(19)}1`,
		request: `0.${digits(20)}`,
		prompt: 1 + Math.floor(random() * 2_000_000),
		completion: 1 + Math.floor(random() * 2_000_000),
		discount: `0.${digits(20)}`,
	};
	p.cached = Math.floor(random() * p.prompt);
	if (total(Decimal, p) === total(Exact, p)) {
		continue;
	}
	adversarial++;
	const custom = {
		providerId: "custom",
		externalId: "x",
		inputPrice: p.input,
		outputPrice: p.output,
		cachedInputPrice: p.cachedInput,
		requestPrice: p.request,
	};
	await add(quoteOf(custom)[0], "custom-model", "custom", custom, p);
}

// The arithmetic itself, digit for digit.
const show = (d) => {
	const [mantissa, exponent] = d.toExponential().split("e");
	const [head, tail = ""] = mantissa.split(".");
	return `${head}${tail}e${Number(exponent) - tail.length}`;
};
const operand = () =>
	pick([
		() => `0.${digits(20)}`,
		() => `${digits(18)}.${digits(20)}`,
		() =>
			`0.${"0".repeat(Math.floor(random() * 15))}${digits(1 + Math.floor(random() * 5))}`,
		() => String(Math.floor(random() * 2_000_000)),
		() =>
			`${"9".repeat(1 + Math.floor(random() * 18))}.${"9".repeat(1 + Math.floor(random() * 20))}`,
		() => `0.${"9".repeat(1 + Math.floor(random() * 20))}`,
		() => `${1 + Math.floor(random() * 9)}${digits(9)}5`,
		() => `${digits(2)}.${digits(3)}e-${1 + Math.floor(random() * 12)}`,
	])();
const sums = [];
for (let i = 0; i < 4000; i++) {
	const [a, b] = [operand(), operand()];
	const product = new Decimal(a).times(b);
	const added = product.plus(new Decimal(b).times(1));
	sums.push([a, b, show(product), show(added)]);
}

const holds = [];
const orgs = ["test-org-id", "org-fintech", "org-saas", "org-startup"];
for (const [model, m] of listed) {
	for (let i = 0; i < 2; i++) {
		const org = pick(orgs);
		const promptTokens = pick([0, 1, 11, tokens(), tokens()]);
		const requested = pick([null, 0, -5, 1, 100, 100.5, 4096, 0.25, tokens()]);
		const maxOutputTokens = resolveMaxOutputTokens({
			requestedMaxTokens: requested,
			mappingMaxOutput: m.maxOutput,
			contextSize: m.contextSize,
			promptTokens,
		});
		const cost = await estimateMaxRequestCostUsd({
			model,
			provider: m.providerId,
			region: null,
			organizationId: org,
			promptTokens,
			maxOutputTokens,
		});
		const { discount } = await getEffectiveDiscount(org, m.providerId, model);
		holds.push([
			quoteOf(m)[0],
			promptTokens,
			requested,
			discount,
			[maxOutputTokens, cost],
		]);
	}
}

const lines = (rows) =>
	`[\n${rows.map((row) => JSON.stringify(row)).join(",\n")}\n]`;
writeFileSync(
	`${GOLDEN_OUT}/costs-cases.json`,
	`{"texts":${JSON.stringify(TEXTS)},"quotes":${lines(quotes)},"cases":${lines(cases)},"holds":${lines(holds)}}\n`,
);
writeFileSync(`${GOLDEN_OUT}/costs-decimal.json`, `${lines(sums)}\n`);
console.log({
	sums: sums.length,
	adversarial,
	mappings,
	quotes: quotes.length,
	catalogueCases,
	cases: cases.length,
	holds: holds.length,
	holdsWithCost: holds.filter((h) => h[4][1] !== null).length,
	discounts: [...new Set(holds.map((h) => h[3]))],
});
process.exit(0);
