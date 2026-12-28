/**
 * What `src/listing.blood` lists: every model as `packages/models` defines it, reduced to what `/v1/models` and the AI
 * SDK's `/config` read, and the few tables behind them.
 */
const importPackage = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);

const {
	expandProviderRegions,
	getInferenceLocation,
	getVirtualAliasName,
	models,
	providers,
	REGION_INFERENCE_LOCATIONS,
	webSearchListPrice,
} = await importPackage("models/dist/index.js");
const { CHAT_PLAN_STARTER_BLOCKED_MODEL_PATTERNS } = await importPackage(
	"shared/dist/index.js",
);

/** The properties of a mapping that show, count for its price or decide who may see it. */
const MAPPING = [
	...["providerId", "externalId", "contextSize", "maxOutput", "streaming"],
	...["deprecatedAt", "deactivatedAt", "stability", "quantization"],
	...["vision", "audio", "videoInput", "document", "tools", "reasoning"],
	...["reasoningEfforts", "reasoningModes", "reasoningMaxTokens", "verbosity"],
	...["parallelToolCalls", "supportedToolChoices", "jsonOutput"],
	...["jsonOutputSchema", "supportedParameters", "supportsResponsesApi"],
	...["minCacheableTokens", "maxTemperature", "supportsN", "maxN"],
	...["serviceTiers", "serviceTierMultipliers", "serviceTierRegions"],
	...["supportedVoices", "realtimeProtocol", "dataPolicy"],
	...["supportedVideoSizes", "supportsVideoAudio", "supportsVideoWithoutAudio"],
	...["supportedVideoDurationsSeconds", "supportsVideoStartFrame"],
	...["supportedVideoDurationsSecondsImageToVideo", "supportsVideoEndFrame"],
	...["supportsVideoDraft", "supportedImageSizes", "supportsCustomImageSize"],
	...["supportedAspectRatios", "supportedImageResolutions"],
	...["supportedImageQualities", "maxInputImages", "maxImagesPerRequest"],
	...["supportsTransparentBackground", "supportsImageEdit"],
	// What is no chat has no web search.
	...["webSearch", "webSearchForcedOnly", "webSearchPrice"],
	// Not listed, but a carrier's listing of the mapping is held against them.
	...["apiFormat", "webSearchFormat", "requiresBase64Images"],
	...["supportsDeveloperRole", "supportsAssistantPrefill"],
	...["maxChatInputImages", "reasoningOutput"],
	// What a listing made of the mapping keeps, although no row can say it.
	...["webSearchApiFormat", "reasoningMode", "reasoningSummary"],
	...["requiresDisableThinkingParam", "requiresEnableThinking"],
	...["chatTemplateThinkingKey", "midConversationSystem"],
	...["midConversationTools"],
	...["supportedToolChoicesWithThinkingDisabled", "encryptedReasoning"],
	...["splitTaggedReasoning", "healStreamingJsonOutput", "svgOnly"],
	...["crossRegionProfiles", "usesPerplexityAgentApi", "svgOutput"],
	...["imageGenerations", "videoGenerations", "musicGenerations", "embeddings"],
	...["speechGenerations", "transcriptions", "realtime", "ocr", "rerank"],
	...["realtimeTranscription", "decisions", "search"],
	// Prices.
	...["inputPrice", "outputPrice", "cachedInputPrice", "cacheReadInputPrice"],
	...["cacheWriteInputPrice", "cacheWriteInputPrice1h", "requestPrice"],
	...["requestPriceUnit", "imageInputPrice", "imageOutputPrice"],
	...["cachedImageInputPrice", "imageInputTokensByResolution"],
	...["imageOutputTokensByResolution", "inputAudioPrice", "outputAudioPrice"],
	...["cachedInputAudioPrice", "inputCharacterPrice", "inputTextItemPrice"],
	...["videoOutputPrice", "perSecondPrice", "perImagePrice"],
	...["perInputImagePrice", "freeInputImages", "contentFilterPrice"],
	...["ocrPagePrice", "inputAudioHourPrice", "pricingTiers", "peakPricing"],
];
const MODEL = [
	...["id", "name", "description", "family", "aliases", "output", "free"],
	...["imageInputRequired", "stability", "maxVideoDurationSeconds"],
];

const pick = (from, names) =>
	Object.fromEntries(
		names
			.filter((name) => from[name] !== undefined)
			.map((name) => [name, from[name]]),
	);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** What each region has of its own, its prices worked out. */
function regionsOf(mapping) {
	const [root, ...regions] = expandProviderRegions(mapping);
	const base = pick(root, MAPPING);
	return regions.map((region) => {
		const own = pick(region, MAPPING);
		if (Object.keys(base).some((name) => own[name] === undefined)) {
			throw new Error(`${mapping.externalId}: a region takes something away`);
		}
		return {
			region: region.region,
			...Object.fromEntries(
				Object.entries(own).filter(([name, value]) => !same(value, base[name])),
			),
		};
	});
}

/** How much dearer a region is than the prices filed for it, when one of them is global. */
function regionalRate(providerId) {
	const [, , other] = expandProviderRegions({
		providerId,
		externalId: "probe",
		streaming: true,
		inputPrice: "1",
		regions: [{ id: "global" }, { id: "probe" }],
	});
	return other.inputPrice === "1" ? undefined : Number(other.inputPrice);
}

const claimed = new Set(models.map(({ id }) => id));
/** The aliases of a model that are listed as models of their own, with their names. */
function virtualsOf({ aliases = [], aliasesAreVirtual }) {
	const names = [];
	for (const alias of aliasesAreVirtual ? aliases : []) {
		if (!claimed.has(alias)) {
			claimed.add(alias);
			names.push([alias, getVirtualAliasName(alias)]);
		}
	}
	return names.length > 0 ? names : undefined;
}

function describeProvider(id) {
	const provider = providers.find((found) => found.id === id);
	return {
		cancellation: provider?.cancellation,
		serviceTiers: provider?.serviceTiers?.map((tier) =>
			pick(tier, ["id", "name", "multiplier", "description"]),
		),
		regionalRate: regionalRate(id),
		location: getInferenceLocation(id),
		regions: Object.fromEntries(
			Object.keys(REGION_INFERENCE_LOCATIONS[id] ?? {}).map((region) => [
				region,
				getInferenceLocation(id, region),
			]),
		),
	};
}

export const listing = {
	models: models.map((model) => ({
		...pick(model, MODEL),
		created: model.releasedAt
			? Math.floor(model.releasedAt.getTime() / 1000)
			: undefined,
		virtuals: virtualsOf(model),
		providers: model.providers.map((mapping) => ({
			...pick(mapping, MAPPING),
			regions: mapping.regions?.length ? regionsOf(mapping) : undefined,
		})),
	})),
	providers: Object.fromEntries(
		[
			...new Set([
				...providers.map(({ id }) => id),
				...Object.keys(REGION_INFERENCE_LOCATIONS),
			]),
		].map((id) => [id, describeProvider(id)]),
	),
	// What a search costs that the gateway runs itself.
	searchPrice: webSearchListPrice({}),
	// Parts of names the smallest chat plan leaves out, for models the catalogue does not have.
	beyondStarter: CHAT_PLAN_STARTER_BLOCKED_MODEL_PATTERNS,
};
