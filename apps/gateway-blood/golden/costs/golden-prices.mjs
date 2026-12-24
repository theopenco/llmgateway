// Golden cases for the prices of every active text mapping: tiers by prompt size, peak hours, cache
// writes, regions, service tiers and content filter fees. The quotes are what the export writes, the
// results come from the compiled TypeScript with its clock set. Run through generate.sh.
import { writeFileSync } from "node:fs";

import { describe } from "../../scripts/export/prices.mjs";

const { WT, GOLDEN_OUT } = process.env;
const { calculateCosts } = await import(`${WT}/packages/actions/dist/costs.js`);
const { computeRoutingBaseline } = await import(
	`${WT}/packages/actions/dist/routing-baseline.js`
);
const {
	estimateMaxRequestCostUsd,
	preparedMaxOutputTokens,
	resolveMaxOutputTokens,
} = await import(`${WT}/apps/gateway/dist/lib/spend-reservation.js`);
const { getEffectiveDiscount } = await import(
	`${WT}/packages/db/dist/index.js`
);
const { expandAllProviderRegions, models } = await import(
	`${WT}/packages/models/dist/index.js`
);

let state = 0x1f123bb5;
const random = () => {
	state = (state + 0x6d2b79f5) | 0;
	let t = Math.imul(state ^ (state >>> 15), 1 | state);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];

const RealDate = Date;
let clock = 0;
/** What `run` answers while `new Date()` says `now`. */
const atTime = async (now, run) => {
	clock = now;
	globalThis.Date = class extends RealDate {
		constructor(...args) {
			super(...(args.length === 0 ? [clock] : args));
		}
		static now() {
			return clock;
		}
	};
	try {
		return await run();
	} finally {
		globalThis.Date = RealDate;
	}
};

const today = Date.now();
const quotes = [];
const quoteIndex = new Map();
const listed = [];
let mappings = 0;
const uncovered = [];
for (const model of models) {
	if ((model.output ?? ["text"]).some((kind) => kind !== "text")) {
		continue;
	}
	for (const mapping of expandAllProviderRegions(model.providers)) {
		if (mapping.deactivatedAt && mapping.deactivatedAt.getTime() <= today) {
			continue;
		}
		mappings++;
		const quote = describe(model, mapping);
		if (!quote) {
			uncovered.push(`${mapping.providerId}/${model.id}`);
			continue;
		}
		const key = JSON.stringify(quote);
		if (!quoteIndex.has(key)) {
			quoteIndex.set(key, quotes.length);
			quotes.push(quote);
		}
		listed.push([quoteIndex.get(key), model, mapping, quote]);
	}
}
if (uncovered.length > 0) {
	throw new Error(`not covered: ${uncovered.join(", ")}`);
}

// Wednesday, Saturday and Sunday.
const DAYS = ["2026-12-23", "2026-12-26", "2026-12-27"];
const HOURS = ["00:00:00.000", "00:59:59.999", "01:00:00.000"].concat(
	["03:59:59.999", "04:00:00.000", "06:00:00.000", "09:59:59.999"],
	["10:00:00.000", "13:59:59.999", "14:00:00.000", "23:59:59.999"],
);
const time = () => RealDate.parse(`${pick(DAYS)}T${pick(HOURS)}Z`);
const DISCOUNTS = ["0", "0", "0.1", "0.05", "0.333333", "0.25", "1"];
const count = () => Math.floor(Math.exp(random() * Math.log(1_500_000)));
const prompts = (quote) =>
	quote.bands.flatMap(({ upTo }) => (upTo ? [upTo, upTo + 1] : [count()]));

const costsOf = (c) => [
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
	c.pricingTier ?? null,
	c.pricingPeriod ?? null,
];
const cases = [];
const refused = [];
const holds = [];
const baselines = [];
for (const [index, model, mapping, quote] of listed) {
	const region = mapping.region ?? null;
	const cost = async (now, prompt, completion, over) =>
		await atTime(
			now,
			async () =>
				await calculateCosts(
					model.id,
					mapping.providerId,
					region,
					prompt,
					completion,
					over.cached ?? null,
					over.text,
					over.reasoning ?? null,
					0,
					undefined,
					0,
					over.searches ?? null,
					"org",
					undefined,
					null,
					null,
					{
						...over.options,
						effectiveDiscount: {
							discount: over.discount,
							source: "global",
							excludedCostTypes: over.spared ? ["web_search"] : [],
						},
					},
					over.filtered ?? false,
				),
		);
	for (const prompt of [...prompts(quote), count(), 0, count()]) {
		const now = time();
		const completion = pick([count(), count(), 0, null]);
		const cached = pick([null, 0, Math.floor(random() * prompt), prompt + 3]);
		const written = pick([null, 0, Math.floor(random() * prompt), prompt]);
		const written1h =
			written === null
				? null
				: pick([null, 0, Math.floor(random() * written), written + 7]);
		const reasoning = pick([null, null, 0, 77]);
		const tier = pick([null, null, "flex", "priority"]);
		const explicit = random() < 0.4;
		const filtered = random() < 0.3;
		const discount = pick(DISCOUNTS);
		const searches = cases.length % 3 ? null : 1 + (cases.length % 2);
		const spared = cases.length % 4 < 2;
		const costs = await cost(now, prompt, completion, {
			searches,
			spared,
			cached,
			reasoning,
			discount,
			filtered,
			options: {
				cacheWriteTokens: written,
				cacheWrite1hTokens: written1h,
				explicitCacheUsed: explicit,
				servedServiceTier: tier,
			},
		});
		cases.push([
			index,
			now,
			[prompt, completion, cached, reasoning, written, written1h],
			[tier, explicit, filtered, searches, spared],
			discount,
			costsOf(costs),
		]);
	}
	{
		const now = time();
		const prompt = pick([0, 11, pick(prompts(quote))]);
		const discount = pick(DISCOUNTS);
		const costs = await cost(now, Math.max(1, prompt), 0, {
			discount,
			filtered: true,
			text: { prompt: "a prompt", completion: "" },
			options: { rejectionWithoutUsage: true },
		});
		refused.push([index, now, prompt, discount, costsOf(costs)]);
	}
	{
		const now = time();
		const prompt = pick([1, 11, pick(prompts(quote)), count()]);
		const asked = pick([null, null, 0, -5, 100, 100.5, 0.25, count()]);
		const sent = pick([null, asked, 4096, 100.9, count()]);
		const tier = pick([null, "flex", "priority"]);
		const requested =
			Math.max(
				asked ?? 0,
				preparedMaxOutputTokens({ max_tokens: sent }) ?? 0,
			) || undefined;
		const most = resolveMaxOutputTokens({
			requestedMaxTokens: requested,
			mappingMaxOutput: mapping.maxOutput,
			contextSize: mapping.contextSize,
			promptTokens: prompt,
		});
		const { discount } = await getEffectiveDiscount(
			"org-saas",
			mapping.providerId,
			model.id,
		);
		const total = await atTime(
			now,
			async () =>
				await estimateMaxRequestCostUsd({
					model: model.id,
					provider: mapping.providerId,
					region,
					organizationId: "org-saas",
					promptTokens: prompt,
					maxOutputTokens: most,
					serviceTier: tier,
				}),
		);
		holds.push([index, now, prompt, asked, sent, tier, discount, most, total]);
	}
}
for (let i = 0; i < 120; i++) {
	const now = time();
	const candidates = Array.from({ length: 1 + Math.floor(random() * 4) }, () =>
		pick(listed),
	);
	const discounts = candidates.map(() => pick(DISCOUNTS));
	const text = (value) => (value === null ? null : String(value));
	const prompt = pick([count(), 0]);
	const usage = {
		promptTokens: text(prompt),
		completionTokens: text(pick([count(), 0])),
		cachedTokens: text(pick([null, Math.floor(random() * prompt)])),
		reasoningTokens: null,
		cacheWriteTokens: text(pick([null, Math.floor(random() * prompt)])),
	};
	const actualCost = pick([0, 0.00001, random() / 10]);
	const best = await atTime(
		now,
		async () =>
			await computeRoutingBaseline({
				candidates: candidates.map(([, model, mapping], at) => ({
					modelId: model.id,
					providerId: mapping.providerId,
					region: mapping.region,
					discount: Promise.resolve({
						discount: discounts[at],
						source: "global",
					}),
				})),
				usage,
				actualCost,
				actualModel: "used/model",
				organizationId: "org",
			}),
	);
	baselines.push([
		now,
		candidates.map(([index, model, mapping], at) => [
			index,
			`${mapping.providerId}/${model.id}${mapping.region ? `:${mapping.region}` : ""}`,
			discounts[at],
		]),
		Object.values(usage).map((value) => value && Number(value)),
		actualCost,
		best && [best.model, best.cost],
	]);
}

/** Answers with images, of the models a chat gets some from. */
const images = { quotes: [], cases: [], holds: [] };
for (const model of models) {
	for (const mapping of expandAllProviderRegions(model.providers)) {
		if (
			model.output?.join() !== "text,image" ||
			!["google-ai-studio", "google-vertex"].includes(mapping.providerId) ||
			mapping.deactivatedAt?.getTime() <= today
		) {
			continue;
		}
		const index = images.quotes.push(describe(model, mapping)) - 1;
		for (let i = 0; i < 24; i++) {
			const now = time();
			const prompt = i % 6 === 0 ? pick([0, null]) : count();
			const completion = i % 5 === 0 ? pick([0, null]) : count();
			const cached = pick([null, 0, Math.floor(random() * (prompt ?? 0))]);
			const shown = pick([0, 1, 1, 2, 7]);
			const read = pick([null, null, 0, Math.floor(random() * (prompt ?? 0))]);
			const drawn = pick([null, 0, 1120, 1290 * shown, count()]);
			const tier = pick([null, null, "flex", "priority"]);
			const discount = pick(DISCOUNTS);
			const c = await atTime(
				now,
				async () =>
					await calculateCosts(
						model.id,
						mapping.providerId,
						mapping.region ?? null,
						prompt,
						completion,
						cached,
						undefined, // texts
						null, // reasoning tokens
						shown,
						undefined, // image size
						0, // images sent in
						null, // searches
						"org",
						undefined, // image quality
						read,
						drawn,
						{
							servedServiceTier: tier,
							effectiveDiscount: { discount, source: "global" },
						},
					),
			);
			images.cases.push([
				index,
				now,
				[prompt, completion, cached, shown, read || null, drawn || null],
				tier,
				discount,
				costsOf(c),
				[
					...[c.imageInputTokens, c.imageOutputTokens],
					...[c.imageInputCost, c.imageOutputCost],
				],
			]);
		}
		for (const asked of [null, 100, 1e6]) {
			const now = time();
			const prompt = count();
			const most = resolveMaxOutputTokens({
				requestedMaxTokens: asked ?? undefined,
				mappingMaxOutput: mapping.maxOutput,
				contextSize: mapping.contextSize,
				promptTokens: prompt,
			});
			const total = await atTime(
				now,
				async () =>
					await estimateMaxRequestCostUsd({
						model: model.id,
						provider: mapping.providerId,
						region: mapping.region ?? null,
						organizationId: "org-plain",
						promptTokens: prompt,
						maxOutputTokens: most,
						serviceTier: null,
					}),
			);
			const { discount } = await getEffectiveDiscount(
				"org-plain",
				mapping.providerId,
				model.id,
			);
			images.holds.push([
				index,
				now,
				prompt,
				asked,
				null,
				null,
				discount,
				most,
				total,
			]);
		}
	}
}

const lines = (rows) =>
	`[\n${rows.map((row) => JSON.stringify(row)).join(",\n")}\n]`;
writeFileSync(
	`${GOLDEN_OUT}/costs-prices.json`,
	`{"quotes":${lines(quotes)},"cases":${lines(cases)},"refused":${lines(refused)},"holds":${lines(holds)},"baselines":${lines(baselines)},"images":{"quotes":${lines(images.quotes)},"cases":${lines(images.cases)},"holds":${lines(images.holds)}}}\n`,
);
console.log({
	mappings,
	quotes: quotes.length,
	cases: cases.length,
	refused: refused.length,
	refusedWithFee: refused.filter((item) => item[4][7] > 0).length,
	holds: holds.length,
	baselines: baselines.length,
	images: images.cases.length,
});
process.exit(0);
