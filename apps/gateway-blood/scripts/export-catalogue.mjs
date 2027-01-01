/**
 * Writes `catalogue.json`, the read-only copy of the TypeScript model catalogue the Blood gateway
 * loads at startup. `packages/models` stays the only place where models and prices are defined.
 *
 * Every mapping is exported, because routing scores and names all of them. `native` says whether the
 * Blood path also serves it: each module in `export/` then found out how, by calling the TypeScript.
 *
 * `tokens.bin`, what the tokens of a text are counted with, goes into the same folder.
 *
 * Usage: node scripts/export-catalogue.mjs [output path]
 */
import { renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { agents } from "./export/agents.mjs";
import * as agent from "./export/agent.mjs";
import * as answers from "./export/answers.mjs";
import * as abilities from "./export/abilities.mjs";
import * as anthropic from "./export/anthropic.mjs";
import * as calls from "./export/calls.mjs";
import * as audio from "./export/audio.mjs";
import * as converse from "./export/converse.mjs";
import * as embeddings from "./export/embeddings.mjs";
import * as endpoints from "./export/endpoints.mjs";
import { gates } from "./export/gates.mjs";
import * as google from "./export/google.mjs";
import { imageEndpoints } from "./export/image-endpoints.mjs";
import * as images from "./export/images.mjs";
import { inks } from "./export/inks.mjs";
import { listing } from "./export/listing.mjs";
import { logging } from "./export/logging.mjs";
import { guardrails } from "./export/guardrails.mjs";
import { moderation } from "./export/moderation.mjs";
import * as openai from "./export/openai.mjs";
import * as options from "./export/options.mjs";
import * as plans from "./export/plans.mjs";
import * as prices from "./export/prices.mjs";
import { realtime } from "./export/realtime.mjs";
import * as responses from "./export/responses.mjs";
import { renamesDeveloper } from "./export/roles.mjs";
import * as routing from "./export/routing.mjs";
import * as rules from "./export/rules.mjs";
import * as search from "./export/search.mjs";
import * as single from "./export/single.mjs";
import * as videos from "./export/videos.mjs";
import * as uncovered from "./export/uncovered.mjs";
import * as custom from "./export/custom.mjs";
import * as decisions from "./export/decisions.mjs";
import { describeMcp } from "./export/mcp.mjs";
import { describeCache, smart } from "./export/smart.mjs";
import * as promptCache from "./export/prompt-cache.mjs";
import { describeStems } from "./export/stems.mjs";
import { describeTokenizers, tokensFile } from "./export/tokens.mjs";
// It loads the whole gateway, and the others change some of its modules when they are loaded: only a later import waits for them.
const { pages } = await import("./export/pages.mjs");

const importPackage = async (path) =>
	await import(new URL(`../../../packages/${path}`, import.meta.url).href);

const {
	models,
	providers,
	expandAllProviderRegions,
	getCredentialInferenceLocation,
	getRegionScopedDefaultRegion,
} = await importPackage("models/dist/index.js");
const { estimateChatMessageTokens } = await importPackage(
	"shared/dist/token-estimate.js",
);
const { SCHEMA_CACHE_VERSION } = await importPackage(
	"db/dist/schema-cache-version.js",
);
const { logger } = await importPackage("logger/dist/index.js");
const { getProviderEndpoint } = await importPackage(
	"actions/dist/get-provider-endpoint.js",
);
const { usesAwsBedrockConverse } = await importPackage(
	"actions/dist/provider-api-format.js",
);

const { clampTemperature } = await import(
	new URL("../../gateway/dist/chat/tools/clamp-temperature.js", import.meta.url)
		.href
);

const { isModelTrulyFree, isZeroCostModel } = await import(
	new URL(
		"../../gateway/dist/chat/tools/is-model-truly-free.js",
		import.meta.url,
	).href
);

// The probes ask for things on purpose that the gateway's modules warn about.
for (const level of ["debug", "info", "warn"]) {
	logger[level] = () => {};
}
endpoints.prepareProbe(providers);

/**
 * The catalogue's properties somebody looked at and ported, or found to matter to nobody here. With any other,
 * such as one added tomorrow, the export fails until it is in one of these lists.
 */
const KNOWN_MAPPING = new Set([
	...["providerId", "externalId", "region", "apiFormat", "streaming", "test"],
	// Judged by prices.mjs.
	...["inputPrice", "outputPrice", "cachedInputPrice", "cacheReadInputPrice"],
	...["cacheWriteInputPrice", "cacheWriteInputPrice1h", "minCacheableTokens"],
	...["requestPrice", "contentFilterPrice", "pricingTiers", "peakPricing"],
	...["serviceTiers", "serviceTierMultipliers", "discount"],
	// Read by routing and by the checks before it.
	...["contextSize", "maxOutput", "quantization", "stability", "deprecatedAt"],
	// Named by the refusal of a retired mapping.
	"replacedBy",
	...["deactivatedAt", "tools", "vision", "jsonOutput", "jsonOutputSchema"],
	...["supportsAssistantPrefill", "verbosity", "routingMultiplier"],
	// Found again in the bodies the compiled TypeScript builds.
	...["reasoning", "reasoningEfforts", "reasoningMaxTokens", "reasoningMode"],
	...["reasoningModes", "reasoningSummary", "requiresDisableThinkingParam"],
	...["requiresEnableThinking", "chatTemplateThinkingKey", "parallelToolCalls"],
	...["supportsDeveloperRole", "supportsResponsesApi", "supportedParameters"],
	...["supportedToolChoices", "supportedToolChoicesWithThinkingDisabled"],
	...["maxTemperature", "crossRegionProfiles", "encryptedReasoning"],
	// How answers are read.
	...["reasoningOutput", "splitTaggedReasoning", "healStreamingJsonOutput"],
	// Read by responses.mjs for a model that draws in its text.
	"svgOnly",
	// What `/v1/images` checks, and what only the website shows.
	...["supportedImageSizes", "supportsCustomImageSize", "maxImagesPerRequest"],
	...["supportedImageQualities", "imageOutputTokenEstimates"],
	// Read by prices.mjs for a model that answers with images.
	...["imageOutputPrice", "imageOutputTokensByResolution"],
	// Read by listing.mjs and the exporters of the APIs.
	...["supportedAspectRatios", "supportedImageResolutions", "svgOutput"],
	...["supportsImageEdit", "supportsTransparentBackground"],
	"imageInputTokensByResolution",
	...["webSearch", "webSearchPrice", "webSearchForcedOnly", "webSearchFormat"],
	...["webSearchApiFormat", "gatewayWebSearch", "imageInputPrice", "document"],
	...["requiresBase64Images", "maxInputImages", "maxChatInputImages", "audio"],
	...["audioInputPrice", "cachedAudioInputPrice", "video", "supportsN"],
	...["supportsNStreaming", "maxN", "inputAudioPrice", "cachedInputAudioPrice"],
	// Reached by a premium tier or an organization with rules for its providers alone.
	...["serviceTierRegions", "dataPolicy"],
	// Read by agent.mjs.
	"usesPerplexityAgentApi",
	// Read by anthropic.mjs, the second by google.mjs and routing.mjs as well.
	...["midConversationSystem", "midConversationTools"],
	// Read by images.mjs, and by nobody where another API is asked.
	"imageGenerations",
]);
/** The same for a mapping that is asked over an image API. `images.mjs` judges the prices. */
const KNOWN_DRAWING = new Set([
	...KNOWN_MAPPING,
	...["perImagePrice", "perImagePriceByPixels"],
	...["perInputImagePrice", "freeInputImages", "cachedImageInputPrice"],
	"imagePixelLimits",
]);
/** What only sessions look at. */
const KNOWN_LIVE = new Set([
	...KNOWN_MAPPING,
	...["realtime", "realtimeProtocol", "supportedVoices", "outputAudioPrice"],
	...["cachedImageInputPrice", "inputAudioHourPrice", "standbyAudioHourPrice"],
	"inputTextItemPrice",
]);
const KNOWN_MODEL = new Set([
	...["id", "name", "description", "family", "releasedAt", "providers"],
	...["openWeights", "stability", "aliases", "aliasesAreVirtual", "output"],
	...["supportsSystemRole", "free", "rateLimitKind", "enterpriseOnly"],
	"imageInputRequired",
]);
const KNOWN_PROVIDER = new Set([
	...["id", "name", "description", "color", "website", "statusPageUrl"],
	...["announcement", "termsUrl", "privacyPolicyUrl", "usagePolicyUrl"],
	...["legalEntity", "headquarters", "dataPolicy", "apiKeyInstructions"],
	// Read by rules.mjs.
	"ownKeyDataPolicy",
	...["learnMore", "additionalLinks", "cancellation", "encryptedReasoning"],
	...["forwardsSafetyIdentifier", "maxTemperature", "serviceTiers", "env"],
	...["regionConfig", "priority", "contentFilter"],
	// Reached by `anthropic_safeguards` and by the model `smart` alone.
	...["anthropicSafeguards", "promptCacheMaxIdleSeconds"],
	...["promptCacheExtendedMaxIdleSeconds"],
	"reasoningEffortChangePreservesCache",
]);
/** Active deployments nobody could serve, and why. */
const gaps = [];

const unknownIn = (value, known) =>
	Object.keys(value).filter(
		(key) => value[key] !== undefined && !known.has(key),
	);
const IMAGE_PROVIDERS = new Set([
	"google-ai-studio",
	"google-vertex",
	"quartz",
	"quiver",
]);

/** Whether a chat gets text, or text and images out of one stream, and not an answer of an image API. */
const writesChat = (model, mapping) =>
	uncovered.isBare(mapping) ||
	isDeepStrictEqual(model.output ?? ["text"], ["text"]) ||
	routing.isLive(model) ||
	(isDeepStrictEqual(model.output, ["text", "image"]) &&
		!mapping.imageGenerations &&
		IMAGE_PROVIDERS.has(mapping.providerId));

/** The models for which chat.ts counts every picture of the conversation (`countsAllInputImages`), not exported there. */
const BILLS_ALL_PICTURES = new Set([
	"gemini-3-pro-image",
	"gemini-3-pro-image-preview",
	"gemini-3.1-flash-image",
	"gemini-3.1-flash-image-preview",
	"gemini-3.1-flash-lite-image",
	"gemini-nano-banana-2.1",
	"gemini-nano-banana-3",
]);

/** What a picture counts for in the estimate of a prompt, or `undefined` for the usual (`resolveTokensPerImage`). */
function pictureTokens(model) {
	const ofOne = estimateChatMessageTokens(
		[{ content: [{ type: "image_url", image_url: { url: "" } }] }],
		model.id,
	);
	const usual = estimateChatMessageTokens(
		[{ content: [{ type: "image_url", image_url: { url: "" } }] }],
		"",
	);
	return ofOne === usual ? undefined : ofOne;
}

/** Whether a chat with the model takes a slot of the organization's image budget (`modelEmitsImages`). */
const emitsImages = (model) =>
	model.output?.includes("image") === true ||
	model.providers.some(({ imageGenerations }) => imageGenerations === true);
const isActive = ({ deactivatedAt }) =>
	!deactivatedAt || deactivatedAt > new Date();

const once = (compute) => {
	const known = new Map();
	return (id) => {
		if (!known.has(id)) {
			known.set(id, compute(id));
		}
		return known.get(id);
	};
};
const findProvider = once((id) => providers.find((found) => found.id === id));

/** The APIs, by the end of the URL TypeScript calls. */
const WIRES = [
	["anthropic", anthropic, /\/messages$|:(stream)?rawPredict$/i],
	["google", google, /:(stream)?generateContent$/i],
	["responses", responses, /\/responses$/],
	["converse", converse, /\/converse(-stream)?$/],
	["agent", agent, /\/v1\/agent$/],
	["openai", openai, /\/chat\/completions$/],
];

/** The body a mapping is sent for messages, over the APIs whose traits say nothing of roles. */
const ASKED = {
	responses: async (model, mapping, messages) =>
		await responses.send(model, mapping, { messages }),
	anthropic: async (model, mapping, messages) =>
		await anthropic.bodyOf(model, mapping, { messages }),
	google: google.requestBody,
	converse: google.requestBody,
};

function chatUrl(model, mapping, stream, options) {
	return getProviderEndpoint(
		mapping.providerId,
		"http://probe",
		mapping.externalId,
		undefined, // token
		stream,
		mapping.reasoning === true, // supportsReasoning
		false, // hasExistingToolCalls
		options,
		0, // configIndex
		false, // imageGenerations
		mapping.region,
		false, // skipEnvVars
		model.id,
		undefined, // vertexTokenType
		undefined, // variant
		mapping.apiFormat,
	);
}

function wireAt(model, mapping, stream, options) {
	if (
		!uncovered.isBare(mapping) &&
		usesAwsBedrockConverse(mapping.providerId, mapping.apiFormat)
	) {
		// Also where the address is that of the API the catalogue has for the model.
		return WIRES.find(([name]) => name === "converse");
	}
	try {
		const { pathname } = new URL(chatUrl(model, mapping, stream, options));
		if (endpoints.isUnknownFormat(mapping.apiFormat)) {
			const wanted = pathname.includes("/responses") ? "responses" : "openai";
			return WIRES.find(([name]) => name === wanted);
		}
		// What is no picture goes to fal's root, in the words of chat completions.
		const end = pathname === "/" ? "/chat/completions" : pathname;
		return WIRES.find(([, , ending]) => ending.test(end));
	} catch {
		return undefined;
	}
}

// Built anew for each probe: some of the functions write into it.
const SAMPLING = [
	...["temperature", "top_p", "frequency_penalty", "presence_penalty"],
	"max_tokens",
];

/** The parameters `chat.ts` strips before the body is built; it has no function of its own for that. */
function droppedParameters({ supportedParameters = [] }) {
	return supportedParameters.length > 0
		? SAMPLING.filter((name) => !supportedParameters.includes(name))
		: [];
}

/** The highest temperature sent as asked. The request schema stops at 2. */
function maxTemperature(mapping) {
	const highest = clampTemperature(2, mapping.providerId, mapping);
	return highest === 2 ? undefined : highest;
}

/** Why the Blood path does not serve a mapping, or `undefined`. */
function obstacle(model, mapping, found, isSplit, known = mapping) {
	const draws = found.images !== undefined;
	const provider = findProvider(mapping.providerId);
	const unknown = [
		...unknownIn(
			mapping,
			draws
				? KNOWN_DRAWING
				: routing.isLive(model)
					? KNOWN_LIVE
					: KNOWN_MAPPING,
		),
		...unknownIn(model, KNOWN_MODEL),
		...unknownIn(provider ?? {}, KNOWN_PROVIDER),
	];
	if (unknown.length > 0) {
		return `unknown ${unknown.join(" ")}`;
	}
	if (
		!draws &&
		known.streaming !== true &&
		!routing.isLive(model) &&
		!uncovered.isBare(mapping)
	) {
		return `streaming ${mapping.streaming}`;
	}
	// It stands for whatever `auto` and `smart` choose.
	if (mapping.providerId === "llmgateway") {
		return "no provider";
	}
	for (const part of draws
		? [
				...["imagePrices", "endpoint", "routing"],
				...(found.images.api === "responses" ? ["wireTraits"] : []),
			]
		: ["prices", "endpoint", "routing", "answers", "wireTraits"]) {
		// Nobody knows what a model that draws costs when it is asked for words.
		if (
			found[part] === undefined &&
			!(part === "prices" && uncovered.isBare(mapping))
		) {
			return part;
		}
	}
	if (isSplit && !found.whole) {
		return "whole answers over another API";
	}
	return found.search === null ? "search" : undefined;
}

/** `known` is the mapping prices and routing know, if `mapping` is what is left of one. */
async function exportMapping(model, mapping, keyOptions, known = mapping) {
	// Sakana streams over chat completions and answers in one piece over the Responses API.
	const [whole, streamed] = [false, true].map((stream) =>
		wireAt(model, mapping, stream, keyOptions),
	);
	const drawing = await images.describe(model, mapping);
	const [wire, module] =
		drawing && images.answersWithPictures(mapping)
			? ["image"]
			: (streamed ?? ["openai"]);
	// Also one that is retired: a carrier may still list it.
	const describes =
		module && (writesChat(model, mapping) || drawing !== undefined);
	// What is asked for a chat although it draws is asked like any other.
	const asked =
		drawing && describes
			? [
					{ ...model, output: undefined },
					{ ...mapping, imageGenerations: undefined },
				]
			: [model, mapping];
	const traits = describes
		? await module.describe(...asked).catch((error) => {
				if (isActive(mapping)) {
					throw error;
				}
			})
		: undefined;
	const isSplit = describes && whole !== streamed;
	const found = {
		prices: writesChat(model, mapping)
			? prices.describe(model, known, uncovered.isBare(mapping))
			: undefined,
		endpoint:
			describes || drawing ? endpoints.describe(model, mapping) : undefined,
		routing: routing.describe(model, known),
		images: drawing,
		imagePrices: drawing && images.describePrices(model, mapping),
		answers:
			describes || drawing ? answers.describe(model, mapping) : undefined,
		search: describes ? await search.describe(...asked, wire) : undefined,
		video: videos.describe(mapping, model),
		wire,
		wireTraits:
			drawing?.api === "responses"
				? await responses.describe(model, mapping)
				: traits,
		whole:
			isSplit && whole?.[0] === "responses"
				? await responses.describe(model, mapping)
				: undefined,
		wholeSearch: isSplit
			? await search.describe(model, mapping, whole?.[0])
			: undefined,
	};
	if (traits?.searches) {
		found.search = search.BY_ITSELF;
	}
	// Without a mapping chat.ts takes whatever AWS Bedrock says for Converse, although the model is asked over its own API.
	const isMistaken =
		uncovered.isBare(mapping) &&
		wire !== "converse" &&
		usesAwsBedrockConverse(mapping.providerId, undefined);
	const isAsked = describes || drawing !== undefined;
	const reason = isAsked
		? obstacle(model, mapping, found, isSplit, known)
		: "inactive";
	// The gateway's own names stand for what `auto` and `smart` choose, and live models refuse chats.
	if (
		isAsked &&
		isActive(mapping) &&
		reason &&
		mapping.providerId !== "llmgateway" &&
		!routing.isLive(model)
	) {
		gaps.push(
			`${mapping.providerId}/${model.id}${mapping.region ? `:${mapping.region}` : ""} ${wire}: ${reason}`,
		);
	}
	return {
		providerId: mapping.providerId,
		externalId: mapping.externalId,
		region: mapping.region,
		inputPrice: mapping.inputPrice,
		outputPrice: mapping.outputPrice,
		cachedInputPrice: mapping.cachedInputPrice,
		requestPrice: mapping.requestPrice,
		contextSize: mapping.contextSize,
		maxOutput: mapping.maxOutput,
		cataloguedOutput: uncovered.isBare(mapping) ? known.maxOutput : undefined,
		streaming: mapping.streaming !== false,
		tools: mapping.tools === true,
		forcesFunction: search.canForce(mapping) || undefined,
		jsonOutput: mapping.jsonOutput === true,
		jsonOutputSchema: mapping.jsonOutputSchema === true,
		reasoning: mapping.reasoning === true,
		droppedParameters: droppedParameters(mapping),
		maxTemperature: maxTemperature(mapping),
		takesPrefill: mapping.supportsAssistantPrefill !== false,
		// Looked up in the catalogue when there is no mapping.
		inlinesImages: known.requiresBase64Images === true || undefined,
		renamesSystem:
			(describes &&
				(isSplit || wire !== "openai") &&
				model.supportsSystemRole === false) ||
			undefined,
		renamesDeveloper: describes
			? await renamesDeveloper(mapping, (one, messages) =>
					ASKED[isSplit ? "responses" : wire]?.(model, one, messages),
				)
			: undefined,
		decides: decisions.describe(model, mapping),
		abilities: abilities.describe(model, mapping),
		audio: audio.describe(mapping),
		embeds: embeddings.describe(mapping),
		single: single.describe(mapping),
		// A carrier may take over what the catalogue has retired, tiers and all.
		offer: await options.describe(
			model,
			mapping,
			// Whoever wants a tier is refused where no mapping offers it.
			!uncovered.isBare(mapping) &&
				(describes ||
					(module && !isActive(mapping) && writesChat(model, mapping))) &&
				wire,
		),
		deactivatedAtMs: mapping.deactivatedAt?.getTime(),
		replacedBy: mapping.replacedBy,
		caching: promptCache.describe(mapping),
		// Where a provider of an organization's own runs is not known, nor what it puts behind `llmgateway/custom`.
		inferenceLocation:
			mapping.providerId === "custom" || mapping.providerId === "llmgateway"
				? undefined
				: getCredentialInferenceLocation(mapping.providerId, mapping.region, {
						source: "platform",
					}),
		dataPolicy: mapping.dataPolicy,
		costsNothing:
			isZeroCostModel({ providers: [mapping] }, mapping) || undefined,
		native: reason === undefined,
		// The provider works on for a client that has left, and is paid for it.
		outlivesClient:
			findProvider(mapping.providerId)?.cancellation !== true || undefined,
		// Every endpoint used so far streams server-sent events.
		framed: wire === "converse" || isMistaken,
		heardAs: isMistaken ? "converse" : undefined,
		...found,
	};
}

/** Whether a key in the provider's variable reaches it although the gateway counts it as out of reach. */
function mayBeUncovered(mapping) {
	const usual = getRegionScopedDefaultRegion(mapping.providerId);
	return (
		isActive(mapping) &&
		usual !== undefined &&
		mapping.region !== undefined &&
		mapping.region !== usual
	);
}

/** How it is asked then. Prices are looked up by provider and region, so they stay, but no limit of its own is known. */
async function exportUncovered(model, mapping, known = mapping) {
	const found = await exportMapping(
		model,
		uncovered.strip(model, mapping),
		undefined,
		known,
	);
	return {
		...found,
		streaming: (known.streaming ?? false) !== false,
		// Only a mapping that is known to lack it is refused.
		abilities: { ...found.abilities, effort: true },
		costsNothing:
			isZeroCostModel({ providers: [mapping] }, mapping) || undefined,
		dataPolicy: mapping.dataPolicy,
		prices: found.prices && {
			...found.prices,
			maxOutput: undefined,
			contextSize: undefined,
		},
		routing: undefined,
	};
}

/** Every region somebody knows, and those Vertex AI has a host of its own for. */
const REGIONS = new Set([
	...["eu", "us"],
	...providers.flatMap(
		({ regionConfig }) => regionConfig?.regions.map(({ id }) => id) ?? [],
	),
	...models
		.flatMap((model) => expandAllProviderRegions(model.providers))
		.flatMap(({ region }) => region ?? []),
]);

/** What a provider is asked for the model in one region it does not have it in. */
async function exportStray(model, id, region) {
	const own = expandAllProviderRegions(model.providers).filter(
		({ providerId }) => providerId === id,
	);
	const root = own.find((one) => !one.region) ?? own[0];
	// A provider with prices by region has none for others.
	const billed =
		own.find((one) => one.region === region) ??
		(own.some((one) => one.region) ? undefined : root);
	const found = await exportUncovered(
		model,
		{ ...(billed ?? root), region },
		billed ?? root,
	);
	return JSON.parse(
		JSON.stringify({
			...found,
			prices: billed && found.prices,
			dataPolicy: undefined,
		}),
	);
}

/**
 * What each provider is asked when a caller names it with a region the model only has elsewhere: chat.ts goes on with the
 * provider, for which it finds no mapping. As text, because nearly nobody asks for it: [provider, mapping], with what is
 * different in the regions the provider knows in `places`.
 */
async function exportStrays(model) {
	const entries = expandAllProviderRegions(model.providers);
	const strays = [];
	for (const id of new Set(
		entries.filter(isActive).map(({ providerId }) => providerId),
	)) {
		if (id === "llmgateway") {
			continue;
		}
		const own = entries.filter(({ providerId }) => providerId === id);
		const stray = await exportStray(model, id, uncovered.SOMEWHERE);
		const places = {};
		const usual = JSON.stringify(stray);
		for (const region of findProvider(id)?.regionConfig ? REGIONS : []) {
			if (own.some((one) => one.region === region && isActive(one))) {
				continue;
			}
			const there = await exportStray(model, id, region);
			const expected = usual.replaceAll(uncovered.SOMEWHERE, region);
			if (!isDeepStrictEqual(there, JSON.parse(expected))) {
				places[region] = Object.fromEntries(
					Object.keys({ ...stray, ...there })
						.filter((key) => !isDeepStrictEqual(stray[key], there[key]))
						.map((key) => [key, there[key] ?? null]),
				);
			}
		}
		strays.push([id, JSON.stringify({ ...stray, places })]);
	}
	return strays;
}

/** A mapping, and how it is reached with a web search if that goes over another API. */
async function exportDeployment(model, mapping) {
	const { webSearchApiFormat: apiFormat } = mapping;
	// Azure's older deployments speak chat completions, whatever the model could do.
	const older = mapping.providerId === "azure" && {
		azure_deployment_type: "openai",
	};
	const isOther =
		older &&
		wireAt(model, mapping, true, older) !== wireAt(model, mapping, true);
	const others = {
		elsewhere: isOther ? await exportMapping(model, mapping, older) : undefined,
		uncovered: mayBeUncovered(mapping)
			? await exportUncovered(model, mapping)
			: undefined,
		searching: apiFormat
			? await exportMapping(model, {
					...mapping,
					apiFormat,
					[anthropic.FOR_SEARCHES]: true,
				})
			: undefined,
	};
	for (const [kind, other] of Object.entries(others)) {
		if (other?.whole) {
			throw new Error(
				`${mapping.providerId}/${model.id}: the port knows no answers in one piece over another API for what is ${kind}`,
			);
		}
	}
	return { ...(await exportMapping(model, mapping)), ...others };
}

async function exportModel(model) {
	const mappings = [];
	for (const root of model.providers) {
		const [first, ...regions] = expandAllProviderRegions([root]);
		mappings.push({
			...(await exportDeployment(model, first)),
			// How many of the mappings behind it are its regions, and whether it is itself no deployment.
			regions: regions.length || undefined,
			aggregate: (regions.length > 0 && !root.routableRoot) || undefined,
		});
		for (const mapping of regions) {
			mappings.push(await exportDeployment(model, mapping));
		}
	}
	return {
		id: model.id,
		name: model.name,
		// The classifier of `smart` reads it.
		description: model.description,
		family: model.family,
		// A text model says nothing about it.
		outputs: model.output?.length ? model.output : undefined,
		free: model.free === true,
		freeOfCharge: isModelTrulyFree(model) || undefined,
		highAllowance: model.rateLimitKind === "high" || undefined,
		refusesChat: abilities.refusesChat(model, model.providers.filter(isActive)),
		emitsImages: emitsImages(model) || undefined,
		needsImage: model.imageInputRequired === true || undefined,
		pictureTokens: pictureTokens(model),
		billsAllPictures: BILLS_ALL_PICTURES.has(model.id) || undefined,
		video: videos.describeModel(model),
		plans: plans.describe(model),
		native: mappings.some((mapping) => mapping.native),
		providers: mappings,
	};
}

/** The [[exportStrays]] of the models that take chats, by their ids. */
async function describeStrays() {
	const all = await Promise.all(
		models
			// A realtime model takes chats once a carrier lists it, and then its other providers get them as well.
			.filter(({ output = ["text"] }) =>
				output.some((kind) => kind === "text" || kind === "image"),
			)
			.map(async (model) => [model.id, await exportStrays(model)]),
	);
	return all.filter(([, strays]) => strays.length > 0);
}

// Tests describe mappings of their own with the functions above.
export {
	exportDeployment,
	exportMapping,
	exportModel,
	exportStray,
	exportStrays,
	wireAt,
};

if (import.meta.main !== false) {
	const exportedModels = await Promise.all(models.map(exportModel));
	const catalogue = {
		schemaCacheVersion: SCHEMA_CACHE_VERSION,
		keepMore: promptCache.describeModels(models),
		tokenizers: describeTokenizers(models),
		agents,
		logging,
		moderation,
		engines: search.engines,
		guardrails,
		providers: providers.map((provider) => ({
			id: provider.id,
			name: provider.name,
			forwardsSafetyIdentifier: provider.forwardsSafetyIdentifier === true,
			filters: provider.contentFilter === true || undefined,
			credentials: endpoints.describeProvider(provider.id),
			videoBase: videos.baseOf(provider.id),
			rules: rules.describeProvider(provider),
			call: calls.describe(provider.id),
			...describeCache(provider),
		})),
		aliases: models.flatMap((model) =>
			(model.aliases ?? []).map((name) => ({
				name,
				virtual: model.aliasesAreVirtual === true,
				model: model.id,
			})),
		),
		gates,
		videoSizes: videos.sizes,
		imageEndpoints: imageEndpoints(models),
		plans: plans.rules,
		euHosts: rules.euHosts,
		moderations: embeddings.moderations,
		searches: single.searches,
		models: exportedModels,
		strays: await describeStrays(),
		custom: {
			model: await exportModel(custom.modelOf("")),
			...(await custom.shapes()),
			efforts: custom.efforts(),
		},
		realtime,
		listing,
		pages,
		mcp: await describeMcp(models),
		smart,
		inks: await inks(),
	};

	if (gaps.length > 0) {
		process.stderr.write(`Not ported:\n${gaps.join("\n")}\n`);
		process.exit(1);
	}
	// Not all of them can be asked for everything, which only counts for deployments that exist.
	catalogue.wording = await describeStems(providers, models, exportMapping);

	const output =
		process.argv[2] ??
		fileURLToPath(new URL("../catalogue.json", import.meta.url));
	writeFileSync(output, `${JSON.stringify(catalogue)}\n`);
	// Whole at any moment: a gateway may be starting in that folder.
	const tokens = join(dirname(output), "tokens.bin");
	writeFileSync(`${tokens}.${process.pid}`, tokensFile());
	renameSync(`${tokens}.${process.pid}`, tokens);

	/**
	 * Active chat mappings that are served whether streamed or not, and all of them, by `key`. The regions of
	 * a provider count as one.
	 */
	function count(key) {
		const counts = new Map();
		for (const {
			providers: mappings,
			routing: _,
			...model
		} of catalogue.models) {
			for (const mapping of mappings) {
				const isCounted =
					mapping.region === undefined &&
					mapping.prices !== undefined &&
					!(mapping.deactivatedAtMs <= Date.now());
				if (isCounted) {
					const id = key(mapping, model);
					const [native, all] = counts.get(id) ?? [0, 0];
					counts.set(id, [native + (mapping.native ? 1 : 0), all + 1]);
				}
			}
		}
		return [...counts].map(([id, [native, all]]) => `${id} ${native}/${all}`);
	}

	process.stdout.write(
		`${catalogue.models.length} models. Active chat mappings served, ${count(() => "of all")}: ${count(({ wire }) => wire).join(", ")}\n${count(({ providerId }) => providerId).join(", ")}\n`,
	);
	// The packages open a Redis client on import, which would keep the process alive.
	process.exit(0);
}
