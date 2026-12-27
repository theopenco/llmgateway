/**
 * What `src/costs.blood` has to know about a mapping's prices. The rules for time of day, context
 * length, regions and service tiers are resolved here with the functions `calculateCosts` calls, so
 * Blood only has to pick a band and a period.
 */
const importPackage = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);

const {
	expandAllProviderRegions,
	getSupportedServiceTiers,
	resolveTierTimeBasedPricing,
} = await importPackage("models/dist/index.js");

/** Priced by `src/costs.blood`. */
const PRICED = new Set([
	"inputPrice",
	"outputPrice",
	"cachedInputPrice",
	"cacheReadInputPrice",
	"cacheWriteInputPrice",
	"cacheWriteInputPrice1h",
	"requestPrice",
	"webSearchPrice",
	"contentFilterPrice",
	"pricingTiers",
	"peakPricing",
	"serviceTiers",
	"serviceTierMultipliers",
	"serviceTierRegions",
	"imageOutputPrice",
	"imageInputPrice",
	"inputAudioPrice",
	"cachedInputAudioPrice",
]);

/** Billed only by models no chat goes to. */
const BILLED_ELSEWHERE = new Set([
	...["cachedImageInputPrice", "outputAudioPrice"],
	// Sessions only.
	...["inputAudioHourPrice", "standbyAudioHourPrice", "inputTextItemPrice"],
]);

const TIER_FIELDS = new Set([
	"name",
	"upToTokens",
	"inputPrice",
	"outputPrice",
	"cachedInputPrice",
	"cacheReadInputPrice",
	"cacheWriteInputPrice",
	"cacheWriteInputPrice1h",
	"peakPricing",
]);

const PERIOD_FIELDS = new Set([
	"inputPrice",
	"outputPrice",
	"cachedInputPrice",
]);
const SCHEDULE_FIELDS = new Set([
	"peak",
	"offPeak",
	"hoursUtc",
	"offPeakDaysUtc",
]);

/** Whether a schedule of peak hours says nothing `ratesOf` and `schedule` would leave out. */
const isKnownSchedule = (schedule) =>
	schedule === undefined ||
	(Object.keys(schedule).every((key) => SCHEDULE_FIELDS.has(key)) &&
		[schedule.peak, schedule.offPeak].every((period) =>
			Object.keys(period).every((key) => PERIOD_FIELDS.has(key)),
		));

const isPriceField = (key) => /price|pricing|tier|discount|cost|fee/i.test(key);

/** Decimal text that `src/costs.blood` computes with exactly. */
function isExact(price) {
	const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(price);
	if (!match) {
		return false;
	}
	const [, whole, fraction = "", exponent = "0"] = match;
	const places = fraction.length - Number(exponent);
	return whole.length + fraction.length <= 38 && places <= 20 && places >= -20;
}

/** The entry `calculateCosts` bills for this provider and region. */
function billedEntry(model, mapping) {
	const entries = expandAllProviderRegions(model.providers).filter(
		({ providerId }) => providerId === mapping.providerId,
	);
	return (
		entries.find(({ region }) => region === mapping.region) ??
		(mapping.region ? undefined : entries[0])
	);
}

const tokensBySize = (table) =>
	table && Object.entries(table).map(([size, tokens]) => ({ size, tokens }));

/**
 * What images cost: the price of a token, how many an image has when the provider does not say, in every
 * size and by the size the caller asks for, and the same for the images the provider read.
 */
function imagesOf(model, entry) {
	// A drawing written as text costs what the text costs.
	if (!model.output?.includes("image") || entry.svgOnly) {
		return undefined;
	}
	return {
		output: entry.imageOutputPrice,
		tokensPerImage: entry.imageOutputTokensByResolution?.default,
		sizes: [
			...new Set(Object.values(entry.imageOutputTokensByResolution ?? {})),
		],
		input: entry.imageInputPrice,
		// `calculateCosts` has 560 for a mapping that does not say.
		tokensPerInputImage: entry.imageInputTokensByResolution?.default,
		tokensBySize: tokensBySize(entry.imageOutputTokensByResolution),
		inputTokensBySize: tokensBySize(entry.imageInputTokensByResolution),
	};
}

/** The rates of one context-length band in one period, as `getPricingForTokenCount` picks them. */
function ratesOf(entry, tier, period) {
	const schedule = entry.peakPricing;
	const base = period
		? schedule[period === "peak" ? "peak" : "offPeak"]
		: entry;
	const token = tier
		? resolveTierTimeBasedPricing(tier, period)
		: { ...base, pricingPeriod: period };
	const input = token.inputPrice ?? "0";
	const cached = token.cachedInputPrice ?? base.cachedInputPrice ?? input;
	const write = tier?.cacheWriteInputPrice ?? entry.cacheWriteInputPrice;
	return {
		input,
		output: token.outputPrice ?? "0",
		cached,
		explicitCached:
			tier?.cacheReadInputPrice ?? entry.cacheReadInputPrice ?? cached,
		write,
		write1h:
			write &&
			(tier?.cacheWriteInputPrice1h ?? entry.cacheWriteInputPrice1h ?? write),
		// Whether the log row names the period.
		timed: token.pricingPeriod !== undefined,
	};
}

/**
 * The prices of a mapping, or `undefined` when it has some `src/costs.blood` does not implement.
 *
 * `bands` run from the shortest prompt to the longest; the last one has no `upTo`. `rates` apply at
 * every hour, or off-peak when there is a `schedule`, and `peakRates` during its hours.
 */
export function describe(model, mapping, forWords = false) {
	const entry = billedEntry(model, mapping);
	const tiers = entry?.pricingTiers?.length ? entry.pricingTiers : [undefined];
	if (
		entry === undefined ||
		Object.entries(entry).some(
			([key, value]) =>
				value !== undefined &&
				isPriceField(key) &&
				!PRICED.has(key) &&
				!BILLED_ELSEWHERE.has(key) &&
				!(forWords && /^per(?:Input)?Image/.test(key)),
		) ||
		tiers.some(
			(tier) => tier && Object.keys(tier).some((key) => !TIER_FIELDS.has(key)),
		) ||
		![entry, ...tiers].every((from) => isKnownSchedule(from?.peakPricing))
	) {
		return undefined;
	}
	const { peakPricing } = entry;
	const bands = tiers.map((tier, index) => ({
		name: tier?.name,
		upTo: index < tiers.length - 1 ? tier.upToTokens : undefined,
		rates: ratesOf(entry, tier, peakPricing && "off_peak"),
		peakRates: peakPricing && ratesOf(entry, tier, "peak"),
	}));
	const tierMultipliers = Object.fromEntries(
		// The two tiers chat.ts ever records as served.
		["flex", "priority"].map((id) => [
			id,
			String(
				entry.serviceTierMultipliers?.[id] ??
					getSupportedServiceTiers(
						model.id,
						mapping.providerId,
						mapping.region ?? null,
					).find((tier) => tier.id === id)?.multiplier ??
					1,
			),
		]),
	);
	const request = String(entry.requestPrice ?? "0");
	const contentFilter = String(entry.contentFilterPrice ?? "0");
	const webSearch = entry.webSearchPrice && String(entry.webSearchPrice);
	const drawn = imagesOf(model, entry);
	// Asked for words it draws nothing, so what a drawing costs does not matter.
	const images =
		forWords && !(Number(drawn?.output) > 0 && drawn.tokensPerImage)
			? undefined
			: drawn;
	const audio = entry.inputAudioPrice && String(entry.inputAudioPrice);
	const cachedAudio =
		entry.cachedInputAudioPrice && String(entry.cachedInputAudioPrice);
	if (
		images &&
		!(
			Number(images.output) > 0 &&
			Number.isSafeInteger(images.tokensPerImage) &&
			entry.cachedImageInputPrice === undefined
		)
	) {
		return undefined;
	}
	const amounts = [
		request,
		images?.output ?? "0",
		images?.input ?? "0",
		audio ?? "0",
		cachedAudio ?? "0",
		webSearch ?? "0",
		contentFilter,
		...Object.values(tierMultipliers),
		...bands.flatMap(({ rates, peakRates }) =>
			[rates, peakRates].flatMap((set) =>
				Object.values(set ?? {}).filter((value) => typeof value === "string"),
			),
		),
	];
	if (
		!amounts.every(isExact) ||
		bands.some(({ upTo }) => upTo !== undefined && !Number.isSafeInteger(upTo))
	) {
		return undefined;
	}
	return {
		request,
		webSearch,
		contentFilter,
		...tierMultipliers,
		images,
		audio,
		cachedAudio,
		maxOutput: entry.maxOutput,
		contextSize: entry.contextSize,
		schedule: peakPricing && {
			hours: peakPricing.hoursUtc,
			offPeakDays: peakPricing.offPeakDaysUtc ?? [],
		},
		bands,
	};
}
