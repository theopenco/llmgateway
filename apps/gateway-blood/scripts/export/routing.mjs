import { effortsOf } from "./smart.mjs";

/**
 * What `src/names.blood`, `src/choose.blood` and `src/scores.blood` have to know about a mapping to
 * route to it or past it. The rules live in TypeScript; here its functions are called for every
 * outcome they can have, so Blood only looks one up.
 */
const importPackage = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);

const {
	providers,
	resolveTierTimeBasedPricing,
	resolveTimeBasedPricing,
	usesEncryptedReasoning,
} = await importPackage("models/dist/index.js");
const { getProviderSelectionPrice, providerSupportsCaching } =
	await importPackage("actions/dist/get-cheapest-from-available-providers.js");
const { mappingSupportsToolChoice } = await importPackage(
	"actions/dist/tool-choice-support.js",
);
const { mappingAddsToolsInPlace } = await importPackage(
	"actions/dist/mid-conversation-tools.js",
);
const { mappingTakesGoogleInteractions } = await importPackage(
	"actions/dist/google-interactions.js",
);
const { DEFAULT_SMART_ROUTING_MODELS } = await importPackage(
	"shared/dist/smart-routing.js",
);
const { pickAutoReasoningEffort } = await import(
	new URL(
		"../../../gateway/dist/chat/tools/pick-auto-reasoning-effort.js",
		import.meta.url,
	).href
);

const providersById = new Map(providers.map((entry) => [entry.id, entry]));

/** chat.ts leaves this model out of `auto` above this prompt size, and falls back to it. */
const SMALL_AUTO_MODEL = "claude-haiku-4-5";
const SMALL_AUTO_MODEL_PROVIDER = "anthropic";
const SMALL_AUTO_MODEL_MAX_TOKENS = 10_000;

const TOOL_CHOICES = [
	["none", "none"],
	["required", "required"],
	["function", { type: "function", function: { name: "f" } }],
];

const toolChoices = (mapping, thinkingDisabled) =>
	TOOL_CHOICES.filter(([, choice]) =>
		mappingSupportsToolChoice(mapping, choice, { thinkingDisabled }),
	).map(([mode]) => mode);

/**
 * The rates of one pricing period: the flat ones, then one per context tier. An instant inside the
 * period stands for all of it.
 */
function rates(mapping, period, instant) {
	const cached = ({ cachedInputPrice }) => cachedInputPrice;
	const flat = resolveTimeBasedPricing(mapping, instant);
	const flatCached = cached(flat) ?? cached(mapping);
	return {
		input: flat.inputPrice,
		output: flat.outputPrice,
		cached: flatCached,
		tiers: (mapping.pricingTiers ?? []).map((tier) => {
			const price = resolveTierTimeBasedPricing(tier, period);
			return {
				// Infinity has no JSON form; the last tier takes whatever is above the others anyway.
				upTo: Number.isFinite(tier.upToTokens) ? tier.upToTokens : undefined,
				input: price.inputPrice,
				output: price.outputPrice,
				cached: cached(price) ?? flatCached,
			};
		}),
	};
}

/** An hour inside or outside the peak hours of a mapping that has them every day. */
function instantOf(mapping, peak) {
	for (let hour = 0; hour < 24; hour++) {
		const inside = mapping.peakPricing.hoursUtc.some(
			([start, end]) => hour >= start && hour < end,
		);
		if (inside === peak) {
			return new Date(Date.UTC(2026, 11, 16, hour));
		}
	}
	return undefined;
}

function prices(mapping) {
	if (!mapping.peakPricing) {
		return { rates: rates(mapping, undefined, new Date(0)) };
	}
	const daily = {
		...mapping,
		peakPricing: { ...mapping.peakPricing, offPeakDaysUtc: undefined },
	};
	const peak = instantOf(daily, true);
	const offPeak = instantOf(daily, false);
	return {
		rates: rates(daily, "off_peak", offPeak ?? peak),
		peakRates: peak ? rates(daily, "peak", peak) : undefined,
		peakHours: mapping.peakPricing.hoursUtc,
		offPeakDays: mapping.peakPricing.offPeakDaysUtc,
	};
}

/** What a mapping without a token price is ranked by: a price per image or per request. */
function unitPrice(mapping) {
	const { perImagePrice, requestPrice } = mapping;
	return perImagePrice === undefined && requestPrice === undefined
		? undefined
		: getProviderSelectionPrice({ perImagePrice, requestPrice }).toFixed();
}

const isRealtime = (mapping) =>
	mapping.realtime === true || mapping.realtimeTranscription === true;

/** Models for sessions only. No chat may name them, and yet `auto` comes to them when somebody sends it a recording. */
export const isLive = (model) =>
	model.providers.every(isRealtime) &&
	(model.output ?? ["text"]).includes("text");

/** Whether a model answers chats, with text, images or both. */
const answersChats = ({ output = ["text"] }) =>
	output.length > 0 &&
	output.every((kind) => kind === "text" || kind === "image");

/** Whether requests for the model reach chat completions with text alone. */
const isRoutable = (model) =>
	(answersChats(model) || isLive(model)) &&
	model.providers.every(({ providerId }) => providerId !== "llmgateway");

/**
 * `mapping` is one of `expandAllProviderRegions(model.providers)`. `undefined` when requests for the
 * model do not take the path that is ported.
 */
export function describe(model, mapping) {
	if (!isRoutable(model)) {
		return undefined;
	}
	const regionConfig = providersById.get(mapping.providerId)?.regionConfig;
	const isStable = (stability) =>
		stability !== "unstable" && stability !== "experimental";
	const isAuto = DEFAULT_SMART_ROUTING_MODELS.includes(model.id);
	const isSmallAuto = model.id === SMALL_AUTO_MODEL;
	return {
		...prices(mapping),
		unitPrice: unitPrice(mapping),
		caches: providerSupportsCaching(mapping),
		scored: isStable(mapping.stability ?? model.stability),
		modelScored: isStable(model.stability),
		encryptedReasoning: usesEncryptedReasoning(mapping),
		reasoningEfforts: mapping.reasoningEfforts,
		reasoningMaxTokens: mapping.reasoningMaxTokens === true,
		toolChoices: toolChoices(mapping, false),
		toolChoicesWithoutThinking: toolChoices(mapping, true),
		assistantPrefill: mapping.supportsAssistantPrefill !== false,
		addsTools: mappingAddsToolsInPlace(mapping) || undefined,
		takesInteractions: mappingTakesGoogleInteractions(mapping) || undefined,
		deprecatedAtMs: mapping.deprecatedAt?.getTime(),
		defaultRegion: regionConfig?.defaultRegion,
		pinsDefaultRegion: regionConfig?.pinDefaultRegion === true,
		auto: isAuto,
		autoMaxTokens: isSmallAuto ? SMALL_AUTO_MODEL_MAX_TOKENS : undefined,
		autoFallback:
			isSmallAuto &&
			mapping.providerId === SMALL_AUTO_MODEL_PROVIDER &&
			mapping.region === undefined,
		autoEffort: pickAutoReasoningEffort(
			model.id,
			mapping.reasoningEfforts,
			"low",
		),
		autoEfforts: effortsOf(model.id, mapping),
		cacheWritePrice: mapping.cacheWriteInputPrice,
	};
}
